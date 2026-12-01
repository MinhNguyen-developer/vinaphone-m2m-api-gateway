import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { MasterSimsService } from './master-sims.service';
import type { Sim, Prisma } from '../generated/prisma';
import type { QueryMasterSimDto } from './dto/query-master-sim.dto';

const integration = process.env.SYNC_TEST_DATABASE_URL
  ? describe
  : describe.skip;
integration('global master SIM usage sorting in PostgreSQL', () => {
  let db: PrismaService;
  let service: MasterSimsService;
  const accountId = randomUUID(),
    otherId = randomUUID();
  const month = '2026-11';
  const phone = (n: number) => `84138800000${n}`;
  let groupId: string;
  const tenant = <T>(work: () => T, id = accountId) =>
    runWithTenant(id, async () => await work());
  const list = (params: QueryMasterSimDto & { month?: string } = {}) =>
    tenant(() => service.findAll({ month, ...params } as QueryMasterSimDto));
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.SYNC_TEST_DATABASE_URL;
    if (!new URL(process.env.DATABASE_URL!).pathname.endsWith('_test'))
      throw new Error('Use a disposable *_test DB.');
    db = new PrismaService();
    await db.$connect();
    service = new MasterSimsService(db);
    for (const id of [accountId, otherId])
      await db.account.create({ data: { id, email: `${id}@test.invalid` } });
    await tenant(async () => {
      for (const id of [101, 102])
        await db.ratingPlan.create({
          data: { ratingPlanId: id, name: `Plan ${id}`, code: `P${id}` },
        });
      const rows: [number | null, number | null][] = [
        [70, 100],
        [10, 100],
        [90, 100],
        [10, 60],
        [0, 0],
        [null, null],
        [null, 100],
        [40, null],
        [101, 100],
      ];
      const sims: Sim[] = [];
      for (let i = 1; i <= rows.length; i++) {
        const sim = await db.sim.create({
          data: {
            phoneNumber: phone(i),
            productCode: 'TEST',
            sogIsOwner: true,
            createdAt: new Date(),
            usedMB: 10000 - i,
            ratingPlanId: i <= 2 ? 101 : 102,
            contractCode: i <= 2 ? 'KEEP' : 'OTHER',
            imsi: `45202000000000${i}`,
            internalImsi: `000000000${i}`,
          },
        });
        sims.push(sim);
        if (i !== 6)
          await db.monthlyDataUsage.create({
            data: {
              msisdn: phone(i),
              month,
              dataUsedMB: rows[i - 1][0],
              totalData: rows[i - 1][1],
            },
          });
      }
      await db.monthlyDataUsage.create({
        data: {
          msisdn: phone(6),
          month: '2026-10',
          dataUsedMB: 999999,
          totalData: 1000000,
        },
      });
      for (const [n, used] of [
        [1, 200],
        [2, 1000],
      ])
        await db.monthlyDataUsage.create({
          data: {
            msisdn: phone(n),
            month: '2026-12',
            dataUsedMB: used,
            totalData: 2000,
          },
        });
      await db.sim.create({
        data: {
          phoneNumber: '841388999999',
          productCode: 'MEMBER',
          sogIsOwner: false,
          createdAt: new Date(),
          monthlyDataUsages: {
            create: { month, dataUsedMB: 999999, totalData: 1000000 },
          },
        },
      });
      const first = await db.group.create({ data: { name: 'Field test' } });
      groupId = first.id;
      const second = await db.group.create({ data: { name: 'Second group' } });
      await db.simGroup.createMany({
        data: [
          { simId: sims[0].id, groupId },
          { simId: sims[1].id, groupId },
          { simId: sims[0].id, groupId: second.id },
          { simId: sims[2].id, groupId: second.id },
        ],
      });
    });
    await tenant(async () => {
      await db.sim.create({
        data: {
          phoneNumber: phone(1),
          productCode: 'OTHER ACCOUNT',
          sogIsOwner: true,
          createdAt: new Date(),
          monthlyDataUsages: {
            create: { month, dataUsedMB: 9999999, totalData: 10000000 },
          },
        },
      });
    }, otherId);
  });
  afterAll(async () => {
    if (db) {
      await db.account.deleteMany({
        where: { id: { in: [accountId, otherId] } },
      });
      await db.$disconnect();
    }
  });
  it.each([
    ['currentUsedMB:asc', [5, 2, 4, 1, 3, 9, 6, 7, 8]],
    ['currentUsedMB:desc', [9, 3, 1, 2, 4, 5, 6, 7, 8]],
    ['remainingMB:asc', [9, 5, 3, 1, 4, 2, 6, 7, 8]],
    ['remainingMB:desc', [2, 4, 1, 3, 5, 9, 6, 7, 8]],
  ])(
    'orders the full filtered set before paging, nulls last, and stable ties (%s)',
    async (sort, expected) => {
      const pages = [];
      for (let page = 1; page <= 3; page++) {
        const result = await list({ sort, page, pageSize: 3 });
        expect(result.total).toBe(9);
        expect(result.data.every((sim) => sim.accountId === accountId)).toBe(
          true,
        );
        pages.push(...result.data.map((sim) => sim.phoneNumber));
      }
      expect(pages).toEqual(expected.map(phone));
      expect(new Set(pages).size).toBe(9);
    },
  );
  it('preserves combined filters and hydrates usage and group relations without duplicated masters', async () => {
    const filters = {
      sort: 'currentUsedMB:desc',
      groupId,
      groupName: 'Field',
      ratingPlanId: 101,
      contractCode: 'KEEP',
      search: '00000',
      pageSize: 1,
    };
    const first = await list({ ...filters, page: 1 });
    const second = await list({ ...filters, page: 2 });
    expect(first.total).toBe(2);
    expect(second.total).toBe(2);
    expect(first.data[0].phoneNumber).toBe(phone(1));
    expect(second.data[0].phoneNumber).toBe(phone(2));
    const hydrated = first.data[0] as Prisma.SimGetPayload<{
      include: {
        monthlyDataUsages: true;
        simGroups: { include: { group: true } };
      };
    }>;
    expect(
      hydrated.monthlyDataUsages.some((usage) => usage.month === month),
    ).toBe(true);
    expect(hydrated.simGroups.map((link) => link.group.name).sort()).toEqual([
      'Field test',
      'Second group',
    ]);
    expect(
      (await list({ sort: 'remainingMB:asc', groupName: 'Second' })).data.map(
        (sim) => sim.phoneNumber,
      ),
    ).toEqual([phone(3), phone(1)]);
    expect(
      (await list({ sort: 'remainingMB:asc', groupId, groupName: 'Second' }))
        .total,
    ).toBe(0);
  });
  it.each([
    { search: '452020000000003' },
    { search: '0000000003' },
    { msisdn: phone(3) },
    { imsi: '452020000000003' },
  ])('preserves text filters with usage sorting (%j)', async (filter) => {
    expect(
      (await list({ ...filter, sort: 'remainingMB:desc' })).data.map(
        (sim) => sim.phoneNumber,
      ),
    ).toEqual([phone(3)]);
  });
  it('retains count on empty pages and treats injected values only as filter data', async () => {
    expect(
      await list({ sort: 'remainingMB:asc', page: 99, pageSize: 3 }),
    ).toMatchObject({ data: [], total: 9 });
    expect(
      (await list({ search: "' OR 1=1 --", sort: 'remainingMB:desc' })).total,
    ).toBe(0);
    expect(
      (await list({ sort: 'currentUsedMB:desc; DROP TABLE sims' })).data.map(
        (sim) => sim.phoneNumber,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(phone));
  });
  it('keeps ordinary and group-count sorting compatible', async () => {
    expect(
      (await list({ sort: 'phoneNumber:desc', pageSize: 2 })).data.map(
        (sim) => sim.phoneNumber,
      ),
    ).toEqual([phone(9), phone(8)]);
    expect(
      (await list({ sort: 'simGroups:desc', pageSize: 1 })).data[0].phoneNumber,
    ).toBe(phone(1));
  });
  it('defaults to the HCM month across the UTC month boundary', async () => {
    const clock = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse('2026-11-30T18:00:00Z'));
    try {
      const result = await list({
        month: undefined,
        sort: 'currentUsedMB:desc',
        pageSize: 2,
      });
      expect(result.data.map((sim) => sim.phoneNumber)).toEqual([
        phone(2),
        phone(1),
      ]);
    } finally {
      clock.mockRestore();
    }
  });
});
