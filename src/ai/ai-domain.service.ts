import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { getCurrentAccountId } from '../prisma/tenant-context';
import { GroupsService } from '../groups/groups.service';
import { SimCodesService } from '../sim-codes/sim-codes.service';
import { SimsService } from '../sims/sims.service';
import {
  AiResourceResolverService,
  hasLiteralEvidence,
} from './ai-resource-resolver.service';
import { aiCommandSchema } from './ai-command.schema';
import { aiImportRowSchema } from './ai-import.schema';
import { phoneForms, resolveImportRows } from './ai-import-resolver';
import {
  AI_EXPORT_COLUMNS,
  AiCell,
  AiCommand,
  AiExportColumnKey,
  AiPreview,
  ExportPayload,
  PreparedAction,
  ResolvedAiCommand,
  AiTurnContext,
} from './ai.types';
export { AI_EXPORT_COLUMNS } from './ai.types';

type Db = Prisma.TransactionClient;
type Identity = {
  id: string;
  phoneNumber: string;
  imsi: string | null;
  internalImsi: string | null;
  status?: number;
  simCodeLabel?: string | null;
};
const PAGE = 500;
const WRITE_LIMIT = 500;
const EXPORT_LIMIT = 10000;
const IDENTITY = {
  id: true,
  phoneNumber: true,
  imsi: true,
  internalImsi: true,
} as const;
const ID_COLUMNS = [
  { key: 'phoneNumber', label: 'Số điện thoại' },
  { key: 'imsi', label: 'IMSI' },
  { key: 'internalImsi', label: 'IMSI nội bộ' },
];
const STATUS: Record<number, string> = {
  1: 'Mới',
  2: 'Đang hoạt động',
  3: 'Đã xác nhận',
  4: 'Đã hủy',
  5: 'Đã khoá',
  6: 'Chờ huỷ',
  7: 'Chờ thu hồi',
  8: 'Chờ khoá',
};
const TITLES: Record<ResolvedAiCommand['operation'], string> = {
  create_group: 'Tạo nhóm nội bộ',
  update_group: 'Sửa nhóm nội bộ',
  delete_group: 'Xóa nhóm nội bộ',
  add_group_sims: 'Thêm SIM vào nhóm',
  remove_group_sims: 'Gỡ SIM khỏi nhóm',
  create_sim_code: 'Tạo mã SIM',
  update_sim_code: 'Sửa mã SIM',
  delete_sim_code: 'Xóa mã SIM',
  assign_sim_code: 'Gán mã SIM',
  unassign_sim_code: 'Gỡ mã SIM',
  set_sim_status: 'Đổi trạng thái quản lý nội bộ',
  export_sims: 'Xuất Excel',
};
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function stable(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .filter((key) => (value as any)[key] !== undefined)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + stable((value as any)[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value) ?? 'null';
}
function digest(value: unknown) {
  return createHash('sha256').update(stable(value)).digest('hex');
}
function displayIdentity(sim: Identity): Record<string, AiCell> {
  return {
    phoneNumber: sim.phoneNumber,
    imsi: sim.imsi ?? 'Chưa có IMSI',
    internalImsi: sim.internalImsi ?? 'Chưa có IMSI nội bộ',
  };
}
function normalizedIdentifier(value: string) {
  return value.trim().replace(/[\s().-]/g, '');
}

/** Keep numeric formatting inside the token; whitespace splits only whole long identifiers. */
function numericEvidenceTokens(userText: string): string[] {
  const tokens: string[] = [];
  // Scan maximal spans first; a boundary assertion inside a greedy regex could
  // backtrack past a malformed suffix and accidentally authorize its prefix.
  for (const match of userText.matchAll(/\+?\d[\d().\t\p{Zs}-]*/gu)) {
    const before = userText[match.index! - 1] ?? '',
      after = userText[match.index! + match[0].length] ?? '';
    if (
      /[\p{L}\p{N}_]/u.test(before) ||
      (/[\p{L}\p{N}_]/u.test(after) && !/\s$/u.test(match[0]))
    )
      continue;
    const span = match[0].trim(),
      parts = span.split(/[^\S\r\n]+/u).map(normalizedIdentifier);
    // Short digit groups are formatting, not independent identifier boundaries.
    tokens.push(
      ...(parts.length > 1 && parts.every((part) => /^\+?\d{10,16}$/.test(part))
        ? parts
        : [normalizedIdentifier(span)]),
    );
  }
  return tokens;
}

@Injectable()
export class AiDomainService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly groups: GroupsService,
    private readonly simCodes: SimCodesService,
    private readonly sims: SimsService,
    private readonly resolver: AiResourceResolverService = new AiResourceResolverService(
      prisma,
    ),
  ) {}

  async prepare(
    input: AiCommand,
    context?: AiTurnContext,
  ): Promise<PreparedAction> {
    getCurrentAccountId();
    const result = aiCommandSchema.safeParse(input);
    if (!result.success)
      throw new BadRequestException(
        'Lệnh không hợp lệ: ' +
          result.error.issues.map((issue) => issue.message).join('; '),
      );
    const command = result.data as AiCommand;
    if (context?.userText !== undefined) {
      const identifiers =
        'identifiers' in command
          ? command.identifiers
          : command.operation === 'export_sims' &&
              command.scope.type === 'identifiers'
            ? command.scope.identifiers
            : undefined;
      const tokens = numericEvidenceTokens(context.userText);
      for (const identifier of identifiers ?? []) {
        const normalized = normalizedIdentifier(identifier);
        if (
          /^\+?\d+$/.test(normalized)
            ? !tokens.some((token) => phoneForms(token).includes(normalized))
            : !hasLiteralEvidence(context.userText, identifier)
        )
          throw new BadRequestException(
            'Định danh đầy đủ không có trong yêu cầu hiện tại; hãy nhập rõ từng SIM hoặc chọn nhóm/danh sách',
          );
      }
    }
    return this.prisma.$transaction(
      async (db) => {
        if (context?.userText !== undefined)
          await db.$executeRaw`SET LOCAL statement_timeout = '10s'`;
        const resolved: ResolvedAiCommand = {
          operation: command.operation,
          simIds: [],
          inputCount:
            'identifiers' in command ? (command.identifiers?.length ?? 0) : 0,
        };
        if ('name' in command && command.name !== undefined)
          resolved.name = command.name;
        if ('description' in command && command.description !== undefined)
          resolved.description = command.description;
        if ('status' in command) resolved.status = command.status;
        if ('target' in command) {
          const resource = command.operation.includes('group')
            ? 'group'
            : 'simCode';
          resolved.targetId = (
            await this.resolveTarget(
              db,
              resource,
              command.target,
              context,
              'target',
            )
          ).id;
        }
        if ('identifiers' in command && command.identifiers?.length)
          resolved.simIds = await this.resolveIdentifiers(
            db,
            command.identifiers,
            WRITE_LIMIT,
          );
        if ('selection' in command && command.selection) {
          if (command.selection.type === 'group') {
            const source = await this.resolveTarget(
              db,
              'group',
              command.selection.target,
              context,
              'selection.target',
            );
            resolved.sourceGroupId = source.id;
            resolved.simIds = await this.groupMemberIds(db, source.id);
            resolved.scopeDescription = `Toàn bộ nhóm ${source.name}`;
            if (!resolved.simIds.length)
              throw new BadRequestException(
                'Nhóm nguồn trống, không có SIM để thao tác',
              );
          } else {
            const source = await this.resolveImportSelection(
              db,
              command.selection.importId,
              context,
            );
            resolved.sourceImportId = command.selection.importId;
            resolved.simIds = source.ids;
            resolved.inputCount = source.inputCount;
            resolved.scopeDescription = `Danh sách nhập: ${source.name}`;
          }
        }
        if (command.operation === 'export_sims') {
          resolved.columns = [...new Set(command.columns)];
          const scope = command.scope;
          resolved.scopeDescription =
            scope.type === 'all'
              ? 'Toàn bộ SIM trong tài khoản'
              : scope.type === 'filters'
                ? 'Bộ lọc: ' + JSON.stringify(scope.filters)
                : scope.type === 'identifiers'
                  ? 'Các SIM được chỉ định'
                  : scope.type === 'import'
                    ? 'Danh sách đã nhập'
                    : `${scope.type === 'group' ? 'Nhóm' : 'Mã SIM'}: ${scope.target}`;
          if (scope.type === 'import') {
            const source = await this.resolveImportSelection(
              db,
              scope.importId,
              context,
            );
            resolved.sourceImportId = scope.importId;
            resolved.simIds = source.ids;
            resolved.inputCount = source.inputCount;
            resolved.scopeDescription = `Danh sách nhập: ${source.name}`;
          } else if (scope.type === 'identifiers') {
            resolved.inputCount = scope.identifiers.length;
            resolved.simIds = await this.resolveIdentifiers(
              db,
              scope.identifiers,
              EXPORT_LIMIT,
            );
          } else {
            const where: Prisma.SimWhereInput = {
              accountId: getCurrentAccountId(),
            };
            if (scope.type === 'group') {
              const group = await this.resolveTarget(
                db,
                'group',
                scope.target,
                context,
                'scope.target',
              );
              where.simGroups = {
                some: { accountId: getCurrentAccountId(), groupId: group.id },
              };
              resolved.scopeDescription = `Nhóm: ${group.name}`;
            } else if (scope.type === 'simCode') {
              const code = await this.resolveTarget(
                db,
                'simCode',
                scope.target,
                context,
                'scope.target',
              );
              where.simCodeLabel = code.code;
              resolved.scopeDescription = `Mã SIM: ${code.code}`;
            } else if (scope.type === 'filters')
              Object.assign(where, scope.filters);
            resolved.simIds = await this.scopeIds(db, where, EXPORT_LIMIT);
          }
        } else if (command.operation === 'delete_group') {
          resolved.simIds = await this.groupMemberIds(db, resolved.targetId!);
        } else if (
          command.operation === 'delete_sim_code' ||
          (command.operation === 'update_sim_code' &&
            command.name !== undefined)
        ) {
          const code = await this.targetById(
            db,
            'simCode',
            resolved.targetId!,
            false,
          );
          resolved.simIds = await this.scopeIds(
            db,
            { accountId: getCurrentAccountId(), simCodeLabel: code.code },
            WRITE_LIMIT,
          );
        }
        resolved.simIds.sort();
        return this.build(resolved, db, false);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 10000,
        maxWait: 2000,
      },
    );
  }

  async review(command: ResolvedAiCommand, tx: Db): Promise<PreparedAction> {
    getCurrentAccountId();
    return this.build(command, tx, true);
  }

  private async resolveImportSelection(
    db: Db,
    importId: string,
    context?: AiTurnContext,
  ) {
    if (!context || context.importId !== importId)
      throw new BadRequestException(
        'Hãy chọn danh sách nhập cho lượt yêu cầu này',
      );
    const source = await db.aiImport.findFirst({
      where: {
        id: importId,
        conversationId: context.conversationId,
        accountId: getCurrentAccountId(),
      },
    });
    if (!source)
      throw new BadRequestException(
        'Danh sách nhập không thuộc hội thoại hiện tại',
      );
    const rows = source.rows as unknown as (Record<string, unknown> & {
      simId: string;
    })[];
    const inputs = rows.map((row) => {
      const input: Record<string, unknown> = { ...row };
      delete input.simId;
      return aiImportRowSchema.parse(input);
    });
    const current = await resolveImportRows(db, inputs);
    if (current.some((row, index) => row.simId !== rows[index].simId))
      throw new BadRequestException(
        'Định danh trong danh sách đã thay đổi; cần nhập và duyệt lại',
      );
    return {
      ids: [...new Set(current.map((row) => row.simId))].sort(),
      inputCount: current.length,
      name: source.filename,
    };
  }

  async execute(
    command: ResolvedAiCommand,
    tx: Db,
  ): Promise<{ message: string; affected: number }> {
    getCurrentAccountId();
    if (command.simIds.length > WRITE_LIMIT)
      throw new BadRequestException('Tối đa 500 SIM cho một thao tác ghi');
    let affected = 1;
    switch (command.operation) {
      case 'create_group':
        await this.groups.create(
          {
            name: command.name!,
            ...(command.description !== undefined
              ? { description: command.description }
              : {}),
            simIds: command.simIds,
          },
          tx,
        );
        break;
      case 'update_group':
        await this.groups.update(
          command.targetId!,
          {
            ...(command.name !== undefined ? { name: command.name } : {}),
            ...(command.description !== undefined
              ? { description: command.description }
              : {}),
          },
          tx,
        );
        break;
      case 'delete_group':
        await this.groups.remove(command.targetId!, tx);
        break;
      case 'add_group_sims':
        affected = (
          await this.groups.addSims(command.targetId!, command.simIds, tx)
        ).count;
        break;
      case 'remove_group_sims':
        affected = (
          await this.groups.removeSims(command.targetId!, command.simIds, tx)
        ).count;
        break;
      case 'create_sim_code':
        await this.simCodes.create(
          {
            code: command.name!,
            ...(command.description !== undefined
              ? { description: command.description }
              : {}),
            simIds: command.simIds,
          },
          tx,
        );
        break;
      case 'update_sim_code':
        await this.simCodes.update(
          command.targetId!,
          {
            ...(command.name !== undefined ? { code: command.name } : {}),
            ...(command.description !== undefined
              ? { description: command.description }
              : {}),
          },
          tx,
        );
        break;
      case 'delete_sim_code':
        await this.simCodes.remove(command.targetId!, tx);
        break;
      case 'assign_sim_code':
        affected = (
          await this.simCodes.assignSims(command.targetId!, command.simIds, tx)
        ).count;
        break;
      case 'unassign_sim_code':
        affected = (
          await this.simCodes.unassignSims(
            command.targetId!,
            command.simIds,
            tx,
          )
        ).count;
        break;
      case 'set_sim_status':
        affected = (
          await this.sims.setInternalStatus(command.simIds, command.status!, tx)
        ).count;
        break;
      default:
        throw new BadRequestException('Lệnh này không được phép ghi');
    }
    return { message: `${TITLES[command.operation]} thành công`, affected };
  }

  async search(
    resource: 'sims' | 'groups' | 'sim_codes',
    query: string,
  ): Promise<{ data: unknown[]; limit: number }> {
    const accountId = getCurrentAccountId();
    const value = query.trim().slice(0, 200);
    if (!value) throw new BadRequestException('Cần từ khóa tìm kiếm');
    if (resource === 'sims')
      return {
        data: await this.prisma.sim.findMany({
          where: {
            accountId,
            OR: [
              { phoneNumber: { contains: value } },
              { imsi: { contains: value } },
              { internalImsi: { contains: value } },
            ],
          },
          select: { ...IDENTITY, status: true, simCodeLabel: true },
          orderBy: { id: 'asc' },
          take: 20,
        }),
        limit: 20,
      };
    if (resource === 'groups')
      return {
        data: await this.prisma.group.findMany({
          where: { accountId, name: { contains: value, mode: 'insensitive' } },
          select: {
            id: true,
            name: true,
            description: true,
            _count: { select: { simGroups: true } },
          },
          orderBy: { id: 'asc' },
          take: 20,
        }),
        limit: 20,
      };
    if (resource === 'sim_codes')
      return {
        data: await this.prisma.simCode.findMany({
          where: { accountId, code: { contains: value, mode: 'insensitive' } },
          select: {
            id: true,
            code: true,
            description: true,
            _count: { select: { sims: true } },
          },
          orderBy: { id: 'asc' },
          take: 20,
        }),
        limit: 20,
      };
    throw new BadRequestException('Loại dữ liệu không được hỗ trợ');
  }

  private async resolveTarget(
    db: Db,
    resource: 'group' | 'simCode',
    target: string,
    context?: AiTurnContext,
    slot = 'target',
  ): Promise<any> {
    if (context?.userText !== undefined) {
      context.bindings ??= [];
      const binding = await this.resolver.resolve(
        resource === 'group' ? 'groups' : 'sim_codes',
        target,
        slot,
        { userText: context.userText, bindings: context.bindings },
        db,
      );
      context.bindings.splice(
        0,
        context.bindings.length,
        ...context.bindings.filter((b) => b.slot !== slot),
        binding,
      );
      return this.targetById(db, resource, binding.id, false);
    }
    const accountId = getCurrentAccountId();
    const field = resource === 'group' ? 'name' : 'code';
    const where = {
      accountId,
      OR: [...(UUID.test(target) ? [{ id: target }] : []), { [field]: target }],
    };
    const found =
      resource === 'group'
        ? await db.group.findMany({
            where,
            select: { id: true, name: true, description: true },
            take: 2,
          })
        : await db.simCode.findMany({
            where,
            select: { id: true, code: true, description: true },
            take: 2,
          });
    if (found.length !== 1)
      throw new BadRequestException(
        found.length
          ? `Có nhiều ${resource === 'group' ? 'nhóm' : 'mã SIM'} khớp "${target}". Vui lòng chọn UUID cụ thể: ${found.map((item) => `${item.name ?? item.code} (${item.id})`).join('; ')}.`
          : `Không tìm thấy ${resource === 'group' ? 'nhóm' : 'mã SIM'} "${target}"`,
      );
    return found[0];
  }

  private async targetById(
    db: Db,
    resource: 'group' | 'simCode',
    id: string,
    review: boolean,
  ): Promise<any> {
    const args = { where: { id, accountId: getCurrentAccountId() } };
    const found =
      resource === 'group'
        ? await db.group.findUnique({
            ...args,
            select: { id: true, name: true, description: true },
          })
        : await db.simCode.findUnique({
            ...args,
            select: { id: true, code: true, description: true },
          });
    if (!found)
      this.invalid('Đối tượng đã bị xóa hoặc không thuộc tài khoản', review);
    return found;
  }

  private async resolveIdentifiers(db: Db, inputs: string[], limit: number) {
    const values = [...new Set(inputs.map(normalizedIdentifier))];
    const phones = [...new Set(values.flatMap(phoneForms))];
    const where: Prisma.SimWhereInput = {
      accountId: getCurrentAccountId(),
      OR: [
        { phoneNumber: { in: phones } },
        { imsi: { in: values } },
        { internalImsi: { in: values } },
      ],
    };
    const total = await db.sim.count({ where });
    if (total > EXPORT_LIMIT)
      throw new BadRequestException(
        'Quá nhiều SIM khớp định danh; cần thu hẹp phạm vi',
      );
    const matches: Identity[] = [];
    for (let skip = 0; skip < total; skip += PAGE) {
      matches.push(
        ...(await db.sim.findMany({
          where,
          select: IDENTITY,
          take: PAGE,
          skip,
          orderBy: { id: 'asc' },
        })),
      );
    }
    const ids = new Set<string>();
    const unresolved: string[] = [];
    const ambiguous: string[] = [];
    for (const value of values) {
      const forms = phoneForms(value);
      const found = matches.filter(
        (sim) =>
          forms.includes(sim.phoneNumber) ||
          sim.imsi === value ||
          sim.internalImsi === value,
      );
      if (!found.length) unresolved.push(value);
      else if (found.length > 1)
        ambiguous.push(
          `${value} (${found.map((sim) => sim.phoneNumber + ' / ' + (sim.imsi ?? 'Chưa có IMSI')).join('; ')})`,
        );
      else ids.add(found[0].id);
    }
    if (unresolved.length || ambiguous.length)
      throw new BadRequestException(
        [
          ...(unresolved.length
            ? ['Không tìm thấy SIM: ' + unresolved.join(', ')]
            : []),
          ...(ambiguous.length
            ? ['Định danh trùng nhiều SIM, cần làm rõ: ' + ambiguous.join(', ')]
            : []),
        ].join('. '),
      );
    if (ids.size > limit)
      throw new BadRequestException(
        `Tối đa ${limit} SIM cho một thao tác; cần thu hẹp phạm vi`,
      );
    return [...ids].sort();
  }

  private async scopeIds(db: Db, where: Prisma.SimWhereInput, limit: number) {
    const total = await db.sim.count({ where });
    if (total > limit)
      throw new BadRequestException(
        `Phạm vi có ${total} SIM, vượt giới hạn ${limit}; cần thu hẹp phạm vi`,
      );
    const ids: string[] = [];
    for (let skip = 0; skip < total; skip += PAGE) {
      const rows = await db.sim.findMany({
        where,
        select: { id: true },
        orderBy: { id: 'asc' },
        take: PAGE,
        skip,
      });
      ids.push(...rows.map((sim) => sim.id));
    }
    if (ids.length !== total)
      throw new ConflictException(
        'Dữ liệu phạm vi đã thay đổi; vui lòng chuẩn bị lại',
      );
    return ids;
  }

  private async groupMemberIds(db: Db, groupId: string) {
    const rows = await db.simGroup.findMany({
      where: { accountId: getCurrentAccountId(), groupId },
      select: { simId: true },
      orderBy: { simId: 'asc' },
      take: WRITE_LIMIT + 1,
    });
    if (rows.length > WRITE_LIMIT)
      throw new BadRequestException(
        'Nhóm có quá 500 SIM; cần thu hẹp thao tác trước khi xóa',
      );
    return rows.map((row) => row.simId).sort();
  }

  private async readSims(
    db: Db,
    command: ResolvedAiCommand,
    review: boolean,
  ): Promise<Identity[]> {
    const select = {
      ...IDENTITY,
      ...(command.operation === 'set_sim_status' ? { status: true } : {}),
      ...([
        'assign_sim_code',
        'unassign_sim_code',
        'create_sim_code',
        'update_sim_code',
        'delete_sim_code',
      ].includes(command.operation)
        ? { simCodeLabel: true }
        : {}),
    };
    const rows: Identity[] = [];
    for (let offset = 0; offset < command.simIds.length; offset += PAGE) {
      rows.push(
        ...(await db.sim.findMany({
          where: {
            accountId: getCurrentAccountId(),
            id: { in: command.simIds.slice(offset, offset + PAGE) },
          },
          select,
          orderBy: { id: 'asc' },
          take: PAGE,
        })),
      );
    }
    if (rows.length !== command.simIds.length)
      this.invalid(
        'Có SIM đã bị xóa hoặc không thuộc tài khoản; vui lòng chuẩn bị lại',
        review,
      );
    return rows.sort((a, b) => a.id.localeCompare(b.id));
  }

  private invalid(message: string, review: boolean): never {
    throw review
      ? new ConflictException(message)
      : new BadRequestException(message);
  }

  /** Stream cascade records into a stable digest instead of loading nested histories. */
  private async cascadeSnapshot(db: Db, groupId?: string, code?: string) {
    const accountId = getCurrentAccountId();
    const configWhere = {
      accountId,
      ...(groupId ? { groupId } : { simCodeLabel: code }),
    };
    const configHash = createHash('sha256');
    const labels: string[] = [];
    let configs = 0;
    for (let skip = 0; ; skip += PAGE) {
      const page = await db.alertConfig.findMany({
        where: configWhere,
        select: {
          id: true,
          label: true,
          thresholdMB: true,
          simId: true,
          groupId: true,
          productCode: true,
          ratingPlanId: true,
          simCodeLabel: true,
          status: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        skip,
        take: PAGE,
      });
      for (const row of page) {
        configHash.update(stable(row) + '\n');
        if (labels.length < 20) labels.push(row.label);
      }
      configs += page.length;
      if (page.length < PAGE) break;
    }
    let checks = 0;
    const checkHash = createHash('sha256');
    if (groupId) {
      for (let skip = 0; ; skip += PAGE) {
        const page = await db.alertCheck.findMany({
          where: { accountId, alert: { accountId, groupId } },
          select: {
            id: true,
            simId: true,
            alertId: true,
            checked: true,
            triggeredAt: true,
            checkedAt: true,
            checkedBy: true,
          },
          orderBy: { id: 'asc' },
          skip,
          take: PAGE,
        });
        for (const row of page) checkHash.update(stable(row) + '\n');
        checks += page.length;
        if (page.length < PAGE) break;
      }
    }
    return {
      configs,
      configHash: configHash.digest('hex'),
      checks,
      checkHash: checkHash.digest('hex'),
      labels,
    };
  }

  private async build(
    command: ResolvedAiCommand,
    db: Db,
    review: boolean,
  ): Promise<PreparedAction> {
    const accountId = getCurrentAccountId();
    const op = command.operation;
    if (command.sourceGroupId) {
      const source = await this.targetById(
        db,
        'group',
        command.sourceGroupId,
        review,
      );
      const currentIds = await this.groupMemberIds(db, source.id);
      if (stable(currentIds) !== stable(command.simIds))
        this.invalid(
          'Thành viên nhóm nguồn đã thay đổi; cần duyệt lại toàn nhóm',
          review,
        );
    }
    if (
      command.simIds.length >
      (op === 'export_sims' ? EXPORT_LIMIT : WRITE_LIMIT)
    )
      this.invalid('Phạm vi vượt giới hạn cho phép', review);
    const isGroup = op.includes('group');
    const target = command.targetId
      ? await this.targetById(
          db,
          isGroup ? 'group' : 'simCode',
          command.targetId,
          review,
        )
      : undefined;
    const sims = await this.readSims(db, command, review);
    const preview: AiPreview = {
      title: TITLES[op],
      description: target
        ? `${isGroup ? 'Nhóm' : 'Mã SIM'}: ${target.name ?? target.code}`
        : (command.name ??
          'Thao tác trên dữ liệu nội bộ của tài khoản hiện tại'),
      columns: [...ID_COLUMNS],
      rows: sims.map(displayIdentity),
      total: sims.length,
      notices: [],
    };
    if (command.scopeDescription)
      preview.notices!.push(`Phạm vi: ${command.scopeDescription}`);
    const state: Record<string, unknown> = {
      operation: op,
      target,
      sims: sims.map(
        ({ id, phoneNumber, imsi, internalImsi, status, simCodeLabel }) => ({
          id,
          phoneNumber,
          imsi,
          internalImsi,
          ...(op === 'set_sim_status' ? { status } : {}),
          ...([
            'assign_sim_code',
            'unassign_sim_code',
            'create_sim_code',
            'update_sim_code',
            'delete_sim_code',
          ].includes(op)
            ? { simCodeLabel }
            : {}),
        }),
      ),
      values: {
        name: command.name,
        description: command.description,
        status: command.status,
      },
      columns: command.columns,
    };
    if (command.inputCount)
      preview.notices!.push(
        `${command.inputCount} định danh đầu vào, ${sims.length} SIM thực tế (đã loại trùng).`,
      );
    if (op === 'set_sim_status') {
      if (
        command.status === 3 &&
        sims.some((sim) => sim.status !== 2 && sim.status !== 3)
      )
        this.invalid(
          'Chỉ có thể xác nhận SIM đã hoạt động; SIM đã xác nhận được giữ nguyên',
          review,
        );
      preview.columns.push(
        { key: 'before', label: 'Trạng thái nội bộ cũ' },
        { key: 'after', label: 'Trạng thái nội bộ mới' },
      );
      preview.rows = sims.map((sim) => ({
        ...displayIdentity(sim),
        before: STATUS[sim.status!],
        after: STATUS[command.status!],
      }));
      const changes = sims.filter(
        (sim) => sim.status !== command.status,
      ).length;
      preview.notices!.push(
        `${changes} SIM cần thay đổi; ${sims.length - changes} SIM đã ở trạng thái đích.`,
      );
      if (command.status === 1)
        preview.notices!.push(
          'Chỉ đặt trạng thái Mới; giữ nguyên lịch sử, dung lượng và ngày sử dụng.',
        );
    }
    if (op === 'add_group_sims' || op === 'remove_group_sims') {
      const members = await db.simGroup.findMany({
        where: { accountId, groupId: target.id, simId: { in: command.simIds } },
        select: { simId: true },
        orderBy: { simId: 'asc' },
        take: PAGE,
      });
      state.membership = members.map((member) => member.simId).sort();
      const existing = new Set(members.map((member) => member.simId));
      if (
        op === 'remove_group_sims' &&
        sims.some((sim) => !existing.has(sim.id))
      )
        this.invalid(
          'Các SIM không thuộc nhóm được yêu cầu gỡ: ' +
            sims
              .filter((sim) => !existing.has(sim.id))
              .map(
                (sim) => `${sim.phoneNumber} / ${sim.imsi ?? 'Chưa có IMSI'}`,
              )
              .join(', ') +
            '. Cần điều chỉnh phạm vi.',
          review,
        );
      preview.columns.push(
        { key: 'before', label: 'Thành viên hiện tại' },
        { key: 'after', label: 'Kết quả' },
      );
      preview.rows = sims.map((sim) => ({
        ...displayIdentity(sim),
        before: existing.has(sim.id) ? target.name : 'Chưa thuộc nhóm',
        after:
          op === 'add_group_sims'
            ? `Thuộc nhóm ${target.name}`
            : `Gỡ khỏi ${target.name}`,
      }));
    }
    if (op === 'create_group' || op === 'delete_group') {
      preview.columns.push({ key: 'after', label: 'Kết quả' });
      preview.rows = sims.map((sim) => ({
        ...displayIdentity(sim),
        after:
          op === 'create_group'
            ? `Thuộc nhóm ${command.name}`
            : `Gỡ khỏi ${target.name}`,
      }));
    }
    if (op === 'delete_group') {
      state.membership = await this.groupMemberIds(db, target.id);
      const cascade = await this.cascadeSnapshot(db, target.id);
      state.cascade = cascade;
      preview.notices!.push(
        `Bỏ liên kết ${sims.length} SIM; xóa ${cascade.configs} cấu hình cảnh báo và ${cascade.checks} lịch sử kiểm tra theo cascade.`,
      );
      if (cascade.labels.length)
        preview.notices!.push(
          'Cấu hình cảnh báo bị xóa: ' +
            cascade.labels.join(', ') +
            (cascade.configs > cascade.labels.length ? '…' : ''),
        );
    }
    if (op === 'create_sim_code' || op === 'update_sim_code') {
      const duplicate =
        command.name === undefined
          ? null
          : await db.simCode.findFirst({
              where: {
                accountId,
                code: command.name,
                ...(target ? { NOT: { id: target.id } } : {}),
              },
              select: { id: true },
            });
      if (duplicate)
        this.invalid(`Mã SIM "${command.name}" đã tồn tại`, review);
    }
    if (
      op === 'delete_sim_code' ||
      (op === 'update_sim_code' && command.name !== undefined)
    ) {
      state.membership = await this.scopeIds(
        db,
        { accountId, simCodeLabel: target.code },
        WRITE_LIMIT,
      );
      const refs = await this.cascadeSnapshot(db, undefined, target.code);
      state.alertReferences = refs;
      if (refs.configs)
        preview.notices!.push(
          `${refs.configs} cấu hình cảnh báo vẫn tham chiếu chuỗi mã ${target.code}: ${refs.labels.join(', ')}. Các cấu hình này không được tự chuyển hoặc xóa.`,
        );
    }
    if (
      [
        'assign_sim_code',
        'unassign_sim_code',
        'create_sim_code',
        'delete_sim_code',
      ].includes(op) ||
      (op === 'update_sim_code' && command.name !== undefined)
    ) {
      if (
        op === 'unassign_sim_code' &&
        sims.some((sim) => sim.simCodeLabel !== target.code)
      )
        this.invalid(
          'Các SIM không thuộc mã SIM được yêu cầu gỡ: ' +
            sims
              .filter((sim) => sim.simCodeLabel !== target.code)
              .map(
                (sim) => `${sim.phoneNumber} / ${sim.imsi ?? 'Chưa có IMSI'}`,
              )
              .join(', ') +
            '. Cần điều chỉnh phạm vi.',
          review,
        );
      const nextCode =
        op === 'delete_sim_code' || op === 'unassign_sim_code'
          ? null
          : (command.name ?? target?.code);
      preview.columns.push(
        { key: 'before', label: 'Mã SIM hiện tại' },
        { key: 'after', label: 'Mã SIM mới' },
      );
      preview.rows = sims.map((sim) => ({
        ...displayIdentity(sim),
        before: sim.simCodeLabel ?? null,
        after: nextCode ?? null,
      }));
    }
    if (op.startsWith('create_') || op.startsWith('update_')) {
      preview.changes = [];
      if (command.name !== undefined)
        preview.changes.push({
          field: isGroup ? 'Tên nhóm' : 'Mã SIM',
          before: target?.name ?? target?.code ?? null,
          after: command.name,
        });
      if (command.description !== undefined)
        preview.changes.push({
          field: 'Mô tả',
          before: target?.description ?? null,
          after: command.description,
        });
    }
    if (op === 'export_sims') {
      preview.description = command.scopeDescription ?? 'Các SIM đã chọn';
      preview.notices!.push(
        'Các đối tượng và cột được giữ cố định; giá trị dữ liệu được lấy tại thời điểm xuất file.',
      );
      preview.notices!.push(
        'Cột xuất: ' +
          this.exportColumns(command)
            .map((column) => column.label)
            .join(', '),
      );
      // Export previews freeze identities only. Unrelated values may legitimately change before download.
      state.sims = sims.map(({ id }) => ({ id }));
      state.scopeDescription = command.scopeDescription;
    }
    return { command, preview, snapshot: digest(state) };
  }

  private exportColumns(command: ResolvedAiCommand) {
    if (
      command.operation !== 'export_sims' ||
      !command.columns?.length ||
      command.columns.some(
        (key) => !AI_EXPORT_COLUMNS.some((column) => column.key === key),
      )
    )
      throw new BadRequestException('Cần chọn các cột xuất hợp lệ');
    return [...new Set(command.columns)].map((key) => ({
      ...AI_EXPORT_COLUMNS.find((column) => column.key === key)!,
    }));
  }

  async exportRows(command: ResolvedAiCommand, tx: Db): Promise<ExportPayload> {
    const accountId = getCurrentAccountId();
    const columns = this.exportColumns(command);
    if (command.simIds.length > EXPORT_LIMIT)
      throw new BadRequestException('Tối đa 10000 dòng cho một file');
    const fields: Record<AiExportColumnKey, string[]> = {
      phone: ['phoneNumber'],
      imsi: ['imsi'],
      internalImsi: ['internalImsi'],
      simCode: ['simCodeLabel'],
      groupName: ['groupName'],
      contract: ['contractCode'],
      ratingPlan: ['ratingPlanName', 'productCode'],
      usedMB: ['usedMB'],
      activated: ['firstUsedAt'],
      vinaphoneActivatedAt: ['vinaphoneActivatedAt'],
      vinaphoneStatus: ['vinaphoneStatus', 'systemStatus'],
      status: ['status'],
      sogMembership: ['sogIsOwner'],
      sogMembers: ['sogIsOwner', 'sogGroupName', 'sogGroupId'],
      simGroups: [],
      note: ['note'],
    };
    const select: Prisma.SimSelect = { id: true };
    for (const column of columns)
      for (const field of fields[column.key]) select[field] = true;
    const rows: Record<string, AiCell>[] = [];
    const ids = [...new Set(command.simIds)].sort();
    for (let offset = 0; offset < ids.length; offset += PAGE) {
      const pageIds = ids.slice(offset, offset + PAGE);
      const page = await tx.sim.findMany({
        where: { accountId, id: { in: pageIds } },
        select,
        orderBy: { id: 'asc' },
        take: PAGE,
      });
      if (page.length !== pageIds.length)
        throw new ConflictException(
          'Có SIM trong phạm vi xuất đã bị xóa; cần chuẩn bị lại',
        );
      const names = new Map<string, string[]>();
      if (columns.some((column) => column.key === 'simGroups')) {
        // Separate bounded relation reads avoid loading relations for columns not requested.
        for (let skip = 0; ; skip += PAGE) {
          const links = await tx.simGroup.findMany({
            where: { accountId, simId: { in: pageIds } },
            select: { simId: true, group: { select: { name: true } } },
            orderBy: [{ simId: 'asc' }, { groupId: 'asc' }],
            skip,
            take: PAGE,
          });
          for (const link of links)
            names.set(link.simId, [
              ...(names.get(link.simId) ?? []),
              link.group.name,
            ]);
          if (links.length < PAGE) break;
        }
      }
      for (const sim of page) {
        const row: Record<string, AiCell> = {};
        for (const { key } of columns)
          row[key] = this.exportValue(key, sim, names.get(sim.id));
        rows.push(row);
      }
    }
    return {
      columns,
      rows,
      total: rows.length,
      exportedAt: new Date().toISOString(),
    };
  }

  private exportValue(
    key: AiExportColumnKey,
    sim: any,
    groupNames?: string[],
  ): AiCell {
    const date = (value: Date | string | null) =>
      value ? new Date(value).toISOString() : null;
    switch (key) {
      case 'phone':
        return sim.phoneNumber;
      case 'imsi':
        return sim.imsi ?? null;
      case 'internalImsi':
        return sim.internalImsi ?? null;
      case 'simCode':
        return sim.simCodeLabel ?? null;
      case 'groupName':
        return sim.groupName ?? null;
      case 'simGroups':
        return groupNames?.sort().join(', ') ?? '';
      case 'contract':
        return sim.contractCode ?? null;
      case 'ratingPlan':
        return sim.ratingPlanName ?? sim.productCode ?? null;
      case 'usedMB':
        return sim.usedMB;
      case 'activated':
        return date(sim.firstUsedAt);
      case 'vinaphoneActivatedAt':
        return date(sim.vinaphoneActivatedAt);
      case 'vinaphoneStatus':
        return this.vinaphoneStatusLabel(sim.vinaphoneStatus, sim.systemStatus);
      case 'status':
        return STATUS[sim.status] ?? sim.status;
      case 'sogMembership':
        return sim.sogIsOwner == null
          ? null
          : sim.sogIsOwner
            ? 'Chủ nhóm'
            : 'Thành viên';
      case 'sogMembers':
        return sim.sogIsOwner && sim.sogGroupId
          ? (sim.sogGroupName ?? sim.sogGroupId)
          : null;
      case 'note':
        return sim.note ?? null;
    }
  }

  private vinaphoneStatusLabel(
    status: number | null,
    system: string | null,
  ): string | number | null {
    return (
      (
        {
          2: 'Đang hoạt động',
          3: 'Khoá 1 chiều',
          4: 'Khoá 2 chiều',
          5: 'Đã hủy',
        } as Record<number, string>
      )[status!] ??
      system ??
      status ??
      null
    );
  }
}
