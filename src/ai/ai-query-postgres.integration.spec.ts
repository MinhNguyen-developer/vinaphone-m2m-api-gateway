import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { AiDomainService } from './ai-domain.service';
import { GroupsService } from '../groups/groups.service';
import { SimCodesService } from '../sim-codes/sim-codes.service';
import { SimsService } from '../sims/sims.service';
import { AiQueryService } from './ai-query.service';
import {
  AiResourceResolverService,
  AiResolutionRequired,
} from './ai-resource-resolver.service';
import type { AiQueryInput, AiQueryPage } from './ai-query.types';

// Synthetic fixtures only. Enable exclusively against a disposable database.
const integration = process.env.AI_TEST_DATABASE_URL ? describe : describe.skip;
integration('AI query engine PostgreSQL', () => {
  let db: PrismaService,
    service: AiQueryService,
    resolver: AiResourceResolverService;
  const accountA = randomUUID(),
    accountB = randomUUID();
  const groupA = randomUUID(),
    groupB = randomUUID(),
    groupEmpty = randomUUID();
  const codeId = randomUUID();
  const ids = Array.from({ length: 26 }, () => randomUUID());
  const tenant = <T>(fn: () => T) =>
    runWithTenant(accountA, async () => await fn());
  const phone = (i: number) => `09000000${String(i).padStart(2, '0')}`;
  const summary = (result: AiQueryPage) =>
    Object.fromEntries(result.summary.map((s) => [s.key, s.value]));
  const query = (input: AiQueryInput, page = 1) =>
    tenant(
      async () =>
        (
          await service.execute(
            input,
            { userText: 'VN3 VN37 VN38 EMPTY CODE X', bindings: [] },
            page,
          )
        ).result,
    );
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.AI_TEST_DATABASE_URL;
    db = new PrismaService();
    await db.$connect();
    for (const id of [accountA, accountB])
      await db.account.create({
        data: { id, email: `${id}@query.test.invalid` },
      });
    resolver = new AiResourceResolverService(db);
    service = new AiQueryService(db, resolver);
    await tenant(async () => {
      await db.group.createMany({
        data: [
          { id: groupA, name: 'VN37' },
          { id: groupB, name: 'VN38' },
          { id: groupEmpty, name: 'EMPTY' },
        ],
      });
      await db.simCode.create({ data: { id: codeId, code: 'CODE X' } });
      await db.ratingPlan.createMany({
        data: [
          { ratingPlanId: 1, code: 'PLAN1', name: 'DATA' },
          { ratingPlanId: 2, code: 'PLAN2', name: 'DATA' },
        ],
      });
      await db.sim.createMany({
        data: ids.map((id, i) => ({
          id,
          phoneNumber: phone(i),
          productCode: i < 20 ? 'M2M' : 'ESIM',
          status: (i % 2) + 1,
          simType: i % 2,
          usedMB: i,
          sogIsOwner: i >= 5 && i <= 9 ? true : i === 4 ? false : null,
          simCodeLabel: i < 4 ? 'CODE X' : null,
          ratingPlanId: i < 3 ? 1 : null,
          ratingPlanName: i < 3 ? 'DATA' : null,
          createdAt: new Date('2026-11-01'),
          firstUsedAt:
            i === 0
              ? new Date('2026-11-29T17:00:00Z')
              : i === 1
                ? new Date('2026-11-30T16:59:59.999Z')
                : i === 2
                  ? new Date('2026-11-30T17:00:00Z')
                  : null,
        })),
      });
      await db.simGroup.createMany({
        data: [
          ...ids.slice(0, 15).map((simId) => ({ simId, groupId: groupA })),
          ...ids.slice(10, 25).map((simId) => ({ simId, groupId: groupB })),
        ],
      });
      const usage: [number, number | null][] = [
        [0, 0],
        [1, null],
        [3, -5],
        [4, 10],
        [5, 100],
        [6, 0],
        [7, null],
        [8, -8],
        [10, 20],
      ];
      await db.monthlyDataUsage.createMany({
        data: usage.map(([i, dataUsedMB]) => ({
          msisdn: phone(i),
          month: '2026-11',
          dataUsedMB,
        })),
      });
      await db.monthlyDataUsage.create({
        data: { msisdn: phone(2), month: '2026-10', dataUsedMB: 999 },
      });
    });
    await runWithTenant(accountB, async () => {
      await db.group.create({ data: { name: 'VN37' } });
      await db.simCode.create({ data: { code: 'CODE X' } });
      await db.ratingPlan.create({
        data: { ratingPlanId: 1, code: 'PLAN1', name: 'DATA' },
      });
      await db.sim.createMany({
        data: ids.map((_, i) => ({
          phoneNumber: phone(i),
          productCode: 'M2M',
          createdAt: new Date('2026-11-01'),
          usedMB: 999,
          simCodeLabel: 'CODE X',
          ratingPlanId: 1,
        })),
      });
      await db.monthlyDataUsage.create({
        data: { msisdn: phone(0), month: '2026-11', dataUsedMB: 99999 },
      });
    });
  }, 30000);
  afterAll(async () => {
    if (db) {
      await db.account.deleteMany({
        where: { id: { in: [accountA, accountB] } },
      });
      await db.$disconnect();
    }
  });
  it('sorts/counts all 26 tenant matches before paging and preserves identifiers', async () => {
    const input: AiQueryInput = {
      kind: 'search',
      resource: 'sims',
      sort: { field: 'usedMB', direction: 'desc' },
    };
    const first = await query(input),
      second = await query(input, 2);
    expect(first.total).toBe(26);
    expect(first.rows).toHaveLength(20);
    expect(first.rows[0]).toMatchObject({
      id: ids[25],
      phone: phone(25),
      usedMB: 25,
    });
    expect(second.rows.map((r) => r.usedMB)).toEqual([5, 4, 3, 2, 1, 0]);
    expect((await query(input, 100)).rows).toEqual([]);
  });
  it('evaluates AND, OR branches, and OR values without multiplying SIMs', async () => {
    const result = await query({
      kind: 'search',
      resource: 'sims',
      filters: { productCodes: ['M2M'], statuses: [1, 2] },
      anyOf: [{ usedMB: { max: 2 } }, { usedMB: { min: 18 } }],
      sort: { field: 'usedMB', direction: 'asc' },
    });
    expect(result.rows.map((r) => r.usedMB)).toEqual([0, 1, 2, 18, 19]);
    expect(result.total).toBe(5);
  });
  it('uses membership any/all and full distinct counts across overlapping groups', async () => {
    const any = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'count',
      filters: { groups: ['VN37', 'VN38'] },
    });
    const all = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'count',
      filters: { groups: ['VN37', 'VN38'], groupMatch: 'all' },
    });
    expect(summary(any).matched).toBe(25);
    expect(summary(all).matched).toBe(5);
    const grouped = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'count',
      groupBy: 'group',
      sort: { field: 'label', direction: 'asc' },
    });
    expect(summary(grouped).matched).toBe(26);
    expect(
      Object.fromEntries(grouped.rows.map((r) => [r.label, r.count])),
    ).toMatchObject({ VN37: 15, VN38: 15, EMPTY: 0, 'Chưa gán': 1 });
    expect(grouped.total).toBe(4);
  });
  it('retains null buckets, zero buckets, and top limits with global order', async () => {
    const grouped = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'count',
      groupBy: 'simCode',
    });
    expect(
      Object.fromEntries(grouped.rows.map((r) => [r.label, r.count])),
    ).toEqual({ 'CODE X': 4, 'Chưa gán': 22 });
    const result = await query({
      kind: 'search',
      resource: 'sims',
      sort: { field: 'usedMB', direction: 'desc' },
      top: 3,
    });
    expect(result.total).toBe(3);
    expect(result.rows.map((r) => r.usedMB)).toEqual([25, 24, 23]);
    expect(summary(result).matched).toBe(26);
  });
  it('interprets an inclusive calendar day using UTC+7', async () => {
    const result = await query({
      kind: 'search',
      resource: 'sims',
      filters: { firstUsedAt: { from: '2026-11-30', to: '2026-11-30' } },
      sort: { field: 'phone', direction: 'asc' },
    });
    expect(result.rows.map((r) => r.phone)).toEqual([phone(0), phone(1)]);
  });
  it('separates valid zero/null/missing/negative and owner monthly values', async () => {
    const result = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'monthlyUsage',
      month: '2026-11',
    });
    expect(summary(result)).toMatchObject({
      matched: 26,
      valid: 3,
      missing: 17,
      negative: 1,
      sum: 30,
      avg: 10,
      min: 0,
      max: 20,
      ownerCount: 5,
      ownerValid: 2,
      ownerMissing: 2,
      ownerNegative: 1,
      ownerSum: 100,
      ownerAvg: 50,
      ownerMin: 0,
      ownerMax: 100,
    });
    expect(result.notices.join(' ')).toContain('độ mới');
  });
  it('keeps monthly group totals distinct and does not invent zero for empty buckets', async () => {
    const result = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'monthlyUsage',
      month: '2026-11',
      groupBy: 'group',
    });
    expect(result.rows.find((r) => r.label === 'VN37')).toMatchObject({
      count: 15,
      sum: 30,
      ownerSum: 100,
    });
    expect(result.rows.find((r) => r.label === 'EMPTY')).toMatchObject({
      count: 0,
      sum: null,
      avg: null,
      min: null,
      max: null,
      ownerSum: null,
    });
    expect(result.rows.find((r) => r.label === 'VN38')).toMatchObject({
      count: 15,
      sum: 20,
    });
    expect(summary(result).sum).toBe(30);
  });
  it('returns null aggregates with no valid data and monthly filters never fallback', async () => {
    const empty = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'monthlyUsage',
      month: '2026-12',
    });
    expect(summary(empty)).toMatchObject({
      sum: null,
      avg: null,
      min: null,
      max: null,
      valid: 0,
      ownerSum: null,
    });
    const filtered = await query({
      kind: 'search',
      resource: 'sims',
      month: '2026-11',
      filters: {
        monthlyUsedMB: { min: 0, max: 0 },
        sogRoles: ['unknown', 'member'],
      },
    });
    expect(filtered.rows.map((r) => r.phone)).toEqual([phone(0)]);
    const top = await query({
      kind: 'search',
      resource: 'sims',
      month: '2026-11',
      sort: { field: 'monthlyUsedMB', direction: 'desc' },
      top: 1,
    });
    expect(top.rows[0]).toMatchObject({ phone: phone(10), monthlyUsedMB: 20 });
    const ownerTop = await query({
      kind: 'search',
      resource: 'sims',
      month: '2026-11',
      anyOf: [{ sogRoles: ['owner'] }],
      sort: { field: 'monthlyUsedMB', direction: 'desc' },
      top: 1,
    });
    expect(ownerTop.rows[0]).toMatchObject({
      phone: phone(5),
      monthlyUsedMB: 100,
      ownerMonthlyUsedMB: 100,
    });
  });
  it('rejects substituted existing resource keywords and counts resources in their actual units', async () => {
    await expect(
      tenant(() =>
        service.execute(
          { kind: 'search', resource: 'groups', query: 'VN38' },
          { userText: 'Tìm nhóm VN37', bindings: [] },
        ),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      tenant(() =>
        service.execute(
          { kind: 'search', resource: 'sim_codes', query: 'CODE X' },
          { userText: 'Tìm mã CODE Y', bindings: [] },
        ),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    const groups = await query({
      kind: 'statistics',
      resource: 'groups',
      metric: 'count',
    });
    const codes = await query({
      kind: 'statistics',
      resource: 'sim_codes',
      metric: 'count',
    });
    expect(groups.rows[0].count).toBe(3);
    expect(groups.columns.find((column) => column.key === 'count')?.label).toBe(
      'Số nhóm nội bộ',
    );
    expect(codes.rows[0].count).toBe(1);
    expect(codes.columns.find((column) => column.key === 'count')?.label).toBe(
      'Số mã SIM',
    );
  });
  it('performs tenant-scoped resource substring search and freezes a selected query UUID', async () => {
    const found = await query({
      kind: 'search',
      resource: 'groups',
      query: 'VN3',
    });
    expect(found.total).toBe(2);
    const missing = {
      kind: 'search' as const,
      resource: 'groups' as const,
      query: 'VN39',
    };
    let resolution: AiResolutionRequired | undefined;
    try {
      await tenant(() =>
        service.execute(missing, { userText: 'VN39', bindings: [] }),
      );
    } catch (error) {
      if (error instanceof AiResolutionRequired) resolution = error;
      else throw error;
    }
    expect(resolution).toBeInstanceOf(AiResolutionRequired);
    const binding = await tenant(() =>
      resolver.verifyChoice(resolution!.view, groupB),
    );
    const resumed = await tenant(() =>
      service.execute(missing, { userText: 'Chọn', bindings: [binding] }),
    );
    expect(resumed.result.rows.map((r) => r.id)).toEqual([groupB]);
    expect(resumed.stored.context.bindings).toEqual([binding]);
    expect(
      (await tenant(() => service.read(resumed.stored))).rows.map((r) => r.id),
    ).toEqual([groupB]);
    await tenant(() =>
      db.group.update({ where: { id: groupB }, data: { name: 'RENAMED' } }),
    );
    await expect(
      tenant(() => service.read(resumed.stored)),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('matches NFC, case and Unicode whitespace exactly without folding accents', async () => {
    const resource = await tenant(() =>
      db.group.create({ data: { name: 'Nhóm\u00a0 Bắc' } }),
    );
    const target = 'Nho\u0301m   Bắc';
    const binding = await tenant(() =>
      resolver.resolve('groups', target, 'target', {
        userText: `nhóm ${target}`,
        bindings: [],
      }),
    );
    expect(binding).toMatchObject({ id: resource.id, label: 'Nhóm\u00a0 Bắc' });
  });
  it('rejects ambiguous rating plan names and joins numeric plan IDs within the tenant', async () => {
    await expect(
      query({
        kind: 'search',
        resource: 'sims',
        filters: { ratingPlanNames: ['DATA'] },
      }),
    ).rejects.toThrow('không duy nhất');
    const result = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'count',
      groupBy: 'ratingPlan',
    });
    expect(
      result.rows.map((r) => r.count).sort((a, b) => Number(a) - Number(b)),
    ).toEqual([0, 3, 23]);
    const filtered = await query({
      kind: 'search',
      resource: 'sims',
      filters: { ratingPlanIds: [1] },
    });
    expect(filtered.total).toBe(3);
  });
  it('sorts tied buckets by stable ID before top and repeats exactly', async () => {
    const result = await query({
      kind: 'statistics',
      resource: 'sims',
      metric: 'count',
      groupBy: 'group',
      top: 1,
    });
    expect(result.total).toBe(1);
    expect(result.rows[0]).toMatchObject({
      id: [groupA, groupB].sort()[0],
      count: 15,
    });
  });
  it('bounds standalone resolver reads and choice checks without leaking session settings', async () => {
    const settings = () =>
      db.$queryRaw<
        { timeout: string }[]
      >`SELECT current_setting('statement_timeout') AS timeout`;
    const before = await settings();
    const probe = {
      $queryRaw: async (sql: Prisma.Sql) => {
        expect(await settings()).toEqual([{ timeout: '10s' }]);
        return await db.$queryRaw(sql);
      },
      $transaction: (
        work: (tx: Prisma.TransactionClient) => Promise<unknown>,
        options: {
          isolationLevel?: Prisma.TransactionIsolationLevel;
          timeout?: number;
          maxWait?: number;
        },
      ) =>
        db.$transaction(async (tx) => {
          const result = await work(tx);
          expect(
            await tx.$queryRaw`SELECT current_setting('transaction_isolation') AS isolation, current_setting('statement_timeout') AS timeout`,
          ).toEqual([{ isolation: 'repeatable read', timeout: '10s' }]);
          return result;
        }, options),
    } as unknown as PrismaService;
    const bounded = new AiResourceResolverService(probe);
    await tenant(() =>
      bounded.resolve('groups', 'VN37', 'target', {
        userText: 'VN37',
        bindings: [],
      }),
    );
    await tenant(() =>
      bounded.verifyChoice(
        {
          id: randomUUID(),
          resource: 'groups',
          requested: 'VN3',
          slot: 'target',
          candidates: [{ id: groupA, label: 'VN37', simCount: 15 }],
          notices: [],
          status: 'pending',
        },
        groupA,
      ),
    );
    expect(await settings()).toEqual(before);
  });
  it('sets the server read timeout in the domain owner transaction', async () => {
    const probe = {
      $transaction: (
        work: (tx: Prisma.TransactionClient) => Promise<unknown>,
        options: {
          isolationLevel?: Prisma.TransactionIsolationLevel;
          timeout?: number;
          maxWait?: number;
        },
      ) =>
        db.$transaction(async (tx) => {
          const result = await work(tx);
          expect(
            await tx.$queryRaw`SELECT current_setting('statement_timeout') AS timeout`,
          ).toEqual([{ timeout: '10s' }]);
          return result;
        }, options),
    } as unknown as PrismaService;
    const domain = new AiDomainService(
      probe,
      new GroupsService(db),
      new SimCodesService(db),
      new SimsService(db),
      resolver,
    );
    const result = await tenant(() =>
      domain.prepare(
        {
          operation: 'update_group',
          target: 'VN37',
          description: 'Read timeout probe',
        },
        {
          conversationId: randomUUID(),
          userText: 'Sửa mô tả VN37',
          bindings: [],
        },
      ),
    );
    expect(result.command.targetId).toBe(groupA);
  });
  it('uses repeatable read and sets the local statement timeout', async () => {
    // Observe actual transaction settings without issuing a deliberately slow query.
    const probe = {
      $transaction: (
        work: (tx: Prisma.TransactionClient) => Promise<unknown>,
        options: {
          isolationLevel: Prisma.TransactionIsolationLevel;
          timeout: number;
          maxWait: number;
        },
      ) =>
        db.$transaction(async (tx) => {
          const result = await work(tx);
          const settings = await tx.$queryRaw<
            { isolation: string; timeout: string }[]
          >`SELECT current_setting('transaction_isolation') AS isolation, current_setting('statement_timeout') AS timeout`;
          expect(settings).toEqual([
            { isolation: 'repeatable read', timeout: '10s' },
          ]);
          return result;
        }, options),
    } as unknown as PrismaService;
    await tenant(() =>
      new AiQueryService(probe, resolver).execute(
        { kind: 'search', resource: 'sims' },
        { userText: '', bindings: [] },
      ),
    );
  });
});
