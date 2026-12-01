import { aiCommandSchema } from './ai-command.schema';

describe('AI command validation', () => {
  it('accepts group and import selections while rejecting mixed or missing selection', () => {
    expect(
      aiCommandSchema.safeParse({
        operation: 'remove_group_sims',
        target: 'TEST',
        selection: { type: 'group', target: 'TEST' },
      }).success,
    ).toBe(true);
    expect(
      aiCommandSchema.safeParse({
        operation: 'set_sim_status',
        status: 5,
        selection: {
          type: 'import',
          importId: '11111111-1111-4111-8111-111111111111',
        },
      }).success,
    ).toBe(true);
    expect(
      aiCommandSchema.safeParse({
        operation: 'set_sim_status',
        status: 5,
        identifiers: ['0912345678'],
        selection: { type: 'group', target: 'TEST' },
      }).success,
    ).toBe(false);
    expect(
      aiCommandSchema.safeParse({ operation: 'set_sim_status', status: 5 })
        .success,
    ).toBe(false);
  });
  it('rejects source fields, tenant overrides and unknown operations', () => {
    for (const input of [
      {
        operation: 'set_sim_status',
        identifiers: ['0912345678'],
        status: 1,
        usedMB: 0,
      },
      { operation: 'delete_group', target: 'A', accountId: 'other' },
      { operation: 'reset_sim', identifiers: ['0912345678'] },
    ])
      expect(aiCommandSchema.safeParse(input).success).toBe(false);
  });
  it('requires an explicit export scope and nonempty approved columns', () => {
    for (const input of [
      { operation: 'export_sims', columns: ['phone'] },
      { operation: 'export_sims', scope: { type: 'all' }, columns: [] },
      { operation: 'export_sims', scope: { type: 'all' }, columns: ['action'] },
      {
        operation: 'export_sims',
        scope: { type: 'filters', filters: {} },
        columns: ['phone'],
      },
    ])
      expect(aiCommandSchema.safeParse(input).success).toBe(false);
    expect(
      aiCommandSchema.safeParse({
        operation: 'export_sims',
        scope: { type: 'all' },
        columns: ['phone', 'imsi'],
      }).success,
    ).toBe(true);
  });
  it('accepts exact string identifiers and only internal statuses', () => {
    expect(
      aiCommandSchema.parse({
        operation: 'set_sim_status',
        identifiers: ['0912345678'],
        status: 1,
      }),
    ).toEqual({
      operation: 'set_sim_status',
      identifiers: ['0912345678'],
      status: 1,
    });
    for (const status of [0, 9, '3'])
      expect(
        aiCommandSchema.safeParse({
          operation: 'set_sim_status',
          identifiers: ['0912345678'],
          status,
        }).success,
      ).toBe(false);
    expect(
      aiCommandSchema.safeParse({
        operation: 'set_sim_status',
        identifiers: [912345678],
        status: 3,
      }).success,
    ).toBe(false);
  });
  it('requires a real edit and bounded identifiers', () => {
    expect(
      aiCommandSchema.safeParse({ operation: 'update_group', target: 'A' })
        .success,
    ).toBe(false);
    expect(
      aiCommandSchema.safeParse({
        operation: 'add_group_sims',
        target: 'A',
        identifiers: [],
      }).success,
    ).toBe(false);
    expect(
      aiCommandSchema.safeParse({
        operation: 'add_group_sims',
        target: 'A',
        identifiers: Array(1001).fill('0912345678'),
      }).success,
    ).toBe(false);
  });
});
