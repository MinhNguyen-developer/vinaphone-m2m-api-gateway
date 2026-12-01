import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { ConfigService } from '@nestjs/config';
import type { HttpService } from '@nestjs/axios';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import type { AlertsService } from '../alerts/alerts.service';
import type { AuthService } from '../auth/auth.service';
import { SyncService } from './sync.service';

const integration = process.env.SYNC_TEST_DATABASE_URL
  ? describe
  : describe.skip;
integration('sync-state repair against legacy PostgreSQL constraints', () => {
  const accountId = randomUUID();
  const previousSync = new Date('2026-10-21T00:00:00.000Z');
  let db: PrismaService;
  let sql: Client;
  let service: SyncService;
  const tenant = <T>(work: () => T) =>
    runWithTenant(accountId, async () => await work());
  const repair = async () => {
    const root = join(process.cwd(), 'prisma/migrations');
    for (const name of readdirSync(root)
      .filter((name) => name.includes('repair_sync_job_state'))
      .sort()) {
      await sql.query(readFileSync(join(root, name, 'migration.sql'), 'utf8'));
    }
  };
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.SYNC_TEST_DATABASE_URL;
    // This suite deliberately recreates schema drift; never use the application DB.
    if (!new URL(process.env.DATABASE_URL!).pathname.endsWith('_test'))
      throw new Error('Use a disposable *_test database.');
    sql = new Client({ connectionString: process.env.DATABASE_URL });
    await sql.connect();
    db = new PrismaService();
    await db.$connect();
    await db.account.create({
      data: { id: accountId, email: `${accountId}@test.invalid` },
    });
    await tenant(() =>
      db.syncJobState.create({
        data: {
          job: 'syncSims',
          state: 'completed',
          lastSyncedAt: previousSync,
        },
      }),
    );
    await sql.query(
      'ALTER TABLE sync_job_states ALTER COLUMN last_synced_at SET NOT NULL',
    );
    service = new SyncService(
      db,
      {} as HttpService,
      new ConfigService({ nodeEnv: 'development' }),
      {} as AlertsService,
      {} as AuthService,
    );
    jest.spyOn(service['logger'], 'error').mockImplementation(() => undefined);
  });
  afterAll(async () => {
    if (sql)
      await sql.query(
        'ALTER TABLE sync_job_states ALTER COLUMN last_synced_at DROP NOT NULL',
      );
    if (db) {
      await db.account.deleteMany({ where: { id: accountId } });
      await db.$disconnect();
    }
    if (sql) await sql.end();
  });
  it('persists a first running/failed monthly job without inventing lastSyncedAt and preserves old timestamps', async () => {
    await repair();
    expect(
      await service.publishUnifiedStatus(
        accountId,
        'syncMonthlyUsage',
        'running',
        'fixture start',
        10,
      ),
    ).toBe(true);
    expect(
      await tenant(() =>
        db.syncJobState.findUnique({
          where: { accountId_job: { accountId, job: 'syncMonthlyUsage' } },
        }),
      ),
    ).toMatchObject({ state: 'running', lastSyncedAt: null });
    expect(
      await service.publishUnifiedStatus(
        accountId,
        'syncMonthlyUsage',
        'failed',
        'fixture failure',
        100,
      ),
    ).toBe(true);
    expect(
      (await service.getSyncStatus(accountId)).syncMonthlyUsage.lastSyncedAt,
    ).toBeUndefined();
    expect(
      await service.publishUnifiedStatus(
        accountId,
        'syncMonthlyUsage',
        'completed',
        'fixture complete',
        100,
      ),
    ).toBe(true);
    const completed = await tenant(() =>
      db.syncJobState.findUniqueOrThrow({
        where: { accountId_job: { accountId, job: 'syncMonthlyUsage' } },
      }),
    );
    expect(completed.lastSyncedAt).toBeInstanceOf(Date);
    await repair();
    const original = await tenant(() =>
      db.syncJobState.findUniqueOrThrow({
        where: { accountId_job: { accountId, job: 'syncSims' } },
      }),
    );
    const repeated = await tenant(() =>
      db.syncJobState.findUniqueOrThrow({
        where: { accountId_job: { accountId, job: 'syncMonthlyUsage' } },
      }),
    );
    expect(original.lastSyncedAt).toEqual(previousSync);
    expect(repeated.lastSyncedAt).toEqual(completed.lastSyncedAt);
  });
});
