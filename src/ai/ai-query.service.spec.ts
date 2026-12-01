import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { AiQueryService } from './ai-query.service';
import { AiResourceResolverService } from './ai-resource-resolver.service';
import type { AiQueryInput } from './ai-query.types';

describe('AI query descriptor and transaction boundary', () => {
  const accountId = randomUUID();
  const tenant = <T>(fn: () => T) => runWithTenant(accountId, fn);
  const context = { userText: 'Tìm SIM', bindings: [] };
  const input: AiQueryInput = { kind: 'search', resource: 'sims' };
  function setup() {
    const raw = jest.fn<Promise<unknown[]>, [Prisma.Sql]>().mockResolvedValue([
      {
        rows: [{ id: 'sim', phone: '0912345678' }],
        total: 26,
        summary: [{ key: 'matched', label: 'SIM khớp', value: 26 }],
      },
    ]);
    const executeRaw = jest
      .fn<Promise<number>, [TemplateStringsArray]>()
      .mockResolvedValue(0);
    const tx = { $queryRaw: raw, $executeRaw: executeRaw };
    const transaction = jest.fn(
      async (work: (db: typeof tx) => unknown, options: unknown) => {
        void options;
        return await work(tx);
      },
    );
    const prisma = { $transaction: transaction } as unknown as PrismaService;
    const resolver = new AiResourceResolverService(prisma);
    return {
      service: new AiQueryService(prisma, resolver),
      raw,
      executeRaw,
      transaction,
      resolver,
    };
  }
  it.each(['groups', 'sim_codes'] as const)(
    'blocks a punctuation-truncated %s query before SQL',
    async (resource) => {
      const { service, transaction } = setup();
      await expect(
        tenant(() =>
          service.execute(
            { kind: 'search', resource, query: 'VN37' },
            { userText: 'Tìm VN37-8', bindings: [] },
          ),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(transaction).not.toHaveBeenCalled();
    },
  );
  it('stores only the descriptor/summary and rereads under the same UUID', async () => {
    const { service, transaction, executeRaw } = setup();
    const { stored, result } = await tenant(() =>
      service.execute(input, context),
    );
    expect(result).toMatchObject({
      version: 1,
      total: 26,
      page: 1,
      pageSize: 20,
      rows: [{ id: 'sim', phone: '0912345678' }],
    });
    expect(stored.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored).not.toHaveProperty('rows');
    expect(stored.initial).not.toHaveProperty('rows');
    expect(await tenant(() => service.read(stored, 2, 20))).toMatchObject({
      id: stored.id,
      page: 2,
      total: 26,
    });
    expect(transaction.mock.calls[0][1]).toEqual({
      isolationLevel: 'RepeatableRead',
      timeout: 10000,
      maxWait: 2000,
    });
    expect(executeRaw.mock.calls[0][0][0]).toBe(
      "SET LOCAL statement_timeout = '10s'",
    );
  });
  it.each([
    [0, 20],
    [1, 21],
    [100001, 20],
    [1.5, 50],
    [1, 101],
    [1, 0],
  ])(
    'rejects page %s size %s before opening a transaction',
    async (page, size) => {
      const { service, transaction } = setup();
      await expect(
        tenant(() => service.execute(input, context, page, size)),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(transaction).not.toHaveBeenCalled();
    },
  );
  it('does not accept a forged saved schema version or result ID', async () => {
    const { service } = setup();
    const { stored } = await tenant(() => service.execute(input, context));
    await expect(
      tenant(() => service.read({ ...stored, version: 2 } as never)),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      tenant(() => service.read({ ...stored, id: randomUUID() })),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('binds user strings as values and derives tenant scope independently', async () => {
    const { service, raw } = setup();
    const attack = "x%' OR true; --";
    await tenant(() =>
      service.execute(
        { ...input, filters: { productCodes: [attack] } },
        context,
      ),
    );
    const sql = raw.mock.calls[0][0];
    expect(sql.sql).not.toContain(attack);
    expect(sql.values).toContain(attack);
    expect(sql.values).toContain(accountId);
  });
  it.each(['groups', 'sim_codes'] as const)(
    'rejects an existing substituted %s keyword before SQL',
    async (resource) => {
      const { service, raw } = setup();
      raw.mockResolvedValue([
        {
          rows: [{ id: randomUUID(), label: 'VN38', simCount: 3 }],
          total: 1,
          summary: [{ key: 'matched', label: 'Tài nguyên khớp', value: 1 }],
        },
      ]);
      await expect(
        tenant(() =>
          service.execute(
            { kind: 'search', resource, query: 'VN38' },
            { userText: 'Tìm VN37', bindings: [] },
          ),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(raw).not.toHaveBeenCalled();
    },
  );
  it('preserves literal resource substring paging without binding a particular resource', async () => {
    const { service, raw } = setup();
    raw.mockResolvedValue([
      {
        rows: [{ id: randomUUID(), label: 'VN38', simCount: 3 }],
        total: 26,
        summary: [{ key: 'matched', label: 'Tài nguyên khớp', value: 26 }],
      },
    ]);
    const { stored, result } = await tenant(() =>
      service.execute(
        { kind: 'search', resource: 'groups', query: 'VN3' },
        { userText: 'Tìm nhóm VN3', bindings: [] },
        2,
      ),
    );
    expect(result).toMatchObject({
      total: 26,
      page: 2,
      pageSize: 20,
      rows: [{ label: 'VN38' }],
    });
    expect(stored.context.bindings).toEqual([]);
    expect(stored.input.query).toBe('VN3');
  });
  it('rereads a verified VN37 to VN38 query choice and rejects its renamed binding', async () => {
    const { service, raw } = setup();
    const binding = {
      slot: 'query',
      resource: 'groups' as const,
      requested: 'VN37',
      id: randomUUID(),
      label: 'VN38',
    };
    const current = [{ id: binding.id, label: 'VN38', simCount: 3 }];
    const page = [
      {
        rows: [{ id: binding.id, label: 'VN38', simCount: 3 }],
        total: 1,
        summary: [{ key: 'matched', label: 'Tài nguyên khớp', value: 1 }],
      },
    ];
    raw.mockResolvedValueOnce(current).mockResolvedValueOnce(page);
    const { stored, result } = await tenant(() =>
      service.execute(
        { kind: 'search', resource: 'groups', query: 'VN37' },
        { userText: 'Chọn nhóm này', bindings: [binding] },
      ),
    );
    expect(result.rows).toEqual(page[0].rows);
    expect(stored.context.bindings).toEqual([binding]);
    raw.mockResolvedValueOnce(current).mockResolvedValueOnce(page);
    expect((await tenant(() => service.read(stored))).rows).toEqual(
      page[0].rows,
    );
    raw.mockResolvedValueOnce([{ ...current[0], label: 'Đã đổi tên' }]);
    await expect(tenant(() => service.read(stored))).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
  it.each([
    ['groups', 'Số nhóm nội bộ'],
    ['sim_codes', 'Số mã SIM'],
    ['sims', 'Số SIM'],
  ] as const)(
    'labels the %s statistic count in its actual unit',
    async (resource, label) => {
      const { service, raw } = setup();
      raw.mockResolvedValue([
        {
          rows: [{ id: 'all', label: 'Tổng', count: 3 }],
          total: 1,
          summary: [{ key: 'matched', label: 'Khớp', value: 3 }],
        },
      ]);
      const { result } = await tenant(() =>
        service.execute(
          { kind: 'statistics', resource, metric: 'count' },
          context,
        ),
      );
      expect(result.rows[0].count).toBe(3);
      expect(result.columns.find((column) => column.key === 'count')).toEqual({
        key: 'count',
        label,
      });
    },
  );
  it('returns a conflict before rerunning a renamed frozen binding', async () => {
    const { service, resolver } = setup();
    jest
      .spyOn(resolver, 'resolve')
      .mockRejectedValue(new ConflictException('stale'));
    await expect(
      tenant(() =>
        service.execute(
          { ...input, filters: { groups: ['VN37'] } },
          {
            userText: 'VN37',
            bindings: [
              {
                slot: 'filters.groups.0',
                resource: 'groups',
                requested: 'VN37',
                id: randomUUID(),
                label: 'VN38',
              },
            ],
          },
        ),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
