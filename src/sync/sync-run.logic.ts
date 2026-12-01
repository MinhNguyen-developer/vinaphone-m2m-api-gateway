import type {
  RetryPlan,
  RetryTarget,
  SyncJob,
  SyncRunView,
  SyncStepId,
  SyncStepView,
} from './sync-run.types';

export const ALL_SYNC_JOBS: SyncJob[] = [
  'ratingPlans',
  'groupSims',
  'sims',
  'monthlyUsage',
];
export const STEP_TITLES: Record<SyncStepId, string> = {
  ratingPlans: 'Gói cước',
  groupSims: 'Nhóm thuê bao',
  sims: 'SIM',
  members: 'Thành viên nhóm',
  masterUsage: 'Dung lượng SIM chủ',
  simUsage: 'Dung lượng tháng SIM thường',
  finalize: 'Cảnh báo và tổng hợp',
};
export function buildSyncPlan(
  input: SyncJob[] = ALL_SYNC_JOBS,
): SyncStepView[] {
  const jobs = new Set(input);
  if (jobs.has('monthlyUsage')) jobs.add('sims');
  if (jobs.has('sims')) jobs.add('ratingPlans');
  return (Object.keys(STEP_TITLES) as SyncStepId[])
    .filter((id) =>
      id === 'ratingPlans'
        ? jobs.has('ratingPlans')
        : id === 'groupSims'
          ? jobs.has('groupSims')
          : ['sims', 'members', 'finalize'].includes(id)
            ? jobs.has('sims')
            : jobs.has('monthlyUsage'),
    )
    .map((id) => ({
      id,
      title: STEP_TITLES[id],
      state: 'queued',
      processed: 0,
      saved: 0,
      failed: 0,
      skipped: 0,
      total: null,
      progress: 'Đang chờ',
      startedAt: null,
      finishedAt: null,
    }));
}
export function normalizeIdentifier(value: string): string {
  const raw = value.trim().replace(/^\+/, '');
  return /^0\d{9,10}$/.test(raw) ? `84${raw.slice(1)}` : raw;
}
export function matchesIdentifier(
  sim: { msisdn?: unknown; imsi?: unknown },
  value: string,
): boolean {
  const key = normalizeIdentifier(value);
  return (
    normalizeIdentifier(
      typeof sim.msisdn === 'string' || typeof sim.msisdn === 'number'
        ? String(sim.msisdn)
        : '',
    ) === key ||
    (typeof sim.imsi === 'string' || typeof sim.imsi === 'number'
      ? String(sim.imsi)
      : '') === key
  );
}
export function syncMonth(date = new Date()): string {
  return new Date(date.getTime() + 7 * 3600000).toISOString().slice(0, 7);
}
export function safeMessage(value: unknown): string {
  const text =
    typeof value === 'string'
      ? value
      : value instanceof Error
        ? value.message
        : 'Đồng bộ gặp lỗi.';
  return text
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]')
    .replace(
      /((?:password|secret|api[_-]?key|access[_-]?token|id[_-]?token|refresh[_-]?token|token|authorization)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
      '$1[redacted]',
    )
    .slice(0, 1000);
}
export function classifySyncError(
  error: unknown,
  kind: 'http' | 'db' = 'http',
) {
  const e = error as {
    code?: string;
    status?: number;
    message?: string;
    response?: { status?: number; headers?: Record<string, unknown> };
  };
  const status = e?.response?.status ?? e?.status ?? null;
  const db = kind === 'db' || /^P\d{4}$/.test(e?.code ?? '');
  const temporaryDB = [
    'P1001',
    'P1002',
    'P1008',
    'P1017',
    'P2024',
    'P2034',
    '40001',
    '40P01',
    '57P01',
    'ECONNRESET',
    'ECONNREFUSED',
  ].includes(e?.code ?? '');
  const retryable = db
    ? temporaryDB
    : status === null || status === 429 || (status >= 500 && status <= 599);
  const code = db
    ? 'PERSISTENCE_ERROR'
    : status === 401
      ? 'TOKEN_EXPIRED'
      : status === 429
        ? 'RATE_LIMITED'
        : status === 403
          ? 'UPSTREAM_FORBIDDEN'
          : status === 404
            ? 'NOT_FOUND'
            : status !== null && status < 500
              ? 'INVALID_REQUEST'
              : 'UPSTREAM_UNAVAILABLE';
  const retryHeader = e?.response?.headers?.['retry-after'];
  let retryAfterMs = 0;
  if (typeof retryHeader === 'string' || typeof retryHeader === 'number') {
    const seconds = Number(retryHeader);
    retryAfterMs = Number.isFinite(seconds)
      ? Math.max(0, seconds * 1000)
      : Math.max(0, Date.parse(String(retryHeader)) - Date.now());
    if (!Number.isFinite(retryAfterMs)) retryAfterMs = 0;
  }
  return {
    code,
    status,
    retryable,
    retryAfterMs,
    message: safeMessage(e?.message ?? 'Đồng bộ gặp lỗi.'),
    fatal:
      status === 401 ||
      (db &&
        ['P1001', 'P1002', 'P1017', 'P2021', 'P2022'].includes(e?.code ?? '')),
  };
}
export function jobForStep(step: SyncStepId): SyncJob {
  return step === 'ratingPlans'
    ? 'ratingPlans'
    : step === 'groupSims'
      ? 'groupSims'
      : step === 'masterUsage' || step === 'simUsage'
        ? 'monthlyUsage'
        : 'sims';
}
export function makeRetryPlan(
  run: SyncRunView,
  targets: RetryTarget[],
  month = syncMonth(),
): RetryPlan {
  const blockedReasons: string[] = [];
  const reasons: string[] = [];
  const replay = new Set<SyncStepId>();
  const jobs = new Set<SyncJob>();
  const oldMonth = run.month !== month;
  const usable = targets.filter(
    (t) =>
      ![
        'INVALID_INPUT',
        'AMBIGUOUS_IDENTIFIER',
        'IDENTIFIER_AMBIGUOUS',
      ].includes(t.code) &&
      (!oldMonth || !['masterUsage', 'simUsage'].includes(t.stepId)),
  );
  if (oldMonth && run.jobs.includes('monthlyUsage'))
    blockedReasons.push(
      `Không thể lấy lại dung lượng tháng ${run.month}; lượt mới chỉ có dữ liệu tháng ${month}.`,
    );
  for (const target of usable) {
    jobs.add(jobForStep(target.stepId));
    if (['page', 'step'].includes(target.target.kind))
      replay.add(target.stepId);
  }
  if (
    !oldMonth &&
    run.jobs.includes('monthlyUsage') &&
    usable.some((t) => ['sims', 'members'].includes(t.stepId))
  )
    jobs.add('monthlyUsage');
  if (run.status === 'interrupted')
    for (const step of run.steps)
      if (step.state !== 'completed') {
        if (oldMonth && ['masterUsage', 'simUsage'].includes(step.id)) continue;
        replay.add(step.id);
        jobs.add(jobForStep(step.id));
      }
  if (replay.size)
    reasons.push(
      'Chạy lại các bước chưa hoàn tất trong phạm vi gốc; một số bản ghi đã lưu có thể được cập nhật lại từ nguồn mới.',
    );
  if (oldMonth && jobs.has('sims'))
    reasons.push(
      `Lịch sử dung lượng mới của bước SIM thuộc tháng ${month}, không thay đổi lịch sử tháng cũ.`,
    );
  if (['queued', 'running'].includes(run.status))
    blockedReasons.push('Lượt này vẫn đang chạy.');
  const canRetry = jobs.size > 0 && !['queued', 'running'].includes(run.status);
  if (!jobs.size) blockedReasons.push('Không có phần lỗi phù hợp để thử lại.');
  return {
    canRetry,
    jobs: [...jobs],
    scope: { mode: 'retry', sourceRunId: run.id, targetCount: usable.length },
    targetCount: usable.length,
    replaySteps: [...replay],
    reasons,
    month,
    blockedReasons,
  };
}
