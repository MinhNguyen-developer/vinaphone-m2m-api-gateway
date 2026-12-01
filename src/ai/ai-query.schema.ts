import { z } from 'zod';

const text = z.string().trim().min(1).max(200);
const originalText = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim().length > 0, 'Empty text');
const set = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(20);
const numberRange = z
  .strictObject({
    min: z.number().finite().nonnegative().optional(),
    max: z.number().finite().nonnegative().optional(),
  })
  .refine((v) => v.min !== undefined || v.max !== undefined, 'Empty range')
  .refine(
    (v) => v.min === undefined || v.max === undefined || v.min <= v.max,
    'Reversed range',
  );
const calendarDay = z
  .string()
  .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
  .refine((s) => {
    if (s.startsWith('0000')) return false;
    const date = new Date(`${s}T00:00:00Z`);
    return (
      Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === s
    );
  }, 'Invalid calendar date');
const dateRange = z
  .strictObject({ from: calendarDay.optional(), to: calendarDay.optional() })
  .refine((v) => v.from !== undefined || v.to !== undefined, 'Empty date range')
  .refine((v) => !v.from || !v.to || v.from <= v.to, 'Reversed date range');
const identifier = z.strictObject({
  value: z.string().trim().min(1).max(50),
  match: z.enum(['exact', 'contains']),
});
export const aiQueryFiltersSchema = z
  .strictObject({
    phone: identifier.optional(),
    imsi: identifier.optional(),
    internalImsi: identifier.optional(),
    statuses: set(z.number().int().min(1).max(8)).optional(),
    vinaphoneStatuses: set(z.number().int().min(0).max(100)).optional(),
    simTypes: set(z.union([z.literal(0), z.literal(1)])).optional(),
    sogRoles: set(z.enum(['owner', 'member', 'unknown'])).optional(),
    systemStatuses: set(text).optional(),
    productCodes: set(text).optional(),
    contractCodes: set(text).optional(),
    groups: set(text).optional(),
    groupMatch: z.enum(['any', 'all']).optional(),
    simCodes: set(text).optional(),
    ratingPlanIds: set(z.number().int().positive()).optional(),
    ratingPlanNames: set(text).optional(),
    usedMB: numberRange.optional(),
    monthlyUsedMB: numberRange.optional(),
    firstUsedAt: dateRange.optional(),
    activatedAt: dateRange.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Empty filters')
  .refine(
    (v) => v.groupMatch === undefined || v.groups !== undefined,
    'groupMatch requires groups',
  );
export const aiQuerySchema = z
  .strictObject({
    kind: z.enum(['search', 'statistics']),
    resource: z.enum(['sims', 'groups', 'sim_codes']),
    query: z
      .string()
      .trim()
      .max(200)
      .transform((value) => value || undefined)
      .optional(),
    filters: aiQueryFiltersSchema.optional(),
    anyOf: z.array(aiQueryFiltersSchema).min(1).max(5).optional(),
    month: z
      .string()
      .regex(/^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    metric: z.enum(['count', 'monthlyUsage']).optional(),
    groupBy: z
      .enum([
        'status',
        'vinaphoneStatus',
        'simType',
        'sogIsOwner',
        'group',
        'simCode',
        'ratingPlan',
      ])
      .optional(),
    sort: z
      .strictObject({ field: text, direction: z.enum(['asc', 'desc']) })
      .optional(),
    top: z.number().int().min(1).max(1000).optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: 'custom', message });
    const branches = [...(v.filters ? [v.filters] : []), ...(v.anyOf ?? [])];
    if (
      branches.reduce(
        (n, f) => n + Object.keys(f).filter((k) => k !== 'groupMatch').length,
        0,
      ) > 20
    )
      issue('At most 20 conditions');
    if (
      v.kind === 'search' &&
      (v.metric !== undefined || v.groupBy !== undefined)
    )
      issue('Search cannot aggregate');
    if (v.kind === 'statistics' && !v.metric)
      issue('Statistics requires a metric');
    if (
      v.resource !== 'sims' &&
      (v.filters ||
        v.anyOf ||
        v.groupBy ||
        v.metric === 'monthlyUsage' ||
        v.month)
    )
      issue('SIM conditions require sims');
    if (
      (v.metric === 'monthlyUsage' ||
        branches.some((f) => f.monthlyUsedMB) ||
        v.sort?.field === 'monthlyUsedMB') &&
      !v.month
    )
      issue('An explicit month is required');
    const fields =
      v.kind === 'statistics'
        ? v.groupBy
          ? [
              'label',
              'count',
              ...(v.metric === 'monthlyUsage'
                ? ['sum', 'avg', 'min', 'max', 'ownerSum']
                : []),
            ]
          : ['count']
        : v.resource === 'sims'
          ? [
              'phone',
              'imsi',
              'internalImsi',
              'status',
              'vinaphoneStatus',
              'simType',
              'usedMB',
              'monthlyUsedMB',
              'firstUsedAt',
              'activatedAt',
            ]
          : ['label', 'simCount'];
    if (v.sort && !fields.includes(v.sort.field))
      issue('Unsupported sort for this query');
    if (v.top !== undefined && v.kind === 'statistics' && !v.groupBy)
      issue('Top requires search rows or grouped statistics');
  });
export const aiTargetBindingSchema = z.strictObject({
  slot: text,
  resource: z.enum(['groups', 'sim_codes']),
  requested: originalText,
  id: z.string().uuid(),
  label: originalText,
});
export const aiLookupContextSchema = z
  .strictObject({
    userText: z.string().max(20000),
    bindings: z.array(aiTargetBindingSchema).max(400),
  })
  .refine(
    (v) => new Set(v.bindings.map((b) => b.slot)).size === v.bindings.length,
    'Duplicate target slots',
  );
const summaryItem = z.strictObject({
  key: text,
  label: z.string().max(500),
  value: z.number().finite().nullable(),
  unit: text.optional(),
});
export const aiQuerySummarySchema = z.strictObject({
  id: z.string().uuid(),
  title: z.string().max(500),
  description: z.string().max(12000),
  readAt: z.string().datetime(),
  total: z.number().int().nonnegative(),
  notices: z.array(z.string().max(2000)).max(20),
  summary: z.array(summaryItem).max(40),
});
export const aiStoredQuerySchema = z
  .strictObject({
    version: z.literal(1),
    id: z.string().uuid(),
    input: aiQuerySchema,
    context: aiLookupContextSchema,
    initial: aiQuerySummarySchema,
  })
  .refine((v) => v.id === v.initial.id, 'Result ID mismatch');
export const aiResolutionViewSchema = z
  .strictObject({
    id: z.string().uuid(),
    resource: z.enum(['groups', 'sim_codes']),
    requested: originalText,
    slot: text,
    candidates: z
      .array(
        z.strictObject({
          id: z.string().uuid(),
          label: originalText,
          simCount: z.number().int().nonnegative(),
        }),
      )
      .max(5),
    notices: z.array(z.string().max(2000)).max(20),
    status: z.enum(['pending', 'selected']),
    selectedId: z.string().uuid().optional(),
  })
  .refine(
    (v) => new Set(v.candidates.map((c) => c.id)).size === v.candidates.length,
    'Duplicate candidates',
  );
