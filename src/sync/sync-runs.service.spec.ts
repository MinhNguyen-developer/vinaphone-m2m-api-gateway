import { randomUUID } from 'node:crypto';
import { firstValueFrom, filter, of, timeout } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { SyncRunsService } from './sync-runs.service';
import { buildSyncPlan } from './sync-run.logic';
import type { SyncExecutionContext, SyncStepId } from './sync-run.types';
import { SyncWorkerService } from './sync-worker.service';
import type { HttpService } from '@nestjs/axios';
import type { AlertsService } from '../alerts/alerts.service';
import type { AuthService } from '../auth/auth.service';
import type { Prisma } from '../generated/prisma';
type RunInternals = {
  pause: SyncRunsService['pause'];
  persistIssue: SyncRunsService['persistIssue'];
  issueView: SyncRunsService['issueView'];
  hydrate: SyncRunsService['hydrate'];
};
const internals = (service: SyncRunsService) =>
  service as unknown as RunInternals;

const integration = process.env.SYNC_TEST_DATABASE_URL
  ? describe
  : describe.skip;
integration('sync run persistence and orchestration in PostgreSQL', () => {
  let db: PrismaService;
  let service: SyncRunsService;
  let accountId: string;
  let work: (step: SyncStepId, ctx: SyncExecutionContext) => Promise<void>;
  const tenant = <T>(f: () => T) =>
    runWithTenant(accountId, async () => await f());
  const done = (id: string) =>
    firstValueFrom(
      service.watch(accountId).pipe(
        filter(
          (e) =>
            e.run?.id === id && !['queued', 'running'].includes(e.run.status),
        ),
        timeout(15000),
      ),
    );
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.SYNC_TEST_DATABASE_URL;
    db = new PrismaService();
    await db.$connect();
  });
  beforeEach(async () => {
    accountId = randomUUID();
    await db.account.create({
      data: { id: accountId, email: `${accountId}@test.invalid` },
    });
    work = async (step, ctx) => {
      await ctx.advance(step, { processed: 1, saved: 1, total: 1 });
    };
    const worker = {
      executeStep: (s: SyncStepId, c: SyncExecutionContext) => work(s, c),
      release: () => undefined,
    };
    service = new SyncRunsService(
      db,
      worker as SyncWorkerService,
      new ConfigService({ nodeEnv: 'development' }),
      {
        getValidVinaphoneToken: () => Promise.resolve('test-token'),
      } as AuthService,
    );
    jest.spyOn(internals(service), 'pause').mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await db.account.deleteMany({ where: { id: accountId } });
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  it('continues the next independent step after a failure and keeps each run history', async () => {
    const order: string[] = [];
    work = async (step, ctx) => {
      order.push(step);
      if (step === 'ratingPlans')
        await ctx.attempt(step, 'catalog', { kind: 'page', key: 'p0' }, () =>
          Promise.reject(
            Object.assign(new Error('invalid'), { response: { status: 400 } }),
          ),
        );
      else await ctx.advance(step, { saved: 1, processed: 1 });
    };
    const first = await service.start(accountId, {
      jobs: ['ratingPlans', 'groupSims'],
    });
    await done(first.runId);
    const stored = await service.getRun(accountId, first.runId);
    expect(order).toEqual(['ratingPlans', 'groupSims']);
    expect(stored.status).toBe('partial');
    expect(stored.failed).toBe(1);
    const second = await service.start(accountId, { jobs: ['groupSims'] });
    await done(second.runId);
    expect((await service.list(accountId, {})).total).toBe(2);
    expect((await service.getRun(accountId, first.runId)).status).toBe(
      'partial',
    );
  });
  it('locks the whole run before returning accepted and rejects overlapping starts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    work = () => gate;
    const first = await service.start(accountId, { jobs: ['groupSims'] });
    await expect(
      service.start(accountId, { jobs: ['groupSims'] }),
    ).rejects.toMatchObject({ status: 409 });
    const finished = done(first.runId);
    release();
    await finished;
  });
  it('emits a retry issue before slow issue persistence and recovers without a false partial', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = internals(service).persistIssue.bind(
      service,
    ) as RunInternals['persistIssue'];
    jest
      .spyOn(internals(service), 'persistIssue')
      .mockImplementation(
        async (...args: Parameters<RunInternals['persistIssue']>) => {
          await gate;
          return original(...args);
        },
      );
    let calls = 0;
    work = async (step, ctx) => {
      const r = await ctx.attempt(
        step,
        'fetch',
        { kind: 'sim', key: '841388217531' },
        () =>
          ++calls < 3
            ? Promise.reject(
                Object.assign(new Error('upstream failed'), {
                  response: { status: 500 },
                }),
              )
            : Promise.resolve(1),
      );
      if (r.ok) await ctx.advance(step, { saved: 1, processed: 1 });
    };
    const issue = firstValueFrom(
      service.watch(accountId).pipe(
        filter((e) => e.type === 'sync-issue'),
        timeout(10000),
      ),
    );
    const run = await service.start(accountId, { jobs: ['groupSims'] });
    expect((await issue).type).toBe('sync-issue');
    expect(calls).toBe(1);
    const finished = done(run.runId);
    release();
    await finished;
    const stored = await service.getRun(accountId, run.runId);
    expect(stored.status).toBe('completed');
    expect(stored.failed).toBe(0);
    expect(stored.issues[0].status).toBe('recovered');
    expect(calls).toBe(3);
  });
  it('refuses cross-account history access and malformed selected scope', async () => {
    const run = await service.start(accountId, { jobs: ['groupSims'] });
    await done(run.runId);
    await expect(service.getRun(randomUUID(), run.runId)).rejects.toMatchObject(
      { status: 404 },
    );
    await expect(
      service.start(accountId, {
        jobs: ['sims'],
        scope: { mode: 'selected', identifiers: [] },
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
  it('reports a snapshot DB failure immediately while retrying and recovers the run', async () => {
    const delegate = db.syncRun;
    const spy = jest.spyOn(delegate, 'update').mockImplementationOnce(() => {
      throw Object.assign(new Error('DB unavailable'), { code: 'P1001' });
    });
    const issue = firstValueFrom(
      service.watch(accountId).pipe(
        filter(
          (e) =>
            e.type === 'sync-issue' && e.issue.code === 'PERSISTENCE_ERROR',
        ),
        timeout(1000),
      ),
    );
    const run = await service.start(accountId, { jobs: ['groupSims'] });
    const completed = done(run.runId);
    try {
      expect((await issue).type).toBe('sync-issue');
      await completed;
      expect((await service.getRun(accountId, run.runId)).status).toBe(
        'completed',
      );
    } finally {
      spy.mockRestore();
      await completed;
    }
  });
  it('keeps more than 100 failure targets for a linked retry rather than the preview only', async () => {
    const id = randomUUID();
    const steps = buildSyncPlan(['sims']);
    for (const s of steps) {
      s.state = 'failed';
      s.finishedAt = new Date().toISOString();
    }
    await tenant(() =>
      db.syncRun.create({
        data: {
          id,
          accountId,
          source: 'manual',
          status: 'partial',
          jobs: ['sims'],
          scope: { mode: 'all' },
          month: '2026-11',
          details: { steps } as unknown as Prisma.InputJsonValue,
          finishedAt: new Date(),
        },
      }),
    );
    await tenant(() =>
      db.syncRunIssue.createMany({
        data: Array.from({ length: 121 }, (_, i) => ({
          id: randomUUID(),
          accountId,
          runId: id,
          stepId: 'sims',
          operation: 'save',
          targetKey: String(i),
          target: { kind: 'sim', key: String(841388200000 + i) },
          code: 'PERSISTENCE_ERROR',
          message: 'write failed',
          status: 'failed',
          retryable: true,
        })),
      }),
    );
    let targets = 0;
    work = (_step, ctx) => {
      targets = ctx.retryTargets?.length ?? 0;
      return Promise.resolve();
    };
    const retry = await service.retry(accountId, id);
    await done(retry.runId);
    expect(targets).toBe(121);
    expect(retry.run.retryOfRunId).toBe(id);
    expect((await service.getRun(accountId, id)).status).toBe('partial');
  });
  it('blocks an outstanding retry after a concurrent request invalidates the account token', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      entered = resolve;
    });
    jest.spyOn(internals(service), 'pause').mockImplementationOnce(() => {
      entered();
      return gate;
    });
    let calls = 0;
    let retried = false;
    work = async (step, ctx) => {
      const pending = ctx.attempt(
        step,
        'transient-request',
        { kind: 'sim', key: '841388217531' },
        () => {
          calls++;
          return calls === 1
            ? Promise.reject(
                Object.assign(new Error('temporary'), {
                  response: { status: 503 },
                }),
              )
            : Promise.resolve('must not run');
        },
      );
      await paused;
      await ctx.attempt(
        step,
        'expired-token',
        { kind: 'sim', key: '841388405305' },
        () =>
          Promise.reject(
            Object.assign(new Error('expired'), { response: { status: 401 } }),
          ),
      );
      release();
      retried = (await pending).ok;
    };
    const accepted = await service.start(accountId, { jobs: ['groupSims'] });
    await done(accepted.runId);
    expect(calls).toBe(1);
    expect(retried).toBe(false);
    const issues = await service.getIssues(accountId, accepted.runId, {});
    expect(
      issues.data.find((issue) => issue.operation === 'transient-request'),
    ).toMatchObject({ code: 'TOKEN_EXPIRED', status: 'blocked' });
  });
  it('filters the exact HCM calendar day without including the preceding UTC day', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const times = [
      '2026-11-29T16:59:59.999Z',
      '2026-11-29T17:00:00.000Z',
      '2026-11-30T16:59:59.999Z',
      '2026-11-30T17:00:00.000Z',
    ];
    for (let i = 0; i < ids.length; i++) {
      await tenant(() =>
        db.syncRun.create({
          data: {
            id: ids[i],
            accountId,
            source: 'manual',
            status: 'completed',
            jobs: ['ratingPlans'],
            scope: { mode: 'all' },
            month: '2026-11',
            details: {},
            createdAt: new Date(times[i]),
          },
        }),
      );
    }
    for (const bounds of [
      { from: '2026-11-29T17:00:00.000Z', to: '2026-11-30T16:59:59.999Z' },
      { from: '2026-11-30', to: '2026-11-30' },
    ]) {
      const result = await service.list(accountId, bounds);
      expect(result.total).toBe(2);
      expect(result.data.map((row) => row.id)).toEqual([ids[2], ids[1]]);
    }
  });
  it('marks stale running runs interrupted with a disclosed unfinished-step replay plan', async () => {
    const id = randomUUID();
    await tenant(() =>
      db.syncRun.create({
        data: {
          id,
          accountId,
          source: 'manual',
          status: 'running',
          jobs: ['sims'],
          scope: { mode: 'all' },
          month: '2026-11',
          revision: 7,
          details: {
            steps: buildSyncPlan(['sims']).map((step) => ({
              ...step,
              state:
                step.id === 'ratingPlans'
                  ? 'completed'
                  : step.id === 'sims'
                    ? 'running'
                    : 'queued',
              processed: step.id === 'sims' ? 2 : 0,
              saved: step.id === 'sims' ? 2 : 0,
            })),
          } as unknown as Prisma.InputJsonValue,
        },
      }),
    );
    await service.onModuleInit();
    const stored = await service.getRun(accountId, id);
    expect(stored.status).toBe('interrupted');
    expect(stored.revision).toBeGreaterThan(7);
    expect(
      stored.steps.some((step) => ['queued', 'running'].includes(step.state)),
    ).toBe(false);
    expect(stored.steps.find((step) => step.id === 'ratingPlans')?.state).toBe(
      'completed',
    );
    expect(stored.steps.find((step) => step.id === 'sims')).toMatchObject({
      state: 'failed',
      saved: 2,
    });
    expect(
      stored.steps.find((step) => step.id === 'sims')?.finishedAt,
    ).toBeTruthy();
    await service.onModuleInit();
    expect((await service.getRun(accountId, id)).revision).toBe(
      stored.revision,
    );
    expect(stored.retryPlan?.replaySteps).toContain('sims');
    expect(stored.retryPlan?.reasons.length).toBeGreaterThan(0);
  });
  it('persists real SIM/history/master pairs while missing member monthly data preserves its old pair', async () => {
    const month = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 7);
    await tenant(async () => {
      const sim = await db.sim.create({
        data: {
          phoneNumber: '841388217531',
          productCode: 'TEST',
          createdAt: new Date(),
          usedMB: 125,
          note: 'keep this note',
          status: 3,
        },
      });
      await db.monthlyDataUsage.create({
        data: {
          msisdn: sim.phoneNumber,
          month,
          dataUsedMB: 13.5,
          totalData: 307200,
        },
      });
    });
    const owner = '841388405305',
      member = '841388217531';
    const item = (phone: string) => ({
      msisdn: Number(phone),
      imsi: phone === owner ? 452021187310858 : 452021184838763,
      status: 2,
      usagedData: phone === owner ? 0 : 18673973,
      ratingPlanId: 1385,
      ratingPlanName: 'M2M_7',
      sog: JSON.stringify([
        {
          id: '65235215',
          ten_goi: 'M2M_7',
          ma_goi: 'TH_M2M_7',
          msisdn_chu_nhom: phone === owner ? null : Number(owner),
        },
      ]),
    });
    const page = (content: unknown[]) => ({
      content,
      last: true,
      totalElements: content.length,
      totalPages: 1,
    });
    const http = {
      get: (
        url: string,
        options: { params: { type?: string; keySearch?: string } },
      ) => {
        if (url.endsWith('/dropdown'))
          return of({
            data: page(
              options.params.type === 'ratingPlan'
                ? [{ id: 1385, code: 'TH_M2M_7', name: 'M2M_7' }]
                : [{ id: 12, name: 'Vinaphone group', groupKey: 'VINA' }],
            ),
          });
        if (url.endsWith('/quickSearch'))
          return of({
            data: page([
              item(options.params.keySearch === owner ? owner : member),
            ]),
          });
        if (url.endsWith('/memberOfGr'))
          return of({
            data: page([
              { msisdn: Number(member), status: 2, ratingPlanName: 'M2M_7' },
            ]),
          });
        if (url.includes('/detail-plan/'))
          return of({ data: { dataUseInMonth: null, limitDataUsage: 307200 } });
        throw new Error(`Unexpected fixture route ${url}`);
      },
      post: (url: string) => {
        if (url.endsWith('/searchSanLuongThueBao'))
          return of({
            data: [
              { msisdn: Number(owner), dataUsed: 9619, totalData: 307200 },
            ],
          });
        throw new Error('Unexpected fixture POST');
      },
    };
    const config = new ConfigService({
      nodeEnv: 'development',
      vinaphone: {
        baseUrl: 'https://fixture.invalid',
        timeoutMs: 1000,
        dataTimeoutMs: 1000,
      },
    });
    const auth = {
      getValidVinaphoneToken: () => Promise.resolve('fixture-token'),
    } as AuthService;
    const worker = new SyncWorkerService(
      db,
      http as unknown as HttpService,
      config,
      auth,
      {
        syncTriggeredAlertsBySimIds: () => Promise.resolve(0),
      } as unknown as AlertsService,
    );
    service = new SyncRunsService(db, worker, config, auth);
    const run = await service.start(accountId, {
      scope: { mode: 'selected', identifiers: [member] },
    });
    await done(run.runId);
    const stored = await service.getRun(accountId, run.runId);
    expect(stored.status).toBe('partial');
    await tenant(async () => {
      const sim = await db.sim.findFirstOrThrow({
        where: { phoneNumber: member },
      });
      expect(sim).toMatchObject({
        usedMB: 17.81,
        note: 'keep this note',
        status: 3,
        sogMaster: owner,
      });
      expect(
        (
          await db.usageHistory.findFirstOrThrow({
            where: { simId: sim.id, month },
          })
        ).usedMB,
      ).toBe(17.81);
      expect(
        await db.monthlyDataUsage.findFirst({
          where: { msisdn: member, month },
        }),
      ).toMatchObject({ dataUsedMB: 13.5, totalData: 307200 });
      expect(
        await db.monthlyDataUsage.findFirst({
          where: { msisdn: owner, month },
        }),
      ).toMatchObject({ dataUsedMB: 9619, totalData: 307200 });
    });
  });
});

describe('sync issue presentation and persisted progress', () => {
  const present = (nodeEnv = 'development') =>
    new SyncRunsService(
      {} as PrismaService,
      {} as SyncWorkerService,
      new ConfigService({ nodeEnv }),
      {} as AuthService,
    );
  const issue = (
    overrides: Partial<Parameters<RunInternals['issueView']>[0]> = {},
  ): Parameters<RunInternals['issueView']>[0] => ({
    id: 'issue-1',
    runId: 'run-1',
    stepId: 'simUsage',
    operation: 'validate-monthly',
    target: { kind: 'sim', key: '841388264865' },
    code: 'DATA_MISSING',
    message: 'Thiếu dung lượng hoặc hạn mức hợp lệ; giữ dữ liệu cũ.',
    httpStatus: null,
    attempt: 1,
    maxAttempts: 3,
    status: 'failed',
    retryable: false,
    retryAt: null,
    firstOccurredAt: '2026-11-30T07:56:14.107Z',
    lastOccurredAt: '2026-11-30T07:56:14.107Z',
    resolvedAt: null,
    ...overrides,
  });
  it.each([
    [{}, 'Dữ liệu Vinaphone:'],
    [
      {
        code: 'UPSTREAM_UNAVAILABLE',
        operation: 'detail-plan',
        httpStatus: 500,
      },
      'API Vinaphone:',
    ],
    [
      { code: 'UPSTREAM_UNAVAILABLE', operation: 'detail-plan' },
      'API Vinaphone:',
    ],
    [{ code: 'PERSISTENCE_ERROR', operation: 'persist-monthly' }, 'Server:'],
    [
      { code: 'MONTH_CHANGED', operation: 'persist-monthly' },
      'Điều kiện đồng bộ:',
    ],
  ])(
    'identifies issue origin from the stored code/operation (%j)',
    (overrides, prefix) => {
      expect(internals(present()).issueView(issue(overrides)).message).toMatch(
        new RegExp(`^${prefix}`),
      );
    },
  );
  it('keeps production detail generic and development messages redacted', () => {
    const value = issue({ message: 'private detail password=secret-value' });
    const production = internals(present('production')).issueView(
      value,
    ).message;
    expect(production).toMatch(/^Dữ liệu Vinaphone:/);
    expect(production).not.toMatch(/private detail|secret-value/);
    expect(internals(present()).issueView(value).message).not.toContain(
      'secret-value',
    );
  });
  it('repairs the old completed member denominator in the response without mutating stored history', () => {
    const row = {
      id: 'old-run',
      accountId: 'account-1',
      source: 'manual',
      status: 'completed',
      jobs: ['sims'],
      scope: { mode: 'all' },
      month: '2026-11',
      revision: 1,
      retryOfRunId: null,
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      details: {
        steps: buildSyncPlan(['sims']).map((step) => ({
          ...step,
          state: 'completed',
          ...(step.id === 'members'
            ? { processed: 15932, saved: 15932, total: 798 }
            : {}),
        })),
      },
    } as unknown as Parameters<RunInternals['hydrate']>[0];
    const before = JSON.stringify(row.details);
    const result = internals(present()).hydrate(row);
    expect(result.steps.find((step) => step.id === 'members')).toMatchObject({
      processed: 15932,
      saved: 15932,
      total: 15932,
    });
    expect(JSON.stringify(row.details)).toBe(before);
  });
});
