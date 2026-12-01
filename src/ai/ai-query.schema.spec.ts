import { aiQuerySchema } from './ai-query.schema';

describe('AI bounded query validation', () => {
  const base = { kind: 'search', resource: 'sims' };
  it('keeps numeric zero and the unknown SOG role', () => {
    const filters = {
      simTypes: [0],
      vinaphoneStatuses: [0],
      sogRoles: ['member', 'unknown'],
      usedMB: { min: 0, max: 0 },
    };
    expect(aiQuerySchema.parse({ ...base, filters }).filters).toEqual(filters);
  });
  it.each([
    { filters: {} },
    { filters: { sogRoles: [false] } },
    { filters: { simTypes: [null] } },
    { filters: { accountId: 'other' } },
    { accountId: 'other' },
    { filters: { usedMB: { min: -1 } } },
    { filters: { usedMB: { min: 3, max: 2 } } },
    { filters: { firstUsedAt: { from: '2026-02-29' } } },
    { filters: { activatedAt: { from: '2026-12-02', to: '2026-12-01' } } },
    { month: '2026-13' },
    { month: '0000-01' },
    { filters: { monthlyUsedMB: { min: 0 } } },
    { sort: { field: 'monthlyUsedMB', direction: 'desc' } },
    { anyOf: [] },
    { anyOf: Array.from({ length: 6 }, () => ({ statuses: [1] })) },
    { filters: { statuses: Array(21).fill(1) } },
    { filters: { groupMatch: 'all' } },
    { top: 1001 },
    { sort: { field: 'DROP TABLE', direction: 'asc' } },
    { resource: 'groups', filters: { statuses: [1] } },
    {
      kind: 'statistics',
      metric: 'monthlyUsage',
      resource: 'groups',
      month: '2026-11',
    },
    { kind: 'search', groupBy: 'status' },
    { kind: 'search', metric: 'count' },
  ])('rejects malformed or incompatible input %j', (input) => {
    expect(aiQuerySchema.safeParse({ ...base, ...input }).success).toBe(false);
  });
  it('bounds the sum of AND conditions across OR branches', () => {
    const branch = {
      statuses: [1],
      simTypes: [0],
      productCodes: ['a'],
      systemStatuses: ['x'],
      ratingPlanIds: [1],
    };
    expect(
      aiQuerySchema.safeParse({
        ...base,
        filters: branch,
        anyOf: Array(4).fill(branch),
      }).success,
    ).toBe(false);
  });
  it('normalizes an empty keyword into an unfiltered list', () => {
    expect(
      aiQuerySchema.parse({ ...base, query: '   ' }).query,
    ).toBeUndefined();
  });
  it('accepts leap days and explicit monthly statistics', () => {
    expect(
      aiQuerySchema.safeParse({
        kind: 'statistics',
        resource: 'sims',
        metric: 'monthlyUsage',
        month: '2024-02',
        filters: { firstUsedAt: { from: '2024-02-29' } },
        groupBy: 'group',
        top: 20,
      }).success,
    ).toBe(true);
  });
});
