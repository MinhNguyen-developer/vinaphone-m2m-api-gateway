import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { normalizedAiResourceLabel } from './ai-query-sql';
import { getCurrentAccountId } from '../prisma/tenant-context';
import {
  aiLookupContextSchema,
  aiResolutionViewSchema,
} from './ai-query.schema';
import type {
  AiLookupContext,
  AiNamedResource,
  AiResolutionView,
  AiTargetBinding,
} from './ai-query.types';

export type AiQueryDatabase = Pick<Prisma.TransactionClient, '$queryRaw'>;
type Candidate = AiResolutionView['candidates'][number];
export class AiResolutionRequired extends Error {
  constructor(public readonly view: AiResolutionView) {
    super('Cần chọn tài nguyên rõ ràng');
    this.name = 'AiResolutionRequired';
  }
}
export const normalizeResourceName = (value: string) =>
  value.normalize('NFC').toLocaleLowerCase('vi').trim().replace(/\s+/gu, ' ');
/** Literal matching only: no model-controlled regex and no accent folding. */
export function hasLiteralEvidence(userText: string, target: string): boolean {
  const source = normalizeResourceName(userText),
    name = normalizeResourceName(target);
  let at = source.indexOf(name);
  while (name && at >= 0) {
    const before = source.slice(0, at),
      after = source.slice(at + name.length);
    // A connector between name characters is part of the name, unlike trailing
    // sentence punctuation or quotes. Never authorize VN37 from VN37-8 / VN37.8.
    const joinedBefore = /[\p{L}\p{N}_][._/+@:#-]*$/u.test(before);
    const joinedAfter = /^[._/+@:#-]*[\p{L}\p{N}_]/u.test(after);
    if (!joinedBefore && !joinedAfter) return true;
    at = source.indexOf(name, at + 1);
  }
  return false;
}
const fold = (v: string) =>
  normalizeResourceName(v)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd');
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(
        next[j - 1] + 1,
        prev[j] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    prev = next;
  }
  return prev[b.length];
}
/** Only identifiers in these fixed SQL fragments can become SQL syntax. */
function resourceSql(resource: AiNamedResource, account: string) {
  if (resource === 'groups')
    return {
      from: Prisma.sql`groups r`,
      label: Prisma.sql`r.name`,
      count: Prisma.sql`(SELECT count(*)::int FROM sim_groups sg JOIN sims s ON s.id = sg.sim_id AND s.account_id = ${account}::uuid WHERE sg.group_id = r.id AND sg.account_id = ${account}::uuid)`,
    };
  return {
    from: Prisma.sql`sim_codes r`,
    label: Prisma.sql`r.code`,
    count: Prisma.sql`(SELECT count(*)::int FROM sims s WHERE s.sim_code_id = r.code AND s.account_id = ${account}::uuid)`,
  };
}
@Injectable()
export class AiResourceResolverService {
  constructor(private readonly prisma: PrismaService) {}
  async resolve(
    resource: AiNamedResource,
    target: string,
    slot: string,
    context: AiLookupContext,
    db?: AiQueryDatabase,
  ): Promise<AiTargetBinding> {
    const parsed = aiLookupContextSchema.safeParse(context);
    if (
      !parsed.success ||
      !['groups', 'sim_codes'].includes(resource) ||
      !target.trim() ||
      target.length > 200 ||
      !slot ||
      slot.length > 200
    )
      throw new BadRequestException('Ngữ cảnh tài nguyên không hợp lệ');
    const binding = parsed.data.bindings.find((b) => b.slot === slot);
    if (!binding && !hasLiteralEvidence(context.userText, target))
      throw new BadRequestException(
        'Tên tài nguyên không có trong yêu cầu hiện tại; hãy chọn rõ',
      );
    if (!db)
      return this.readTransaction((tx) =>
        this.resolve(resource, target, slot, context, tx),
      );
    if (binding) {
      if (binding.resource !== resource || binding.requested !== target)
        throw new ConflictException('Phạm vi đã chọn không còn khớp');
      const current = await this.byId(resource, binding.id, db);
      if (!current || current.label !== binding.label)
        throw new ConflictException(
          'Tài nguyên đã đổi tên hoặc bị xoá; hãy chọn lại',
        );
      return { ...binding };
    }
    const account = getCurrentAccountId(),
      sql = resourceSql(resource, account);
    const exact = await db.$queryRaw<Candidate[]>(
      Prisma.sql`SELECT r.id::text AS id, ${sql.label} AS label, ${sql.count} AS "simCount" FROM ${sql.from} WHERE r.account_id = ${account}::uuid AND (r.id::text = ${target} OR ${normalizedAiResourceLabel(sql.label)} = ${normalizeResourceName(target)}) ORDER BY ${sql.label}, r.id LIMIT 6`,
    );
    if (exact.length === 1)
      return {
        resource,
        requested: target,
        slot,
        id: exact[0].id,
        label: exact[0].label,
      };
    if (exact.length > 1)
      this.required(resource, target, slot, exact.slice(0, 5), [
        'Nhiều tên trùng sau chuẩn hoá; hãy chọn đúng tài nguyên.',
      ]);
    const [count] = await db.$queryRaw<{ total: number }[]>(
      Prisma.sql`SELECT count(*)::int AS total FROM ${sql.from} WHERE r.account_id = ${account}::uuid`,
    );
    if (Number(count.total) > 2000)
      this.required(
        resource,
        target,
        slot,
        [],
        [
          'Có hơn 2000 tên; hãy nhập rõ hơn hoặc dùng bảng tìm kiếm phân trang.',
        ],
      );
    const names = await db.$queryRaw<Candidate[]>(
      Prisma.sql`SELECT r.id::text AS id, ${sql.label} AS label, ${sql.count} AS "simCount" FROM ${sql.from} WHERE r.account_id = ${account}::uuid ORDER BY ${sql.label}, r.id LIMIT 2001`,
    );
    if (names.length > 2000)
      this.required(
        resource,
        target,
        slot,
        [],
        ['Có hơn 2000 tên; hãy thu hẹp yêu cầu.'],
      );
    const wanted = fold(target);
    const candidates = names
      .map((c) => {
        const label = fold(c.label);
        return {
          c,
          prefix: wanted.length > 0 && label.startsWith(wanted),
          score:
            distance(wanted, label) / Math.max(wanted.length, label.length, 1),
        };
      })
      .filter(({ prefix, score }) => prefix || score <= 0.4)
      .sort(
        (a, b) =>
          Number(b.prefix) - Number(a.prefix) ||
          a.score - b.score ||
          a.c.label.localeCompare(b.c.label, 'vi') ||
          a.c.id.localeCompare(b.c.id),
      )
      .slice(0, 5)
      .map(({ c }) => c);
    this.required(resource, target, slot, candidates, [
      'Không tìm thấy tên chính xác. Gợi ý chưa được chọn.',
    ]);
  }
  async verifyChoice(
    view: AiResolutionView,
    candidateId: string,
    db?: AiQueryDatabase,
  ): Promise<AiTargetBinding> {
    const parsed = aiResolutionViewSchema.safeParse(view);
    if (!parsed.success) throw new BadRequestException('Lựa chọn không hợp lệ');
    const candidate = parsed.data.candidates.find((c) => c.id === candidateId);
    if (
      !candidate ||
      (view.status === 'selected' && view.selectedId !== candidateId)
    )
      throw new BadRequestException('Ứng viên không thuộc lựa chọn');
    if (!db)
      return this.readTransaction((tx) =>
        this.verifyChoice(view, candidateId, tx),
      );
    const current = await this.byId(view.resource, candidateId, db);
    if (!current || current.label !== candidate.label)
      throw new ConflictException(
        'Tài nguyên đã đổi tên hoặc bị xoá; hãy chọn lại',
      );
    return {
      resource: view.resource,
      requested: view.requested,
      slot: view.slot,
      id: candidate.id,
      label: candidate.label,
    };
  }
  /** Explicit clients are bounded by their owner; standalone reads own this local transaction. */
  private readTransaction<T>(
    work: (db: AiQueryDatabase) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '10s'`;
        return work(tx);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 10000,
        maxWait: 2000,
      },
    );
  }
  private async byId(
    resource: AiNamedResource,
    id: string,
    db: AiQueryDatabase,
  ): Promise<Candidate | undefined> {
    const account = getCurrentAccountId(),
      sql = resourceSql(resource, account);
    const rows = await db.$queryRaw<Candidate[]>(
      Prisma.sql`SELECT r.id::text AS id, ${sql.label} AS label, ${sql.count} AS "simCount" FROM ${sql.from} WHERE r.account_id = ${account}::uuid AND r.id::text = ${id}`,
    );
    return rows[0];
  }
  private required(
    resource: AiNamedResource,
    requested: string,
    slot: string,
    candidates: Candidate[],
    notices: string[],
  ): never {
    throw new AiResolutionRequired({
      id: randomUUID(),
      resource,
      requested,
      slot,
      candidates,
      notices,
      status: 'pending',
    });
  }
}
