import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { getCurrentAccountId } from '../prisma/tenant-context';
import {
  AiResourceResolverService,
  hasLiteralEvidence,
  normalizeResourceName,
} from './ai-resource-resolver.service';
import {
  aiLookupContextSchema,
  aiQuerySchema,
  aiStoredQuerySchema,
} from './ai-query.schema';
import {
  buildAiResourceQuery,
  buildAiSimQuery,
  normalizedAiResourceLabel,
} from './ai-query-sql';
import type {
  AiLookupContext,
  AiQueryInput,
  AiQueryPage,
  AiQuerySummary,
  AiStoredQuery,
  AiTargetBinding,
} from './ai-query.types';
import type { AiColumn } from './ai.types';

const labels: Record<string, string> = {
  phone: 'Số điện thoại',
  imsi: 'IMSI',
  internalImsi: 'IMSI nội bộ',
  statuses: 'Trạng thái nội bộ',
  vinaphoneStatuses: 'Trạng thái Vinaphone',
  simTypes: 'Loại SIM',
  sogRoles: 'Vai trò SOG',
  systemStatuses: 'Trạng thái hệ thống',
  productCodes: 'Mã sản phẩm',
  contractCodes: 'Mã hợp đồng',
  groups: 'Nhóm nội bộ',
  simCodes: 'Mã SIM',
  ratingPlanIds: 'ID gói cước',
  ratingPlanNames: 'Tên gói cước',
  usedMB: 'Dung lượng hiện tại (MB)',
  monthlyUsedMB: 'Dung lượng tháng (MB)',
  firstUsedAt: 'Ngày sử dụng đầu tiên',
  activatedAt: 'Ngày kích hoạt Vinaphone',
  status: 'Trạng thái nội bộ',
  vinaphoneStatus: 'Trạng thái Vinaphone',
  simType: 'Loại SIM',
  sogRole: 'Vai trò SOG',
  simCode: 'Mã SIM',
  ratingPlan: 'Gói cước',
  label: 'Tên / giá trị',
  simCount: 'Số SIM',
  count: 'Số SIM',
  sum: 'Tổng dung lượng SIM không phải chủ (MB)',
  avg: 'Trung bình có dữ liệu (MB)',
  min: 'Nhỏ nhất (MB)',
  max: 'Lớn nhất (MB)',
  ownerSum: 'Dung lượng nhóm cước, SIM chủ (MB)',
  ownerMonthlyUsedMB: 'Dung lượng tháng của SIM chủ (MB)',
};
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new BadRequestException({
      message: 'Truy vấn không hợp lệ',
      errors: result.error.issues,
    });
  return result.data;
}
function ensurePayload(value: unknown): void {
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') <= 65536) return;
  } catch {
    /* Invalid JSON is never a descriptor. */
  }
  throw new BadRequestException(
    'Mô tả truy vấn vượt giới hạn 64 KiB hoặc không phải JSON hợp lệ',
  );
}
function describe(input: AiQueryInput, context: AiLookupContext): string {
  const roleNames: Record<string, string> = {
    owner: 'SIM chủ',
    member: 'thành viên',
    unknown: 'chưa xác định',
  };
  const branch = (
    filters: NonNullable<AiQueryInput['filters']>,
    prefix: string,
  ) =>
    Object.entries(filters)
      .filter(([k]) => k !== 'groupMatch')
      .map(([key, value]) => {
        let detail: string;
        if (Array.isArray(value))
          detail = value
            .map(
              (v, i) =>
                context.bindings.find((b) => b.slot === `${prefix}.${key}.${i}`)
                  ?.label ??
                (key === 'sogRoles' ? roleNames[String(v)] : String(v)),
            )
            .join(' hoặc ');
        else if (value && typeof value === 'object') {
          if ('value' in value)
            detail = `${value.match === 'exact' ? 'chính xác' : 'chứa'} ${value.value}`;
          else if ('from' in value || 'to' in value)
            detail = `từ ${value.from ?? 'không giới hạn'} đến hết ${value.to ?? 'không giới hạn'}`;
          else {
            const range = value as { min?: number; max?: number };
            detail = `từ ${range.min ?? 'không giới hạn'} đến ${range.max ?? 'không giới hạn'}`;
          }
        } else detail = String(value);
        return `${labels[key] ?? key}${key === 'groups' && filters.groupMatch === 'all' ? ' (tất cả)' : ''}: ${detail}`;
      })
      .join('; ');
  const scope = [
    'Tài khoản hiện tại',
    ...(input.month
      ? [`phạm vi SIM hiện tại, dung lượng tháng ${input.month}`]
      : []),
    ...(input.query
      ? [
          `Từ khoá: ${context.bindings.find((b) => b.slot === 'query')?.label ?? input.query}`,
        ]
      : []),
  ];
  if (input.filters) scope.push(branch(input.filters, 'filters'));
  if (input.anyOf)
    scope.push(
      `Và ít nhất một nhánh: ${input.anyOf.map((f, i) => `(${branch(f, `anyOf.${i}`)})`).join(' hoặc ')}`,
    );
  if (input.top)
    scope.push(
      `Top ${input.top}; tổng khớp trong phần thống kê là toàn bộ phạm vi`,
    );
  if (input.sort)
    scope.push(
      `Sắp xếp ${labels[input.sort.field]} ${input.sort.direction === 'asc' ? 'tăng dần' : 'giảm dần'}`,
    );
  return scope.join(' · ');
}
function columns(input: AiQueryInput): AiColumn[] {
  const fields =
    input.kind === 'statistics'
      ? [
          'label',
          'count',
          ...(input.metric === 'monthlyUsage'
            ? ['sum', 'avg', 'min', 'max', 'ownerSum']
            : []),
        ]
      : input.resource !== 'sims'
        ? ['label', 'simCount']
        : [
            'phone',
            'imsi',
            'internalImsi',
            'status',
            'vinaphoneStatus',
            'simType',
            'sogRole',
            'simCode',
            'ratingPlan',
            'usedMB',
            'firstUsedAt',
            'activatedAt',
            ...(input.month ? ['monthlyUsedMB', 'ownerMonthlyUsedMB'] : []),
          ];
  return fields.map((key) => ({
    key,
    label:
      key === 'count' && input.resource !== 'sims'
        ? input.resource === 'groups'
          ? 'Số nhóm nội bộ'
          : 'Số mã SIM'
        : labels[key],
  }));
}
/** Raw JSON numbers must remain serializable and must not silently lose integer precision. */
function safeResult(result: {
  rows: AiQueryPage['rows'];
  total: number;
  summary: AiQuerySummary['summary'];
}): void {
  for (const row of result.rows)
    for (const value of Object.values(row)) {
      if (
        value !== null &&
        typeof value !== 'number' &&
        typeof value !== 'string'
      )
        throw new BadRequestException('Kiểu ô dữ liệu không hợp lệ');
      if (
        typeof value === 'number' &&
        (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)
      )
        throw new BadRequestException('Số liệu vượt giới hạn chính xác');
    }
  for (const item of result.summary)
    if (
      item.value !== null &&
      (!Number.isFinite(item.value) ||
        Math.abs(item.value) > Number.MAX_SAFE_INTEGER)
    )
      throw new BadRequestException('Thống kê vượt giới hạn chính xác');
  if (!Number.isSafeInteger(result.total) || result.total < 0)
    throw new BadRequestException('Tổng số không hợp lệ');
}
@Injectable()
export class AiQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: AiResourceResolverService,
  ) {}
  async execute(
    input: AiQueryInput,
    context: AiLookupContext,
    page = 1,
    pageSize = 20,
    id: string = randomUUID(),
  ): Promise<{ stored: AiStoredQuery; result: AiQueryPage }> {
    const validated = parse(aiQuerySchema, input),
      lookup = parse(aiLookupContextSchema, context);
    if (
      validated.resource !== 'sims' &&
      validated.query &&
      !lookup.bindings.some((binding) => binding.slot === 'query') &&
      !hasLiteralEvidence(lookup.userText, validated.query)
    )
      throw new BadRequestException(
        'Tên tài nguyên không có trong yêu cầu hiện tại; hãy chọn rõ',
      );
    parse(z.string().uuid(), id);
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000 ||
      ![20, 50, 100].includes(pageSize) ||
      !Number.isSafeInteger((page - 1) * pageSize)
    )
      throw new BadRequestException('Trang hoặc kích thước trang không hợp lệ');
    ensurePayload({ input: validated, context: lookup });
    const account = getCurrentAccountId();
    return this.prisma.$transaction(
      async (db) => {
        await db.$executeRaw`SET LOCAL statement_timeout = '10s'`;
        const bindings: AiTargetBinding[] = [];
        const resolveFilters = async (
          filters: AiQueryInput['filters'],
          prefix: string,
        ) => {
          if (!filters) return;
          for (const [key, resource] of [
            ['groups', 'groups'],
            ['simCodes', 'sim_codes'],
          ] as const)
            for (const [i, target] of (filters[key] ?? []).entries()) {
              bindings.push(
                await this.resolver.resolve(
                  resource,
                  target,
                  `${prefix}.${key}.${i}`,
                  lookup,
                  db,
                ),
              );
            }
          if (filters.ratingPlanNames) {
            const plans = await db.$queryRaw<{ normalized: string }[]>(
              Prisma.sql`SELECT ${normalizedAiResourceLabel(Prisma.sql`rp.name`)} AS normalized FROM rating_plans rp WHERE rp.account_id = ${account}::uuid AND ${normalizedAiResourceLabel(Prisma.sql`rp.name`)} IN (${Prisma.join(filters.ratingPlanNames.map(normalizeResourceName))}) LIMIT 41`,
            );
            for (const name of filters.ratingPlanNames)
              if (
                plans.filter(
                  (p) => p.normalized === normalizeResourceName(name),
                ).length !== 1
              )
                throw new BadRequestException(
                  `Gói cước “${name}” không duy nhất hoặc không tồn tại; hãy dùng ID gói cước`,
                );
          }
        };
        await resolveFilters(validated.filters, 'filters');
        for (const [i, f] of (validated.anyOf ?? []).entries())
          await resolveFilters(f, `anyOf.${i}`);
        if (
          validated.resource !== 'sims' &&
          validated.query &&
          lookup.bindings.some((b) => b.slot === 'query')
        )
          bindings.push(
            await this.resolver.resolve(
              validated.resource,
              validated.query,
              'query',
              lookup,
              db,
            ),
          );
        const resolvedContext: AiLookupContext = {
          userText: lookup.userText,
          bindings,
        };
        const run = async () => {
          const sql =
            validated.resource === 'sims'
              ? buildAiSimQuery(
                  validated,
                  resolvedContext,
                  account,
                  page,
                  pageSize,
                )
              : buildAiResourceQuery(
                  validated,
                  resolvedContext,
                  account,
                  page,
                  pageSize,
                );
          const [result] = await db.$queryRaw<
            {
              rows: AiQueryPage['rows'];
              total: number;
              summary: AiQuerySummary['summary'];
            }[]
          >(sql);
          return result;
        };
        let data = await run();
        // A partial resource query remains a normal list. Only zero matches require clarification.
        if (
          validated.resource !== 'sims' &&
          validated.query &&
          !bindings.some((b) => b.slot === 'query') &&
          data.summary.find((s) => s.key === 'matched')?.value === 0
        ) {
          bindings.push(
            await this.resolver.resolve(
              validated.resource,
              validated.query,
              'query',
              lookup,
              db,
            ),
          );
          data = await run();
        }
        safeResult(data);
        const notices = [
          'Mỗi trang đọc dữ liệu tại thời điểm mới; thay đổi dữ liệu có thể làm dịch chuyển kết quả.',
        ];
        if (validated.month)
          notices.push(
            'Chỉ dùng dung lượng tháng đang lưu; không thể xác nhận độ mới hoặc độ đúng của số 0 lịch sử. Thời điểm đọc không phải thời điểm đồng bộ.',
            'SIM chủ được tách riêng; không cộng dung lượng nhóm cước vào tổng SIM không phải chủ. Vai trò chưa xác định được giữ theo DB.',
          );
        if (validated.groupBy === 'group')
          notices.push(
            'Nhóm có thể chồng lấn: một SIM được đếm ở từng nhóm, tổng chung chỉ đếm SIM duy nhất.',
          );
        const summary: AiQuerySummary = {
          id,
          title: `${validated.kind === 'statistics' ? 'Thống kê' : 'Tìm kiếm'} ${validated.resource === 'sims' ? 'SIM' : validated.resource === 'groups' ? 'nhóm nội bộ' : 'mã SIM'}`,
          description: describe(validated, resolvedContext),
          total: data.total,
          readAt: new Date().toISOString(),
          notices,
          summary: data.summary,
        };
        const result: AiQueryPage = {
          ...summary,
          version: 1,
          columns: columns(validated),
          rows: data.rows,
          page,
          pageSize,
        };
        const stored: AiStoredQuery = {
          version: 1,
          id,
          input: validated,
          context: resolvedContext,
          initial: summary,
        };
        parse(aiStoredQuerySchema, stored);
        ensurePayload(stored);
        return { stored, result };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 10000,
        maxWait: 2000,
      },
    );
  }
  async read(
    stored: AiStoredQuery,
    page = 1,
    pageSize = 20,
  ): Promise<AiQueryPage> {
    ensurePayload(stored);
    const validated = parse(aiStoredQuerySchema, stored);
    for (const [filters, prefix] of [
      [validated.input.filters, 'filters'],
      ...(validated.input.anyOf ?? []).map(
        (f, i) => [f, `anyOf.${i}`] as const,
      ),
    ] as const) {
      if (!filters) continue;
      for (const key of ['groups', 'simCodes'] as const)
        for (const [i, name] of (filters[key] ?? []).entries())
          if (
            !validated.context.bindings.some(
              (b) => b.slot === `${prefix}.${key}.${i}` && b.requested === name,
            )
          )
            throw new BadRequestException('Mô tả thiếu tài nguyên đã xác minh');
    }
    return (
      await this.execute(
        validated.input,
        validated.context,
        page,
        pageSize,
        validated.id,
      )
    ).result;
  }
}
