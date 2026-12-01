import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { SimsService } from '../sims/sims.service';

const integration = process.env.USAGE_TEST_DATABASE_URL
  ? describe
  : describe.skip;
integration('fractional usage round-trip with disposable PostgreSQL', () => {
  let db: PrismaService;
  const accountId = randomUUID();
  const tenant = <T>(work: () => T) => runWithTenant(accountId, work);
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.USAGE_TEST_DATABASE_URL;
    db = new PrismaService();
    await db.$connect();
    await db.account.create({
      data: { id: accountId, email: `${accountId}@test.invalid` },
    });
  });
  afterAll(async () => {
    if (db) {
      await db.account.deleteMany({ where: { id: accountId } });
      await db.$disconnect();
    }
  });
  it('keeps 17.81 as JSON numbers in SIM, history, monthly usage and master usage', async () => {
    await tenant(async () => {
      const sim = await db.sim.create({
        data: {
          phoneNumber: '0999999999',
          productCode: 'TEST',
          createdAt: new Date(),
          usedMB: 17.81,
        },
      });
      const history = await db.usageHistory.create({
        data: { simId: sim.id, month: '2026-11', usedMB: 17.81 },
      });
      const monthly = await db.monthlyDataUsage.create({
        data: {
          msisdn: sim.phoneNumber,
          month: '2026-11',
          dataUsedMB: 17.81,
          totalData: 1024,
        },
      });
      const master = await db.masterSim.create({
        data: {
          code: 'test-master',
          phoneNumber: '0888888888',
          packageName: 'TEST',
          packageCapacityMB: 1024,
          usedMB: 17.81,
        },
      });
      expect([
        sim.usedMB,
        history.usedMB,
        monthly.dataUsedMB,
        master.usedMB,
      ]).toEqual([17.81, 17.81, 17.81, 17.81]);
      const list = JSON.parse(
        JSON.stringify(await new SimsService(db).findAll({})),
      );
      expect(list.data[0].usedMB).toBe(17.81);
      expect(list.data[0].monthlyDataUsages[0].dataUsedMB).toBe(17.81);
      expect(
        (await db.sim.aggregate({ _sum: { usedMB: true } }))._sum.usedMB,
      ).toBe(17.81);
    });
  });
});
