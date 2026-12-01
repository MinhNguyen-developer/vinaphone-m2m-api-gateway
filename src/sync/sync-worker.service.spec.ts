import { defer } from 'rxjs';
import { SyncWorkerService } from './sync-worker.service';
import { SyncExecutionContext, SyncStepId } from './sync-run.types';

const member = '841388217531';
const master = '841388405305';
const storedMember = member;
const memberInput = '01388217531';
const storedOwner = master;
const sog = (parent: string | null = master) =>
  JSON.stringify([
    {
      id: 'g1',
      ten_goi: 'Shared',
      ma_goi: 'P',
      msisdn_chu_nhom: parent,
      phan_loai: 1,
      is_roaming: 0,
    },
  ]);
const sim = (msisdn = member, extra: Record<string, unknown> = {}) => ({
  msisdn: Number(msisdn),
  imsi: '452020123456789',
  status: 2,
  ratingPlanId: 1,
  ratingPlanName: 'Plan',
  customerName: 'Customer',
  customerCode: 'C',
  contractCode: 'Contract',
  contractInfo: null,
  provinceCode: 'HNI',
  activatedDate: null,
  contractDate: null,
  groupName: null,
  sog: sog(),
  usagedData: 18673973,
  ...extra,
});
const page = (content: any[], number = 0, totalPages = 1) => ({
  content,
  number,
  totalPages,
  totalElements: content.length * totalPages,
  last: number + 1 === totalPages,
  size: content.length,
});

function fixture() {
  const rows = new Map<string, any>();
  const history = new Map<string, any>();
  const monthly = new Map<string, any>();
  const masterRows = new Map<string, any>();
  const catalogs: any[] = [];
  const members: any[] = [];
  const trace: string[] = [];
  const issues: any[] = [];
  const progress: any[] = [];
  const requests: any[] = [];
  let route: (url: string, params: any, body?: any) => any = () => page([]);
  let currentMonth = true;
  let transactionError = false;
  let afterMonthly: (() => void) | undefined;
  const prisma: any = {
    sim: {
      findMany: async ({ where }: any) =>
        [...rows.values()].filter(
          (row) =>
            row.accountId === where.accountId &&
            (!where.internalImsi || row.internalImsi === where.internalImsi) &&
            (!where.phoneNumber?.in ||
              where.phoneNumber.in.includes(row.phoneNumber)),
        ),
      upsert: async ({ where, create, update }: any) => {
        const phone = where.accountId_phoneNumber.phoneNumber;
        const old = rows.get(phone);
        const value = old
          ? { ...old, ...update }
          : { id: `id-${phone}`, ...create };
        rows.set(phone, value);
        trace.push(`save:${phone}`);
        return value;
      },
      updateMany: async ({ where, data }: any) => {
        const row = [...rows.values()].find(
          (row) => row.id === where.id && row.accountId === where.accountId,
        );
        if (row?.status === where.status) Object.assign(row, data);
        return { count: 1 };
      },
      aggregate: async ({ where }: any) => ({
        _sum: {
          usedMB: [...rows.values()]
            .filter(
              (row) =>
                row.accountId === where.accountId &&
                row.masterSimCode === where.masterSimCode,
            )
            .reduce((sum, row) => sum + row.usedMB, 0),
        },
      }),
    },
    usageHistory: {
      upsert: async ({ create }: any) => {
        if (transactionError) throw new Error('write failed');
        history.set(create.simId, create);
        return create;
      },
    },
    monthlyDataUsage: {
      upsert: async ({ where, create, update }: any) => {
        const key = where.accountId_msisdn_month.msisdn;
        monthly.set(key, { ...(monthly.get(key) || create), ...update });
        afterMonthly?.();
        return create;
      },
    },
    ratingPlan: {
      upsert: async (value: any) => {
        catalogs.push(value);
        trace.push(`plan:${value.create.ratingPlanId}`);
        return value.create;
      },
    },
    groupSim: {
      upsert: async (value: any) => {
        catalogs.push(value);
        return value.create;
      },
    },
    simGroupMember: {
      upsert: async (value: any) => {
        members.push(value);
        trace.push(`member:${value.create.msisdn}`);
        return value.create;
      },
    },
    masterSim: {
      findMany: async ({ where }: any) =>
        [...masterRows.values()].filter(
          (row) => row.accountId === where.accountId && row.code === where.code,
        ),
      updateMany: async ({ where, data }: any) => {
        const row = masterRows.get(where.id);
        if (!row || row.accountId !== where.accountId) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    $transaction: async (work: any) => {
      const before = [...rows.entries()].map(
        ([key, value]) => [key, { ...value }] as const,
      );
      const oldHistory = [...history.entries()];
      const oldMonthly = [...monthly.entries()].map(
        ([key, value]) => [key, { ...value }] as const,
      );
      try {
        return await work(prisma);
      } catch (error) {
        rows.clear();
        before.forEach(([key, value]) => rows.set(key, value));
        history.clear();
        oldHistory.forEach(([key, value]) => history.set(key, value));
        monthly.clear();
        oldMonthly.forEach(([key, value]) => monthly.set(key, value));
        throw error;
      }
    },
  };
  const http: any = {
    get: (url: string, options: any) =>
      defer(() => {
        requests.push({ url, ...options });
        trace.push(
          `fetch:${url.split('/').pop()}:${options.params?.page ?? ''}`,
        );
        return Promise.resolve(route(url, options.params)).then((data) => ({
          data,
        }));
      }),
    post: (url: string, body: any, options: any) =>
      defer(() => {
        requests.push({ url, body, ...options });
        return Promise.resolve(route(url, options.params, body)).then(
          (data) => ({ data }),
        );
      }),
  };
  const auth: any = {
    getValidVinaphoneToken: jest.fn(async () => 'account-token'),
  };
  const alerts: any = { syncTriggeredAlertsBySimIds: jest.fn(async () => 0) };
  const ctx: SyncExecutionContext = {
    accountId: 'account-1',
    runId: 'run-1',
    month: '2026-11',
    jobs: ['sims'],
    scope: { mode: 'all' },
    attempt: async (step, operation, target, work, options) => {
      try {
        return { ok: true, value: await work() };
      } catch {
        issues.push({ step, operation, target, options });
        return { ok: false };
      }
    },
    advance: async (step, change) => {
      progress.push({ step, ...change });
    },
    issue: async (step, operation, target, code, message) => {
      issues.push({ step, operation, target, code, message });
    },
    isMonthCurrent: () => currentMonth,
  };
  const worker = new SyncWorkerService(
    prisma,
    http,
    {
      get: (key: string) =>
        key === 'vinaphone.baseUrl' ? 'https://provider.test' : undefined,
    } as any,
    auth,
    alerts,
  );
  return {
    worker,
    ctx,
    rows,
    history,
    monthly,
    masterRows,
    catalogs,
    members,
    trace,
    requests,
    issues,
    progress,
    prisma,
    auth,
    alerts,
    route: (fn: typeof route) => {
      route = fn;
    },
    monthChanged: () => {
      currentMonth = false;
    },
    failHistory: () => {
      transactionError = true;
    },
    afterMonthly: (hook: () => void) => {
      afterMonthly = hook;
    },
  };
}

async function steps(f: ReturnType<typeof fixture>, ids: SyncStepId[]) {
  for (const id of ids) await f.worker.executeStep(id, f.ctx);
}

describe('SyncWorkerService provider/database boundaries', () => {
  it('commits a full catalog page before fetching and saving the next page', async () => {
    const f = fixture();
    f.route((_url, params) =>
      page(
        params.page === 0
          ? Array.from({ length: 1000 }, (_, index) => ({
              id: index + 1,
              code: `P${index + 1}`,
              name: 'Plan',
            }))
          : [{ id: 1001, code: 'P1001', name: 'Last plan' }],
        params.page,
        2,
      ),
    );
    await f.worker.executeStep('ratingPlans', f.ctx);
    expect(f.catalogs).toHaveLength(1001);
    expect(f.trace.indexOf('plan:1000')).toBeLessThan(
      f.trace.indexOf('fetch:dropdown:1'),
    );
    expect(f.trace.at(-1)).toBe('plan:1001');
  });
  it('keeps committed page one and processes page three after page two fails with known bounds', async () => {
    const f = fixture();
    f.route((_url, params) => {
      if (params.page === 1) throw new Error('upstream unavailable');
      return page([sim(`84138821753${params.page}`)], params.page, 3);
    });
    await f.worker.executeStep('sims', f.ctx);
    expect([...f.rows.keys()]).toEqual(['841388217530', '841388217532']);
    expect(f.history.size).toBe(2);
    expect(f.trace.indexOf('save:841388217530')).toBeLessThan(
      f.trace.indexOf('fetch:quickSearch:1'),
    );
    expect(f.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.objectContaining({ page: 1 }),
        }),
      ]),
    );
  });
  it('runs one exact keySearch per identifier, filters fuzzy matches and deduplicates phone plus IMSI', async () => {
    const f = fixture();
    f.ctx.scope = {
      mode: 'selected',
      identifiers: [memberInput, '452020123456789'],
    };
    f.route(() =>
      page([sim(), sim('841388217532', { imsi: '452020123456788' })]),
    );
    await f.worker.executeStep('sims', f.ctx);
    expect([...f.rows.keys()]).toEqual([storedMember]);
    expect(f.requests.map((r) => r.params.keySearch)).toEqual([
      member,
      '452020123456789',
    ]);
    expect(f.trace.filter((x) => x === `save:${storedMember}`)).toHaveLength(1);
  });
  it('adds only the selected member parent as monthly context and saves the master pair first', async () => {
    const f = fixture();
    f.ctx.jobs = ['sims', 'monthlyUsage'];
    f.ctx.scope = { mode: 'selected', identifiers: [storedMember] };
    f.route((url, params, body) => {
      if (url.endsWith('quickSearch'))
        return page([
          params.keySearch === master
            ? sim(master, { sog: sog(null), imsi: '452020123456780' })
            : sim(),
        ]);
      if (url.endsWith('searchSanLuongThueBao'))
        return [
          { msisdn: Number(master), dataUsed: 9619, totalData: 307200 },
          { msisdn: 84999999999, dataUsed: 9, totalData: 10 },
        ];
      if (url.includes('detail-plan')) {
        expect(f.monthly.get(storedOwner)?.dataUsedMB).toBe(9619);
        return { dataUseInMonth: 18673973, limitDataUsage: 307200 };
      }
      return page([]);
    });
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect([...f.rows.keys()]).toEqual([storedMember, storedOwner]);
    expect(f.monthly.get(storedOwner)).toMatchObject({
      dataUsedMB: 9619,
      totalData: 307200,
      month: '2026-11',
    });
    expect(f.monthly.get(storedMember)).toMatchObject({
      dataUsedMB: 17.81,
      totalData: 307200,
    });
    expect(f.monthly.size).toBe(2);
    expect(
      f.requests.find((r) => r.url.endsWith('searchSanLuongThueBao')).body,
    ).toEqual([Number(master)]);
  });
  it('accepts real zero and falls back only for missing usage without changing failed SIM metadata', async () => {
    const f = fixture();
    f.rows.set(storedOwner, {
      id: 'old',
      accountId: 'account-1',
      phoneNumber: storedOwner,
      usedMB: 55,
      customerName: 'Old',
      status: 3,
      note: 'Keep',
    });
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([
            sim(member, { usagedData: 0 }),
            sim(master, { usagedData: null }),
          ])
        : [],
    );
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.get(storedMember).usedMB).toBe(0);
    expect(f.rows.get(storedOwner)).toMatchObject({
      usedMB: 55,
      customerName: 'Old',
      status: 3,
      note: 'Keep',
    });
    expect(
      f.requests.find((r) => r.url.endsWith('get-data-used')).body,
    ).toEqual([Number(master)]);
    expect(f.history.size).toBe(1);
    expect(f.issues.some((i) => i.code === 'DATA_MISSING')).toBe(true);
  });
  it('rolls back SIM metadata and usage together when history persistence fails', async () => {
    const f = fixture();
    f.failHistory();
    f.route(() => page([sim()]));
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.size).toBe(0);
    expect(f.history.size).toBe(0);
    expect(f.trace).toContain(`save:${storedMember}`);
    expect(f.progress.reduce((sum, x) => sum + (x.saved || 0), 0)).toBe(0);
  });
  it('preserves manual fields and makes automatic NEW to ACTIVE conditional at write time', async () => {
    const f = fixture();
    f.rows.set(storedMember, {
      id: 'existing',
      accountId: 'account-1',
      phoneNumber: storedMember,
      status: 3,
      note: 'manual',
      simCodeLabel: 'CODE',
      masterSimCode: 'GROUP',
    });
    f.route(() => page([sim()]));
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.get(storedMember)).toMatchObject({
      status: 3,
      note: 'manual',
      simCodeLabel: 'CODE',
      masterSimCode: 'GROUP',
      usedMB: 17.81,
    });
    f.ctx.runId = 'run-2';
    f.rows.get(storedMember).status = 1;
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.get(storedMember)).toMatchObject({
      status: 2,
      firstUsedAt: expect.any(Date),
    });
  });
  it('keeps a monthly pair untouched when either usage or quota is missing', async () => {
    const f = fixture();
    f.ctx.jobs = ['sims', 'monthlyUsage'];
    f.monthly.set(storedMember, { dataUsedMB: 10, totalData: 20 });
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim()])
        : { dataUseInMonth: null, limitDataUsage: 307200 },
    );
    await steps(f, ['sims', 'simUsage']);
    expect(f.monthly.get(storedMember)).toEqual({
      dataUsedMB: 10,
      totalData: 20,
    });
    expect(f.issues.some((i) => i.code === 'DATA_MISSING')).toBe(true);
  });
  it('preserves stored SOG but blocks monthly calls when refreshed SOG cannot be verified', async () => {
    const f = fixture();
    f.ctx.jobs = ['sims', 'monthlyUsage'];
    f.rows.set(storedMember, {
      id: 'existing',
      accountId: 'account-1',
      phoneNumber: storedMember,
      status: 1,
      sogIsOwner: true,
      sogGroupId: 'old',
    });
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim(member, { sog: null })])
        : { sog: null },
    );
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(f.rows.get(storedMember)).toMatchObject({
      sogIsOwner: true,
      sogGroupId: 'old',
    });
    expect(
      f.requests.some((r) => /detail-plan|searchSanLuong/.test(r.url)),
    ).toBe(false);
    expect(f.issues.some((i) => i.code === 'SOG_UNVERIFIED')).toBe(true);
  });
  it('discards a response crossing the month boundary before any usage commit', async () => {
    const f = fixture();
    f.route(() => {
      f.monthChanged();
      return page([sim()]);
    });
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.size).toBe(0);
    expect(f.history.size).toBe(0);
    expect(f.issues.some((i) => i.code === 'MONTH_CHANGED')).toBe(true);
  });
  it('upserts member pages incrementally without deleting old group cache or unrelated SIMs', async () => {
    const f = fixture();
    f.route((url, params) =>
      url.endsWith('quickSearch')
        ? page([sim(master, { sog: sog(null) })])
        : page(
            [{ msisdn: Number(member), status: 2, ratingPlanName: 'Plan' }],
            params.page,
            2,
          ),
    );
    await steps(f, ['sims', 'members']);
    expect(f.members).toHaveLength(2);
    expect(f.rows.size).toBe(1);
    expect(f.trace.indexOf(`member:${member}`)).toBeLessThan(
      f.trace.indexOf('fetch:memberOfGr:1'),
    );
  });
  it('fetches every server-generated retry target beyond 100 without widening to all', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'retry', sourceRunId: 'source', targetCount: 101 };
    f.ctx.retryTargets = Array.from({ length: 101 }, (_, index) => ({
      stepId: 'simUsage',
      operation: 'detail-plan',
      code: 'HTTP',
      target: { kind: 'sim', key: `84138822${String(index).padStart(4, '0')}` },
    }));
    f.route((_url, params) =>
      page([sim(params.keySearch, { imsi: params.keySearch })]),
    );
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.size).toBe(101);
    expect(f.requests.every((r) => !!r.params?.keySearch)).toBe(true);
  });
  it('checks token separately for each account and stops requests after token expiry', async () => {
    const f = fixture();
    f.auth.getValidVinaphoneToken.mockResolvedValue(null);
    await f.worker.executeStep('ratingPlans', f.ctx);
    expect(f.requests).toHaveLength(0);
    f.auth.getValidVinaphoneToken.mockResolvedValue('other-token');
    f.ctx.accountId = 'account-2';
    f.ctx.runId = 'other-run';
    await f.worker.executeStep('groupSims', f.ctx);
    expect(f.requests[0].headers.Authorization).toBe('Bearer other-token');
    expect(
      f.auth.getValidVinaphoneToken.mock.calls.map(([id]: any) => id),
    ).toEqual(['account-1', 'account-2']);
  });
  it('does not call quickSearch after the run month is already stale', async () => {
    const f = fixture();
    f.monthChanged();
    f.route(() => page([sim()]));
    await f.worker.executeStep('sims', f.ctx);
    expect(f.requests).toHaveLength(0);
    expect(f.issues.some((i) => i.code === 'MONTH_CHANGED')).toBe(true);
  });
  it('reconstructs a batched retry from individual msisdns without a joined search query', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'retry' };
    f.ctx.retryTargets = [
      {
        stepId: 'sims',
        operation: 'get-data-used',
        code: 'HTTP',
        target: {
          kind: 'sim',
          key: `${member},${master}`,
          msisdns: [member, master],
        },
      },
    ];
    f.route((_url, params) =>
      page([sim(params.keySearch, { imsi: params.keySearch })]),
    );
    await f.worker.executeStep('sims', f.ctx);
    expect(f.requests.map((r) => r.params.keySearch)).toEqual([member, master]);
  });
  it('retries member cache failures by group without refreshing an unselected member SIM', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'retry' };
    f.ctx.retryTargets = [
      {
        stepId: 'members',
        operation: 'persist-member',
        code: 'DB',
        target: {
          kind: 'group',
          key: `g1:${member}`,
          groupId: 'g1',
          msisdns: [member],
        },
      },
    ];
    f.route(() => page([]));
    await steps(f, ['sims', 'members']);
    expect(f.requests.map((r) => r.url.split('/').pop())).toEqual([
      'memberOfGr',
    ]);
    expect(f.rows.size).toBe(0);
  });
  it('rolls back a monthly pair if the month changes during database persistence', async () => {
    const f = fixture();
    f.ctx.jobs = ['sims', 'monthlyUsage'];
    f.monthly.set(storedMember, { dataUsedMB: 9, totalData: 20 });
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim()])
        : { dataUseInMonth: 18673973, limitDataUsage: 307200 },
    );
    await f.worker.executeStep('sims', f.ctx);
    f.afterMonthly(() => f.monthChanged());
    await f.worker.executeStep('simUsage', f.ctx);
    expect(f.monthly.get(storedMember)).toEqual({
      dataUsedMB: 9,
      totalData: 20,
    });
    expect(
      f.progress.filter((p) => p.step === 'simUsage' && p.saved).length,
    ).toBe(0);
  });
  it('keeps monthly master data untouched when quota is absent but accepts a zero pair', async () => {
    const f = fixture();
    f.ctx.jobs = ['sims', 'monthlyUsage'];
    f.monthly.set(storedOwner, { dataUsedMB: 8, totalData: 10 });
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim(master, { sog: sog(null) })])
        : [{ msisdn: Number(master), dataUsed: 0, totalData: null }],
    );
    await steps(f, ['sims', 'masterUsage']);
    expect(f.monthly.get(storedOwner)).toEqual({
      dataUsedMB: 8,
      totalData: 10,
    });
    f.route(() => [{ msisdn: Number(master), dataUsed: 0, totalData: 0 }]);
    await f.worker.executeStep('masterUsage', f.ctx);
    expect(f.monthly.get(storedOwner)).toMatchObject({
      dataUsedMB: 0,
      totalData: 0,
    });
  });
  it('replays selected scope pages using original identifiers without widening to all', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'retry', identifiers: [storedMember] };
    f.ctx.replaySteps = ['sims'];
    f.route(() => page([sim(), sim(master)]));
    await f.worker.executeStep('sims', f.ctx);
    expect([...f.rows.keys()]).toEqual([storedMember]);
    expect(f.requests[0].params.keySearch).toBe(member);
  });
  it('does not guess when a full IMSI resolves to multiple exact SIMs', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'selected', identifiers: ['452020123456789'] };
    f.route((_url, params) =>
      page([sim(params.page ? master : member)], params.page, 2),
    );
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.size).toBe(0);
    expect(f.issues.some((i) => i.code === 'IDENTIFIER_AMBIGUOUS')).toBe(true);
  });
  it('releases run context so a later execution re-fetches and saves fresh data', async () => {
    const f = fixture();
    f.route(() => page([sim()]));
    await f.worker.executeStep('sims', f.ctx);
    f.worker.release(f.ctx.runId);
    f.route(() => page([sim(member, { usagedData: 0 })]));
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.get(storedMember).usedMB).toBe(0);
    expect(f.trace.filter((t) => t === `save:${storedMember}`)).toHaveLength(2);
  });
  it('rejects malformed catalog records and still saves the next valid record', async () => {
    const f = fixture();
    f.route(() => page([{}, { id: 2, code: 'P2', name: 'Valid' }]));
    await f.worker.executeStep('ratingPlans', f.ctx);
    expect(f.catalogs.map((item) => item.create.ratingPlanId)).toEqual([2]);
    expect(f.issues.some((i) => i.code === 'DATA_MISSING')).toBe(true);
  });
  it('rejects malformed SIM identities without a fallback request for an empty number', async () => {
    const f = fixture();
    f.route(() => page([{}, sim()]));
    await f.worker.executeStep('sims', f.ctx);
    expect([...f.rows.keys()]).toEqual([storedMember]);
    expect(f.requests.some((r) => r.url.endsWith('get-data-used'))).toBe(false);
    expect(f.issues.some((i) => i.code === 'DATA_MISSING')).toBe(true);
  });
  it('does not accept malformed member identities into the cache', async () => {
    const f = fixture();
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim()])
        : page([
            {},
            { msisdn: Number(member), ratingPlanName: 'Plan', status: 2 },
          ]),
    );
    await steps(f, ['sims', 'members']);
    expect(f.members.map((item) => item.create.msisdn)).toEqual([member]);
    expect(f.issues.some((i) => i.code === 'DATA_MISSING')).toBe(true);
  });
  it('persists a fast monthly response before another request in the same batch finishes', async () => {
    const f = fixture();
    let finishSlow: (value: any) => void = () => {};
    const slow = new Promise((resolve) => {
      finishSlow = resolve;
    });
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim(), sim(master, { imsi: '452020123456780' })])
        : url.endsWith(member)
          ? slow
          : { dataUseInMonth: 1048576, limitDataUsage: 100 },
    );
    await f.worker.executeStep('sims', f.ctx);
    const running = f.worker.executeStep('simUsage', f.ctx);
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.monthly.get(storedOwner)).toMatchObject({
      dataUsedMB: 1,
      totalData: 100,
    });
    expect(f.monthly.has(storedMember)).toBe(false);
    finishSlow({ dataUseInMonth: 18673973, limitDataUsage: 307200 });
    await running;
    expect(f.monthly.get(storedMember)?.dataUsedMB).toBe(17.81);
  });

  it('does not widen a known-target retry to the originally selected successful identifiers', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'retry', identifiers: [member, master] };
    f.ctx.retryTargets = [
      {
        stepId: 'sims',
        operation: 'persist-sim-history',
        code: 'DB',
        target: { kind: 'sim', key: member },
      },
    ];
    f.route((_url, params) => page([sim(params.keySearch)]));
    await f.worker.executeStep('sims', f.ctx);
    expect(f.requests.map((r) => r.params.keySearch)).toEqual([member]);
    expect([...f.rows.keys()]).toEqual([storedMember]);
  });
  it('refreshes original-scope SOG for interrupted monthly replay even when the old SIM step completed', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'retry', identifiers: [master] };
    f.ctx.jobs = ['monthlyUsage'];
    f.ctx.replaySteps = ['masterUsage'];
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim(master, { sog: sog(null) })])
        : [{ msisdn: Number(master), dataUsed: 9619, totalData: 307200 }],
    );
    await steps(f, ['sims', 'masterUsage']);
    expect(f.requests[0].params.keySearch).toBe(master);
    expect(f.monthly.get(storedOwner)?.dataUsedMB).toBe(9619);
  });
  it('does not replay successful normal monthly targets when only a master monthly step is replayed', async () => {
    const f = fixture();
    f.ctx.scope = { mode: 'retry', identifiers: [storedMember, storedOwner] };
    f.ctx.jobs = ['monthlyUsage'];
    f.ctx.replaySteps = ['masterUsage'];
    f.route((url, params) =>
      url.endsWith('quickSearch')
        ? page([
            params.keySearch === master
              ? sim(master, { sog: sog(null) })
              : sim(),
          ])
        : url.endsWith('searchSanLuongThueBao')
          ? [{ msisdn: Number(master), dataUsed: 9619, totalData: 307200 }]
          : { dataUseInMonth: 18673973, limitDataUsage: 307200 },
    );
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(f.monthly.get(storedOwner)?.dataUsedMB).toBe(9619);
    expect(f.monthly.has(storedMember)).toBe(false);
    expect(f.requests.some((r) => r.url.includes('detail-plan'))).toBe(false);
  });

  it('keeps batch issue identities bounded while retaining every retry msisdn', async () => {
    const f = fixture();
    const phones = Array.from(
      { length: 25 },
      (_, i) => `84138822${String(i).padStart(4, '0')}`,
    );
    f.route((url) => {
      if (url.endsWith('quickSearch'))
        return page(phones.map((phone) => sim(phone, { usagedData: null })));
      throw new Error('upstream unavailable');
    });
    await f.worker.executeStep('sims', f.ctx);
    const issue = f.issues.find((i) => i.operation === 'get-data-used');
    expect(issue.target.key.length).toBeLessThanOrEqual(256);
    expect(issue.target.msisdns).toEqual(phones);
  });
  it('retries a failed parent refresh with monthly intent without refreshing the successful selected member again', async () => {
    const f = fixture();
    f.ctx.jobs = ['monthlyUsage'];
    f.ctx.scope = { mode: 'selected', identifiers: [storedMember] };
    f.route((url, params) => {
      if (url.endsWith('quickSearch')) {
        if (params.keySearch === master) throw new Error('parent unavailable');
        return page([sim()]);
      }
      return { dataUseInMonth: 18673973, limitDataUsage: 307200 };
    });
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(f.monthly.has(storedOwner)).toBe(false);
    const failedParent = f.issues.find(
      (i) => i.operation === 'resolve-identifier' && i.target.key === master,
    );
    const offset = f.requests.length;
    f.ctx.runId = 'retry-run';
    f.ctx.scope = { mode: 'retry', identifiers: [storedMember] };
    f.ctx.retryTargets = [
      {
        stepId: 'sims',
        operation: failedParent.operation,
        target: failedParent.target,
        code: failedParent.code,
      },
    ];
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim(master, { sog: sog(null) })])
        : [{ msisdn: Number(master), dataUsed: 9619, totalData: 307200 }],
    );
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(f.monthly.get(storedOwner)?.dataUsedMB).toBe(9619);
    expect(
      f.requests
        .slice(offset)
        .filter((r) => r.url.endsWith('quickSearch'))
        .map((r) => r.params.keySearch),
    ).toEqual([master]);
  });
  it('uses newly verified member and parent monthly sources when retrying an initial SIM usage dependency failure', async () => {
    const f = fixture();
    f.ctx.jobs = ['monthlyUsage'];
    f.ctx.scope = { mode: 'selected', identifiers: [storedMember] };
    f.route((url) =>
      url.endsWith('quickSearch')
        ? page([sim(member, { usagedData: null })])
        : [],
    );
    await f.worker.executeStep('sims', f.ctx);
    expect(f.rows.size).toBe(0);
    f.ctx.runId = 'retry-run';
    f.ctx.scope = { mode: 'retry' };
    f.ctx.retryTargets = [
      {
        stepId: 'sims',
        operation: 'validate-usage',
        code: 'DATA_MISSING',
        target: { kind: 'sim', key: member },
      },
    ];
    f.route((url, params) =>
      url.endsWith('quickSearch')
        ? page([
            params.keySearch === master
              ? sim(master, { sog: sog(null) })
              : sim(),
          ])
        : url.endsWith('searchSanLuongThueBao')
          ? [{ msisdn: Number(master), dataUsed: 9619, totalData: 307200 }]
          : { dataUseInMonth: 18673973, limitDataUsage: 307200 },
    );
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(f.monthly.get(storedOwner)?.dataUsedMB).toBe(9619);
    expect(f.monthly.get(storedMember)?.dataUsedMB).toBe(17.81);
  });
  it('updates the existing canonical provider SIM UUID and links history and monthly data without an alias duplicate', async () => {
    const f = fixture();
    f.ctx.jobs = ['monthlyUsage'];
    f.ctx.scope = { mode: 'selected', identifiers: [memberInput] };
    f.rows.set(member, {
      id: 'original-uuid',
      accountId: 'account-1',
      phoneNumber: member,
      status: 3,
      note: 'manual note',
      usedMB: 125,
      sogMaster: null,
      simCodeLabel: 'KEEP',
    });
    f.route((url, params) =>
      url.endsWith('quickSearch')
        ? page([
            params.keySearch === master
              ? sim(master, { sog: sog(null), imsi: '452020123456780' })
              : sim(),
          ])
        : url.endsWith('searchSanLuongThueBao')
          ? [{ msisdn: Number(master), dataUsed: 9619, totalData: 307200 }]
          : { dataUseInMonth: 18673973, limitDataUsage: 307200 },
    );
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(f.rows.get(member)).toMatchObject({
      id: 'original-uuid',
      note: 'manual note',
      simCodeLabel: 'KEEP',
      status: 3,
      usedMB: 17.81,
      sogMaster: master,
    });
    expect(f.rows.has(memberInput)).toBe(false);
    expect([...f.rows.keys()]).toEqual([member, master]);
    expect(f.history.get('original-uuid')).toMatchObject({
      simId: 'original-uuid',
      usedMB: 17.81,
      month: '2026-11',
    });
    expect(f.monthly.get(member)).toMatchObject({
      dataUsedMB: 17.81,
      totalData: 307200,
    });
    expect(f.monthly.get(master)).toMatchObject({
      dataUsedMB: 9619,
      totalData: 307200,
    });
    expect(f.monthly.has(memberInput)).toBe(false);
  });
  it('preserves an existing zero-prefix alias and its UUID instead of creating a second provider identity', async () => {
    const f = fixture();
    f.ctx.jobs = ['monthlyUsage'];
    f.ctx.scope = { mode: 'selected', identifiers: [member] };
    f.rows.set(memberInput, {
      id: 'old-alias-uuid',
      accountId: 'account-1',
      phoneNumber: memberInput,
      status: 3,
      note: 'alias note',
      usedMB: 10,
    });
    f.route((url, params) =>
      url.endsWith('quickSearch')
        ? page([
            params.keySearch === master
              ? sim(master, { sog: sog(null), imsi: '452020123456780' })
              : sim(),
          ])
        : url.endsWith('searchSanLuongThueBao')
          ? [{ msisdn: Number(master), dataUsed: 9619, totalData: 307200 }]
          : { dataUseInMonth: 18673973, limitDataUsage: 307200 },
    );
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(f.rows.get(memberInput)).toMatchObject({
      id: 'old-alias-uuid',
      status: 3,
      note: 'alias note',
      usedMB: 17.81,
    });
    expect(f.rows.has(member)).toBe(false);
    expect(f.history.get('old-alias-uuid')?.usedMB).toBe(17.81);
    expect(f.monthly.get(memberInput)?.dataUsedMB).toBe(17.81);
    expect(f.monthly.has(member)).toBe(false);
  });
  it('retries a selected full-IMSI dependency using its newly resolved member and parent monthly identities', async () => {
    const f = fixture();
    const imsi = '452020123456789';
    f.ctx.jobs = ['monthlyUsage'];
    f.ctx.scope = { mode: 'retry', identifiers: [imsi] };
    f.ctx.replaySteps = ['sims'];
    f.ctx.retryTargets = [
      {
        stepId: 'sims',
        operation: 'quickSearch',
        code: 'UPSTREAM_UNAVAILABLE',
        target: {
          kind: 'page',
          key: `quickSearch:${imsi}:0`,
          page: 0,
          identifiers: [imsi],
        },
      },
    ];
    f.route((url, params) =>
      url.endsWith('quickSearch')
        ? page([
            params.keySearch === master
              ? sim(master, { sog: sog(null), imsi: '452020123456780' })
              : sim(),
          ])
        : url.endsWith('searchSanLuongThueBao')
          ? [{ msisdn: Number(master), dataUsed: 9619, totalData: 307200 }]
          : { dataUseInMonth: 18673973, limitDataUsage: 307200 },
    );
    await steps(f, ['sims', 'masterUsage', 'simUsage']);
    expect(
      f.requests
        .filter((r) => r.url.endsWith('quickSearch'))
        .map((r) => r.params.keySearch),
    ).toEqual([imsi, master]);
    expect(f.monthly.get(member)?.dataUsedMB).toBe(17.81);
    expect(f.monthly.get(master)?.dataUsedMB).toBe(9619);
  });
  it('retries a failed master aggregate from its tenant-owned code even without refreshed SIM targets', async () => {
    const f = fixture();
    f.rows.set(member, {
      id: 'member-uuid',
      accountId: 'account-1',
      phoneNumber: member,
      status: 3,
      usedMB: 10,
      masterSimCode: 'CODE',
    });
    f.masterRows.set('master-uuid', {
      id: 'master-uuid',
      accountId: 'account-1',
      code: 'CODE',
      usedMB: 125,
    });
    f.masterRows.set('other-master', {
      id: 'other-master',
      accountId: 'account-2',
      code: 'CODE',
      usedMB: 900,
    });
    f.route(() => page([sim()]));
    await f.worker.executeStep('sims', f.ctx);
    const aggregate = f.prisma.sim.aggregate;
    f.prisma.sim.aggregate = async () => {
      throw new Error('temporary database failure');
    };
    await f.worker.executeStep('finalize', f.ctx);
    expect(f.masterRows.get('master-uuid').usedMB).toBe(125);
    const failure = f.issues.find(
      (issue) => issue.operation === 'aggregate-master',
    );
    expect(failure.target).toEqual({ kind: 'group', key: 'CODE' });
    f.prisma.sim.aggregate = aggregate;
    f.ctx.runId = 'retry-finalize';
    f.ctx.scope = { mode: 'retry' };
    f.ctx.retryTargets = [
      {
        stepId: 'finalize',
        operation: 'aggregate-master',
        code: 'PERSISTENCE_ERROR',
        target: failure.target,
      },
    ];
    const offset = f.requests.length;
    await steps(f, ['sims', 'finalize']);
    expect(f.requests.slice(offset)).toEqual([]);
    expect(f.masterRows.get('master-uuid').usedMB).toBe(17.81);
    expect(f.masterRows.get('other-master').usedMB).toBe(900);
  });
});

describe('member progress and upstream validation detail', () => {
  it('sums each group total once across pages and multiple groups', async () => {
    const f = fixture();
    const other = '841388000002';
    f.route((url, params) => {
      if (url.endsWith('/quickSearch'))
        return page([
          sim(member),
          sim(master, {
            sog: JSON.stringify([
              { id: 'g2', ten_goi: 'Other', msisdn_chu_nhom: null },
            ]),
          }),
        ]);
      if (url.endsWith('/memberOfGr'))
        return params.id === 'g1'
          ? page(
              [{ msisdn: Number(params.page === 0 ? member : other) }],
              params.page,
              2,
            )
          : page([{ msisdn: Number(member) }]);
      return page([]);
    });
    await steps(f, ['sims', 'members']);
    expect(f.members).toHaveLength(3);
    expect(
      f.progress
        .filter((p) => p.step === 'members' && p.total !== undefined)
        .map((p) => p.total),
    ).toEqual([2, 2, 3]);
  });
  it.each([
    [null, 307200, ['dataUseInMonth']],
    [18673973, null, ['limitDataUsage']],
    [null, null, ['dataUseInMonth', 'limitDataUsage']],
  ])(
    'names the invalid detail-plan fields without changing prior monthly data (%s, %s)',
    async (used, quota, fields) => {
      const f = fixture();
      f.ctx.jobs = ['monthlyUsage'];
      f.monthly.set(storedMember, { dataUsedMB: 13.5, totalData: 307200 });
      f.route((url) =>
        url.endsWith('/quickSearch')
          ? page([sim(member)])
          : url.includes('/detail-plan/')
            ? { dataUseInMonth: used, limitDataUsage: quota }
            : page([]),
      );
      await steps(f, ['sims', 'simUsage']);
      const failure = f.issues.find((i) => i.operation === 'validate-monthly');
      expect(failure.message).toContain('detail-plan');
      for (const field of fields) expect(failure.message).toContain(field);
      expect(f.monthly.get(storedMember)).toEqual({
        dataUsedMB: 13.5,
        totalData: 307200,
      });
    },
  );
});
