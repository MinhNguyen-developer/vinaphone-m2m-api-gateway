import { Prisma } from '../generated/prisma';
import type {
  AiLookupContext,
  AiQueryFilters,
  AiQueryInput,
} from './ai-query.types';

type Sql = Prisma.Sql;
const and = (parts: Sql[]) =>
  parts.length
    ? Prisma.sql`(${Prisma.join(parts, ' AND ')})`
    : Prisma.sql`TRUE`;
const or = (parts: Sql[]) =>
  parts.length
    ? Prisma.sql`(${Prisma.join(parts, ' OR ')})`
    : Prisma.sql`FALSE`;
const like = (value: string) => `%${value.replace(/[\\%_]/g, '\\$&')}%`;
// PostgreSQL's \s omits some Unicode spaces recognized by JavaScript.
const resourceWhitespace =
  '[\\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+';
export function normalizedAiResourceLabel(column: Sql): Sql {
  return Prisma.sql`lower(trim(regexp_replace(normalize(${column}, NFC), ${resourceWhitespace}, ' ', 'g')))`;
}
const normalName = (value: string) =>
  value.normalize('NFC').toLocaleLowerCase('vi').trim().replace(/\s+/gu, ' ');
/** Vietnam dates are inclusive locally; use a half-open UTC instant interval. */
function dateConditions(
  column: Sql,
  range: { from?: string; to?: string },
): Sql[] {
  const predicates: Sql[] = [];
  if (range.from)
    predicates.push(
      Prisma.sql`${column} >= ${new Date(`${range.from}T00:00:00+07:00`)}`,
    );
  if (range.to)
    predicates.push(
      Prisma.sql`${column} < ${new Date(new Date(`${range.to}T00:00:00+07:00`).getTime() + 86400000)}`,
    );
  return predicates;
}
function filterConditions(
  f: AiQueryFilters,
  prefix: string,
  context: AiLookupContext,
  account: string,
): Sql {
  const parts: Sql[] = [];
  for (const [key, column] of [
    ['phone', Prisma.sql`s.phone_number`],
    ['imsi', Prisma.sql`s.imsi`],
    ['internalImsi', Prisma.sql`s.internal_imsi`],
  ] as const) {
    const value = f[key];
    if (value)
      parts.push(
        value.match === 'exact'
          ? Prisma.sql`${column} = ${value.value}`
          : Prisma.sql`${column} ILIKE ${like(value.value)}`,
      );
  }
  for (const [key, column] of [
    ['statuses', Prisma.sql`s.status`],
    ['vinaphoneStatuses', Prisma.sql`s.vinaphone_status`],
    ['simTypes', Prisma.sql`s.sim_type`],
    ['systemStatuses', Prisma.sql`s.system_status`],
    ['productCodes', Prisma.sql`s.product_code`],
    ['contractCodes', Prisma.sql`s.contract_code`],
    ['ratingPlanIds', Prisma.sql`s.rating_plan_id`],
  ] as const) {
    const values = f[key];
    if (values) parts.push(Prisma.sql`${column} IN (${Prisma.join(values)})`);
  }
  if (f.sogRoles)
    parts.push(
      or(
        f.sogRoles.map((role) =>
          role === 'unknown'
            ? Prisma.sql`s.sog_is_owner IS NULL`
            : Prisma.sql`s.sog_is_owner = ${role === 'owner'}`,
        ),
      ),
    );
  if (f.groups) {
    const ids = [
      ...new Set(
        f.groups.map(
          (_, i) =>
            context.bindings.find((b) => b.slot === `${prefix}.groups.${i}`)!
              .id,
        ),
      ),
    ];
    const membership = (id: string) =>
      Prisma.sql`EXISTS (SELECT 1 FROM sim_groups sg JOIN groups g ON g.id = sg.group_id AND g.account_id = ${account}::uuid WHERE sg.account_id = ${account}::uuid AND sg.sim_id = s.id AND sg.group_id = ${id}::uuid)`;
    parts.push(
      f.groupMatch === 'all'
        ? and(ids.map(membership))
        : or(ids.map(membership)),
    );
  }
  if (f.simCodes) {
    const ids = f.simCodes.map(
      (_, i) =>
        context.bindings.find((b) => b.slot === `${prefix}.simCodes.${i}`)!.id,
    );
    parts.push(
      Prisma.sql`EXISTS (SELECT 1 FROM sim_codes c WHERE c.account_id = ${account}::uuid AND c.code = s.sim_code_id AND c.id::text IN (${Prisma.join(ids)}))`,
    );
  }
  if (f.ratingPlanNames)
    parts.push(
      Prisma.sql`EXISTS (SELECT 1 FROM rating_plans rp WHERE rp.account_id = ${account}::uuid AND rp.rating_plan_id = s.rating_plan_id AND ${normalizedAiResourceLabel(Prisma.sql`rp.name`)} IN (${Prisma.join(f.ratingPlanNames.map(normalName))}))`,
    );
  for (const [key, column] of [
    ['usedMB', Prisma.sql`s.used_mb`],
    ['monthlyUsedMB', Prisma.sql`u.data_used_mb`],
  ] as const) {
    const range = f[key];
    if (range) {
      if (key === 'monthlyUsedMB') parts.push(Prisma.sql`u.data_used_mb >= 0`);
      if (range.min !== undefined)
        parts.push(Prisma.sql`${column} >= ${range.min}`);
      if (range.max !== undefined)
        parts.push(Prisma.sql`${column} <= ${range.max}`);
    }
  }
  if (f.firstUsedAt)
    parts.push(...dateConditions(Prisma.sql`s.first_used_at`, f.firstUsedAt));
  if (f.activatedAt)
    parts.push(
      ...dateConditions(Prisma.sql`s.vinaphone_activated_at`, f.activatedAt),
    );
  return and(parts);
}
const validMember = Prisma.sql`m.sog_is_owner IS NOT TRUE AND m.monthly_value >= 0`;
const validOwner = Prisma.sql`m.sog_is_owner IS TRUE AND m.monthly_value >= 0`;
/** COUNT(m.id), rather than COUNT(*), preserves real empty left-joined buckets. */
function aggregateColumns(monthly: boolean): Sql {
  if (!monthly) return Prisma.sql`count(m.id)::int AS count`;
  return Prisma.sql`count(m.id)::int AS count,
    count(m.id) FILTER (WHERE ${validMember})::int AS valid,
    count(m.id) FILTER (WHERE m.sog_is_owner IS NOT TRUE AND m.monthly_value IS NULL)::int AS missing,
    count(m.id) FILTER (WHERE m.sog_is_owner IS NOT TRUE AND m.monthly_value < 0)::int AS negative,
    count(m.id) FILTER (WHERE m.sog_is_owner IS NULL)::int AS "unknownRoleCount",
    sum(m.monthly_value) FILTER (WHERE ${validMember}) AS sum,
    avg(m.monthly_value) FILTER (WHERE ${validMember}) AS avg,
    min(m.monthly_value) FILTER (WHERE ${validMember}) AS min,
    max(m.monthly_value) FILTER (WHERE ${validMember}) AS max,
    count(m.id) FILTER (WHERE m.sog_is_owner IS TRUE)::int AS "ownerCount",
    count(m.id) FILTER (WHERE ${validOwner})::int AS "ownerValid",
    count(m.id) FILTER (WHERE m.sog_is_owner IS TRUE AND m.monthly_value IS NULL)::int AS "ownerMissing",
    count(m.id) FILTER (WHERE m.sog_is_owner IS TRUE AND m.monthly_value < 0)::int AS "ownerNegative",
    sum(m.monthly_value) FILTER (WHERE ${validOwner}) AS "ownerSum",
    avg(m.monthly_value) FILTER (WHERE ${validOwner}) AS "ownerAvg",
    min(m.monthly_value) FILTER (WHERE ${validOwner}) AS "ownerMin",
    max(m.monthly_value) FILTER (WHERE ${validOwner}) AS "ownerMax"`;
}
const summarySpecs = [
  ['matched', 'SIM khớp phạm vi', 'count'],
  ['valid', 'SIM không phải chủ có dung lượng hợp lệ', 'valid'],
  ['missing', 'SIM không phải chủ thiếu bản ghi hoặc null', 'missing'],
  ['negative', 'SIM không phải chủ có giá trị âm bị loại', 'negative'],
  ['unknownRoleCount', 'SIM chưa xác định vai trò SOG', 'unknownRoleCount'],
  ['sum', 'Tổng dung lượng SIM không phải chủ', 'sum', 'MB'],
  ['avg', 'Trung bình SIM không phải chủ có dữ liệu', 'avg', 'MB'],
  ['min', 'Nhỏ nhất của SIM không phải chủ', 'min', 'MB'],
  ['max', 'Lớn nhất của SIM không phải chủ', 'max', 'MB'],
  ['ownerCount', 'SIM chủ được tách riêng', 'ownerCount'],
  ['ownerValid', 'SIM chủ có dung lượng hợp lệ', 'ownerValid'],
  ['ownerMissing', 'SIM chủ thiếu bản ghi hoặc null', 'ownerMissing'],
  ['ownerNegative', 'SIM chủ có giá trị âm bị loại', 'ownerNegative'],
  ['ownerSum', 'Tổng dung lượng nhóm cước (SIM chủ)', 'ownerSum', 'MB'],
  ['ownerAvg', 'Trung bình dung lượng nhóm cước (SIM chủ)', 'ownerAvg', 'MB'],
  ['ownerMin', 'Nhỏ nhất của nhóm cước (SIM chủ)', 'ownerMin', 'MB'],
  ['ownerMax', 'Lớn nhất của nhóm cước (SIM chủ)', 'ownerMax', 'MB'],
] as const;
function summaryJson(monthly: boolean): Sql {
  // All aggregate identifiers below come from the fixed list immediately above.
  const summaries = (monthly ? summarySpecs : summarySpecs.slice(0, 1)).map(
    ([key, label, column, unit]) =>
      Prisma.sql`jsonb_build_object('key', ${key}::text, 'label', ${label}::text, 'value', a.${Prisma.raw(`"${column}"`)}${unit ? Prisma.sql`, 'unit', ${unit}::text` : Prisma.empty})`,
  );
  return Prisma.sql`jsonb_build_array(${Prisma.join(summaries)})`;
}
function grouping(input: AiQueryInput, account: string): Sql {
  if (!input.groupBy)
    return Prisma.sql`SELECT 'all'::text AS id, 'Tổng SIM'::text AS label, ${aggregateColumns(input.metric === 'monthlyUsage')} FROM matched m`;
  const monthly = input.metric === 'monthlyUsage';
  if (input.groupBy === 'group')
    return Prisma.sql`
    SELECT b.id, b.label, ${aggregateColumns(monthly)} FROM (
      SELECT g.id::text AS id, g.name AS label FROM groups g WHERE g.account_id = ${account}::uuid
      UNION ALL SELECT 'null', 'Chưa gán'
    ) b LEFT JOIN (
      SELECT DISTINCT sg.group_id::text AS bucket_id, m.* FROM matched m JOIN sim_groups sg ON sg.sim_id = m.id AND sg.account_id = ${account}::uuid JOIN groups g ON g.id = sg.group_id AND g.account_id = ${account}::uuid
      UNION ALL
      SELECT 'null' AS bucket_id, m.* FROM matched m WHERE NOT EXISTS (SELECT 1 FROM sim_groups sg JOIN groups g ON g.id = sg.group_id AND g.account_id = ${account}::uuid WHERE sg.sim_id = m.id AND sg.account_id = ${account}::uuid)
    ) m ON m.bucket_id = b.id GROUP BY b.id, b.label`;
  if (input.groupBy === 'simCode')
    return Prisma.sql`
    SELECT b.id, b.label, ${aggregateColumns(monthly)} FROM (
      SELECT c.id::text AS id, c.code AS label FROM sim_codes c WHERE c.account_id = ${account}::uuid
      UNION ALL SELECT 'null', 'Chưa gán'
    ) b LEFT JOIN (
      SELECT coalesce(c.id::text, 'null') AS bucket_id, m.* FROM matched m LEFT JOIN sim_codes c ON c.code = m.sim_code_id AND c.account_id = ${account}::uuid
    ) m ON m.bucket_id = b.id GROUP BY b.id, b.label`;
  if (input.groupBy === 'ratingPlan')
    return Prisma.sql`
    SELECT b.id, b.label, ${aggregateColumns(monthly)} FROM (
      SELECT rp.id::text AS id, rp.name AS label FROM rating_plans rp WHERE rp.account_id = ${account}::uuid
      UNION ALL SELECT 'null', 'Chưa gán'
    ) b LEFT JOIN (
      SELECT coalesce(rp.id::text, 'null') AS bucket_id, m.* FROM matched m LEFT JOIN rating_plans rp ON rp.rating_plan_id = m.rating_plan_id AND rp.account_id = ${account}::uuid
    ) m ON m.bucket_id = b.id GROUP BY b.id, b.label`;
  const dimension = {
    status: Prisma.sql`m.status`,
    vinaphoneStatus: Prisma.sql`m.vinaphone_status`,
    simType: Prisma.sql`m.sim_type`,
    sogIsOwner: Prisma.sql`m.sog_is_owner`,
  }[input.groupBy];
  const label =
    input.groupBy === 'sogIsOwner'
      ? Prisma.sql`CASE WHEN m.sog_is_owner THEN 'SIM chủ' WHEN m.sog_is_owner = false THEN 'Thành viên' ELSE 'Chưa xác định' END`
      : input.groupBy === 'simType'
        ? Prisma.sql`CASE WHEN m.sim_type = 0 THEN 'M2M' WHEN m.sim_type = 1 THEN 'eSIM' ELSE 'Chưa xác định' END`
        : Prisma.sql`coalesce(${dimension}::text, 'Chưa xác định')`;
  return Prisma.sql`SELECT coalesce(${dimension}::text, 'null') AS id, ${label} AS label, ${aggregateColumns(monthly)} FROM matched m GROUP BY ${dimension}`;
}
function order(input: AiQueryInput): Sql {
  const field =
    input.sort?.field ??
    (input.kind === 'statistics'
      ? 'count'
      : input.resource === 'sims'
        ? 'phone'
        : 'label');
  // Validation also rejects incompatible sort combinations; this map is the SQL boundary.
  const fields: Record<string, Sql> = {
    phone: Prisma.sql`r.phone`,
    imsi: Prisma.sql`r.imsi`,
    internalImsi: Prisma.sql`r."internalImsi"`,
    status: Prisma.sql`r.status`,
    vinaphoneStatus: Prisma.sql`r."vinaphoneStatus"`,
    simType: Prisma.sql`r."simType"`,
    usedMB: Prisma.sql`r."usedMB"`,
    monthlyUsedMB: Prisma.sql`r."monthlyUsedMB"`,
    firstUsedAt: Prisma.sql`r."firstUsedAt"`,
    activatedAt: Prisma.sql`r."activatedAt"`,
    label: Prisma.sql`r.label`,
    simCount: Prisma.sql`r."simCount"`,
    count: Prisma.sql`r.count`,
    sum: Prisma.sql`r.sum`,
    avg: Prisma.sql`r.avg`,
    min: Prisma.sql`r.min`,
    max: Prisma.sql`r.max`,
    ownerSum: Prisma.sql`r."ownerSum"`,
  };
  if (!fields[field]) throw new Error('Unsupported order field');
  const direction =
    input.sort?.direction === 'desc'
      ? Prisma.sql`DESC`
      : input.sort?.direction === 'asc'
        ? Prisma.sql`ASC`
        : input.kind === 'statistics'
          ? Prisma.sql`DESC`
          : Prisma.sql`ASC`;
  return Prisma.sql`${fields[field]} ${direction} NULLS LAST, r.id ASC`;
}
function finish(
  input: AiQueryInput,
  rows: Sql,
  summary: Sql,
  page: number,
  pageSize: number,
): Sql {
  const cap = input.top ?? 2147483647;
  return Prisma.sql`, result_rows AS (${rows}), limited AS (SELECT r.* FROM result_rows r ORDER BY ${order(input)} LIMIT ${cap}), page_rows AS (SELECT r.* FROM limited r ORDER BY ${order(input)} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize})
    SELECT (SELECT count(*)::int FROM limited) AS total,
      coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY ${order(input)}) FROM page_rows r), '[]'::jsonb) AS rows,
      (${summary}) AS summary`;
}
export function buildAiSimQuery(
  input: AiQueryInput,
  context: AiLookupContext,
  account: string,
  page: number,
  pageSize: number,
): Sql {
  const predicates: Sql[] = [Prisma.sql`s.account_id = ${account}::uuid`];
  if (input.filters)
    predicates.push(
      filterConditions(input.filters, 'filters', context, account),
    );
  if (input.anyOf)
    predicates.push(
      or(
        input.anyOf.map((f, i) =>
          filterConditions(f, `anyOf.${i}`, context, account),
        ),
      ),
    );
  if (input.query)
    predicates.push(
      or([
        Prisma.sql`s.phone_number ILIKE ${like(input.query)}`,
        Prisma.sql`s.imsi ILIKE ${like(input.query)}`,
        Prisma.sql`s.internal_imsi ILIKE ${like(input.query)}`,
      ]),
    );
  const monthly = input.metric === 'monthlyUsage' || Boolean(input.month);
  const onlyOwners = (filters: AiQueryInput['filters']) =>
    filters?.sogRoles?.length === 1 && filters.sogRoles[0] === 'owner';
  const ownerOnly =
    onlyOwners(input.filters) || Boolean(input.anyOf?.every(onlyOwners));
  const effectiveMonthly = ownerOnly
    ? Prisma.sql`CASE WHEN m.monthly_value >= 0 THEN m.monthly_value END`
    : Prisma.sql`CASE WHEN m.sog_is_owner IS NOT TRUE AND m.monthly_value >= 0 THEN m.monthly_value END`;
  const rows =
    input.kind === 'statistics'
      ? grouping(input, account)
      : Prisma.sql`SELECT m.id::text AS id, m.phone_number AS phone, m.imsi, m.internal_imsi AS "internalImsi", m.status, m.vinaphone_status AS "vinaphoneStatus", m.sim_type AS "simType", m.used_mb AS "usedMB", CASE WHEN m.sog_is_owner THEN 'SIM chủ' WHEN m.sog_is_owner = false THEN 'Thành viên' ELSE 'Chưa xác định' END AS "sogRole", m.sim_code_id AS "simCode", m.rating_plan_name AS "ratingPlan", to_char(m.first_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "firstUsedAt", to_char(m.vinaphone_activated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "activatedAt"${monthly ? Prisma.sql`, ${effectiveMonthly} AS "monthlyUsedMB", CASE WHEN m.sog_is_owner IS TRUE AND m.monthly_value >= 0 THEN m.monthly_value END AS "ownerMonthlyUsedMB"` : Prisma.empty} FROM matched m ${input.sort?.field === 'monthlyUsedMB' && !ownerOnly ? Prisma.sql`WHERE m.sog_is_owner IS NOT TRUE` : Prisma.empty}`;
  return Prisma.sql`WITH matched AS (
    SELECT s.*, u.data_used_mb AS monthly_value FROM sims s LEFT JOIN monthly_data_usage u ON u.account_id = ${account}::uuid AND u.msisdn = s.phone_number AND u.month = ${input.month ?? ''} WHERE ${and(predicates)}
  ), aggregate_all AS (SELECT ${aggregateColumns(monthly)} FROM matched m)
  ${finish(input, rows, Prisma.sql`SELECT ${summaryJson(monthly)} FROM aggregate_all a`, page, pageSize)}`;
}
export function buildAiResourceQuery(
  input: AiQueryInput,
  context: AiLookupContext,
  account: string,
  page: number,
  pageSize: number,
): Sql {
  const groups = input.resource === 'groups';
  const table = groups ? Prisma.sql`groups r` : Prisma.sql`sim_codes r`;
  const label = groups ? Prisma.sql`r.name` : Prisma.sql`r.code`;
  const count = groups
    ? Prisma.sql`(SELECT count(*)::int FROM sim_groups sg JOIN sims s ON s.id = sg.sim_id AND s.account_id = ${account}::uuid WHERE sg.group_id = r.id AND sg.account_id = ${account}::uuid)`
    : Prisma.sql`(SELECT count(*)::int FROM sims s WHERE s.sim_code_id = r.code AND s.account_id = ${account}::uuid)`;
  const binding = context.bindings.find((b) => b.slot === 'query');
  const condition = binding
    ? Prisma.sql`r.id = ${binding.id}::uuid`
    : input.query
      ? Prisma.sql`${normalizedAiResourceLabel(label)} ILIKE ${like(normalName(input.query))}`
      : Prisma.sql`TRUE`;
  const rows =
    input.kind === 'statistics'
      ? Prisma.sql`SELECT 'all'::text AS id, 'Tổng tài nguyên'::text AS label, count(*)::int AS count FROM matched`
      : Prisma.sql`SELECT * FROM matched`;
  const summary = Prisma.sql`SELECT jsonb_build_array(jsonb_build_object('key', 'matched', 'label', 'Tài nguyên khớp phạm vi', 'value', count(*)::int)) FROM matched`;
  return Prisma.sql`WITH matched AS (SELECT r.id::text AS id, ${label} AS label, ${count} AS "simCount" FROM ${table} WHERE r.account_id = ${account}::uuid AND ${condition}) ${finish(input, rows, summary, page, pageSize)}`;
}
