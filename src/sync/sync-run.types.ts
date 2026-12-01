export type SyncJob = 'ratingPlans' | 'groupSims' | 'sims' | 'monthlyUsage';
export type SyncStepId =
  | 'ratingPlans'
  | 'groupSims'
  | 'sims'
  | 'members'
  | 'masterUsage'
  | 'simUsage'
  | 'finalize';
export type RunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'interrupted';
export type StepState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'skipped';
export interface SyncScope {
  mode: 'all' | 'selected' | 'retry';
  identifiers?: string[];
  sourceRunId?: string;
  targetCount?: number;
}
export interface StartSyncInput {
  jobs?: SyncJob[];
  scope?: SyncScope;
}
export interface SyncTarget {
  kind: 'sim' | 'identifier' | 'group' | 'page' | 'step';
  key: string;
  identifiers?: string[];
  msisdns?: string[];
  groupId?: string;
  endpoint?: string;
  page?: number;
}
export interface SyncStepView {
  id: SyncStepId;
  title: string;
  state: StepState;
  processed: number;
  saved: number;
  failed: number;
  skipped: number;
  total: number | null;
  progress: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface SyncIssueView {
  id: string;
  runId: string;
  stepId: SyncStepId;
  operation: string;
  target: SyncTarget;
  code: string;
  message: string;
  httpStatus: number | null;
  attempt: number;
  maxAttempts: number;
  status: 'retrying' | 'recovered' | 'failed' | 'blocked';
  retryable: boolean;
  retryAt: string | null;
  firstOccurredAt: string;
  lastOccurredAt: string;
  resolvedAt: string | null;
}
export interface RetryTarget {
  stepId: SyncStepId;
  operation: string;
  target: SyncTarget;
  code: string;
}
export interface RetryPlan {
  canRetry: boolean;
  jobs: SyncJob[];
  scope: SyncScope;
  targetCount: number;
  replaySteps: SyncStepId[];
  reasons: string[];
  month: string;
  blockedReasons: string[];
}
export interface SyncRunView {
  id: string;
  source: 'manual' | 'cron' | 'retry';
  status: RunStatus;
  jobs: SyncJob[];
  scope: SyncScope;
  month: string;
  steps: SyncStepView[];
  progressPercent: number;
  revision: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  retryOfRunId: string | null;
  processed: number;
  saved: number;
  failed: number;
  skipped: number;
  issueCount: number;
  issues: SyncIssueView[];
  retryPlan?: RetryPlan;
}
export type SyncRunEvent =
  | { type: 'sync-run'; run: SyncRunView | null }
  | { type: 'sync-issue'; run: SyncRunView; issue: SyncIssueView };
export type AttemptResult<T> = { ok: true; value: T } | { ok: false };
export interface SyncExecutionContext {
  accountId: string;
  runId: string;
  month: string;
  jobs: SyncJob[];
  scope: SyncScope;
  retryTargets?: RetryTarget[];
  replaySteps?: SyncStepId[];
  attempt<T>(
    step: SyncStepId,
    operation: string,
    target: SyncTarget,
    work: () => Promise<T>,
    options?: { kind?: 'http' | 'db'; count?: number; monthly?: boolean },
  ): Promise<AttemptResult<T>>;
  advance(
    step: SyncStepId,
    change: {
      processed?: number;
      saved?: number;
      skipped?: number;
      total?: number;
      progress?: string;
    },
  ): Promise<void>;
  issue(
    step: SyncStepId,
    operation: string,
    target: SyncTarget,
    code: string,
    message: string,
    count?: number,
  ): Promise<void>;
  isMonthCurrent(): boolean;
}
