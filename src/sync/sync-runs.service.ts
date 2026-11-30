import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { Subject, filter, map } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { AuthService } from '../auth/auth.service';
import { SyncWorkerService } from './sync-worker.service';
import { SyncService, type SyncJobName } from './sync.service';
import { syncAccountLocks } from './sync-lock';
import {
  ALL_SYNC_JOBS,
  buildSyncPlan,
  classifySyncError,
  jobForStep,
  makeRetryPlan,
  normalizeIdentifier,
  safeMessage,
  syncMonth,
} from './sync-run.logic';
import type { Prisma, SyncRun, SyncRunIssue } from '../generated/prisma';
import type {
  AttemptResult,
  RetryTarget,
  StartSyncInput,
  SyncExecutionContext,
  SyncIssueView,
  SyncJob,
  SyncRunEvent,
  SyncRunView,
  SyncScope,
  SyncStepId,
  SyncStepView,
  SyncTarget,
} from './sync-run.types';

type Query = {
  retryOfRunId?: string;
  page?: number;
  pageSize?: number;
  status?: string;
  source?: string;
  from?: string;
  to?: string;
  job?: SyncJob;
  stepId?: SyncStepId;
};
type Active = {
  accountId: string;
  run: SyncRunView;
  issues: Map<string, SyncIssueView>;
  allKeys: Set<string>;
  counts: Map<string, { step: SyncStepId; count: number; skipped: boolean }>;
  writes: Promise<boolean>;
  lastFlush: number;
  lastEmit: number;
  lastLog: number;
  dbBlocked: boolean;
  authBlocked: boolean;
};
const asJson = (value: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const terminal = (status: string) => !['queued', 'running'].includes(status);
const legacyJob = (step: SyncStepId): SyncJobName =>
  (
    ({
      ratingPlans: 'syncRatingPlans',
      groupSims: 'syncGroupSims',
      sims: 'syncSims',
      monthlyUsage: 'syncMonthlyUsage',
    }) as const
  )[jobForStep(step)];

@Injectable()
export class SyncRunsService implements OnModuleInit {
  private readonly logger = new Logger(SyncRunsService.name);
  private readonly updates = new Subject<{
    accountId: string;
    event: SyncRunEvent;
  }>();
  private readonly active = new Map<string, Active>();
  private readonly cooldowns = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly worker: SyncWorkerService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    @Optional() private readonly legacy?: SyncService,
  ) {}

  async onModuleInit() {
    // One API instance: previously running rows belong to a process that is gone.
    try {
      const accounts = await this.prisma.account.findMany({
        select: { id: true },
      });
      for (const account of accounts) {
        await runWithTenant(account.id, async () => {
          const stale = await this.prisma.syncRun.findMany({
            where: { status: { in: ['queued', 'running'] } },
          });
          for (const row of stale) {
            const run = this.hydrate(row);
            const finishedAt = new Date();
            const steps = run.steps.map((step): SyncStepView => {
              if (!['queued', 'running'].includes(step.state)) return step;
              return {
                ...step,
                state: step.state === 'running' ? 'failed' : 'skipped',
                progress: 'Lượt đồng bộ bị gián đoạn khi API khởi động lại.',
                finishedAt: finishedAt.toISOString(),
              };
            });
            await this.prisma.syncRun.updateMany({
              where: {
                id: row.id,
                revision: row.revision,
                status: { in: ['queued', 'running'] },
              },
              data: {
                status: 'interrupted',
                revision: { increment: 1 },
                finishedAt,
                details: asJson({
                  steps,
                  progressPercent: 100,
                  issueCount: run.issueCount,
                }),
              },
            });
          }
        });
      }
    } catch (error) {
      this.logger.error({
        operation: 'restore-runs',
        message: safeMessage(error),
      });
    }
  }

  watch(accountId: string) {
    return this.updates.asObservable().pipe(
      filter((value) => value.accountId === accountId),
      map((value) => value.event),
    );
  }

  async start(accountId: string, input: StartSyncInput = {}) {
    const jobs = input.jobs ?? ALL_SYNC_JOBS;
    if (
      !Array.isArray(jobs) ||
      !jobs.length ||
      jobs.some((job) => !ALL_SYNC_JOBS.includes(job))
    )
      throw new BadRequestException('Danh sách tác vụ không hợp lệ.');
    const raw = input.scope ?? { mode: 'all' };
    if (!['all', 'selected'].includes(raw.mode))
      throw new BadRequestException('Phạm vi đồng bộ không hợp lệ.');
    const identifiers = [
      ...new Set(
        (raw.identifiers ?? []).map((value) =>
          typeof value === 'string' ? normalizeIdentifier(value) : '',
        ),
      ),
    ];
    if (
      raw.mode === 'selected' &&
      (!identifiers.length ||
        identifiers.length > 100 ||
        identifiers.some((value) => !/^\d{10,15}$/.test(value)))
    )
      throw new BadRequestException('Chọn từ 1 đến 100 SĐT/IMSI hợp lệ.');
    if (raw.mode === 'all' && identifiers.length)
      throw new BadRequestException('Định danh SIM cần phạm vi được chọn.');
    const scope: SyncScope =
      raw.mode === 'all' ? { mode: 'all' } : { mode: 'selected', identifiers };
    return this.launch(
      accountId,
      { jobs: [...new Set(jobs)], scope },
      'manual',
    );
  }

  async startEligibleAccounts() {
    for (const accountId of await this.auth.getEligibleAccountIds()) {
      try {
        const accepted = await this.launch(
          accountId,
          {
            jobs: ['ratingPlans', 'groupSims', 'sims'],
            scope: { mode: 'all' },
          },
          'cron',
        );
        await new Promise<void>((resolve) => {
          const subscription = this.watch(accountId).subscribe((event) => {
            if (
              event.run?.id === accepted.runId &&
              terminal(event.run.status)
            ) {
              subscription.unsubscribe();
              resolve();
            }
          });
          if (!this.active.has(accountId)) {
            subscription.unsubscribe();
            resolve();
          }
        });
      } catch (error) {
        this.logger.warn({
          accountId,
          operation: 'cron-admission',
          message: safeMessage(error),
        });
      }
    }
  }

  private async launch(
    accountId: string,
    input: Required<StartSyncInput>,
    source: 'manual' | 'cron' | 'retry',
    retryOfRunId: string | null = null,
    retryTargets: RetryTarget[] = [],
    replaySteps: SyncStepId[] = [],
  ) {
    if (syncAccountLocks.has(accountId))
      throw new ConflictException('Tài khoản đang có một lượt đồng bộ.');
    syncAccountLocks.add(accountId);
    let accepted = false;
    try {
      return await runWithTenant(accountId, async () => {
        if (!(await this.auth.getValidVinaphoneToken(accountId)))
          throw new UnauthorizedException(
            'Token Vinaphone hết hạn; hãy đăng nhập lại.',
          );
        const cooldown = await this.prisma.syncRunIssue.findFirst({
          where: { code: 'RATE_LIMITED', retryAt: { gt: new Date() } },
          orderBy: { retryAt: 'desc' },
          select: { retryAt: true },
        });
        const until = Math.max(
          this.cooldowns.get(accountId) ?? 0,
          cooldown?.retryAt?.getTime() ?? 0,
        );
        if (until > Date.now())
          throw new HttpException(
            {
              message:
                'Vinaphone đang giới hạn request; thử lại sau thời gian chờ.',
              retryAt: new Date(until).toISOString(),
            },
            429,
          );
        const now = new Date().toISOString();
        const run: SyncRunView = {
          id: randomUUID(),
          source,
          status: 'queued',
          jobs: input.jobs,
          scope: input.scope,
          month: syncMonth(),
          steps: buildSyncPlan(input.jobs),
          progressPercent: 0,
          revision: 1,
          createdAt: now,
          startedAt: null,
          finishedAt: null,
          retryOfRunId,
          processed: 0,
          saved: 0,
          failed: 0,
          skipped: 0,
          issueCount: 0,
          issues: [],
        };
        await this.prisma.syncRun.create({
          data: {
            id: run.id,
            accountId,
            source,
            status: run.status,
            jobs: asJson(run.jobs),
            scope: asJson(run.scope),
            month: run.month,
            details: asJson({ steps: run.steps, issueCount: 0 }),
            revision: run.revision,
            retryOfRunId,
            createdAt: new Date(now),
          },
        });
        const active: Active = {
          accountId,
          run,
          issues: new Map(),
          allKeys: new Set(),
          counts: new Map(),
          writes: Promise.resolve(true),
          lastFlush: 0,
          lastEmit: 0,
          lastLog: 0,
          dbBlocked: false,
          authBlocked: false,
        };
        this.active.set(accountId, active);
        accepted = true;
        this.emit(active);
        setImmediate(() => {
          void runWithTenant(accountId, () =>
            this.execute(active, retryTargets, replaySteps),
          );
        });
        return { runId: run.id, run: this.view(run) };
      });
    } finally {
      if (!accepted) syncAccountLocks.delete(accountId);
    }
  }

  private async execute(
    active: Active,
    retryTargets: RetryTarget[],
    replaySteps: SyncStepId[],
  ) {
    const run = active.run;
    const ctx: SyncExecutionContext = {
      accountId: active.accountId,
      runId: run.id,
      month: run.month,
      jobs: run.jobs,
      scope: run.scope,
      retryTargets,
      replaySteps,
      isMonthCurrent: () => syncMonth() === run.month,
      attempt: (step, operation, target, work, options) =>
        this.attempt(active, step, operation, target, work, options),
      advance: async (step, change) => {
        const current = run.steps.find((s) => s.id === step)!;
        for (const key of ['processed', 'saved', 'skipped'] as const)
          current[key] += Math.max(0, change[key] ?? 0);
        if (change.total !== undefined)
          current.total = Math.max(0, change.total);
        if (change.progress) current.progress = change.progress;
        this.recount(active);
        if (
          Date.now() - active.lastLog >= 1000 &&
          (change.saved || change.progress)
        ) {
          active.lastLog = Date.now();
          this.log(active, 'progress', step);
        }
        await this.persist(active, false);
        this.emit(active, false);
      },
      issue: (step, operation, target, code, message, count = 1) =>
        this.recordIssue(
          active,
          step,
          operation,
          target,
          { code, message, status: null, retryable: false },
          'failed',
          1,
          count,
        ),
    };
    try {
      run.status = 'running';
      run.startedAt = new Date().toISOString();
      this.log(active, 'run-start');
      await this.persist(active, true);
      this.emit(active);
      for (const step of run.steps) {
        step.state = 'running';
        step.startedAt = new Date().toISOString();
        step.progress = `Đang đồng bộ ${step.title.toLowerCase()}...`;
        this.recount(active);
        this.log(active, 'step-start', step.id);
        await this.persist(active, true);
        this.emit(active);
        await this.publishLegacy(active, step, 'running');
        try {
          if (active.dbBlocked)
            await ctx.issue(
              step.id,
              'dependency',
              { kind: 'step', key: step.id },
              'PERSISTENCE_ERROR',
              'Không thể ghi DB an toàn sau retry.',
            );
          else if (active.authBlocked)
            await ctx.issue(
              step.id,
              'dependency',
              { kind: 'step', key: step.id },
              'TOKEN_EXPIRED',
              'Token Vinaphone đã hết hạn.',
            );
          else await this.worker.executeStep(step.id, ctx);
        } catch (error) {
          const classified = classifySyncError(error, 'db');
          await this.recordIssue(
            active,
            step.id,
            'step',
            { kind: 'step', key: step.id },
            classified,
            'failed',
            1,
            1,
          );
          if (classified.fatal && classified.code === 'PERSISTENCE_ERROR')
            active.dbBlocked = true;
        }
        step.finishedAt = new Date().toISOString();
        step.state = step.failed
          ? step.saved
            ? 'partial'
            : 'failed'
          : step.skipped
            ? step.saved
              ? 'partial'
              : 'skipped'
            : 'completed';
        step.progress = `${step.title}: đã lưu ${step.saved}, lỗi ${step.failed}, bỏ qua ${step.skipped}.`;
        this.recount(active);
        this.log(active, 'step-finish', step.id);
        await this.persist(active, true);
        this.emit(active);
        await this.publishLegacy(
          active,
          step,
          step.state === 'completed' ? 'completed' : 'failed',
        );
      }
      const hasFailure = run.steps.some((step) =>
        ['failed', 'partial', 'skipped'].includes(step.state),
      );
      const requestedSaved = run.steps
        .filter((step) => run.jobs.includes(jobForStep(step.id)))
        .reduce((sum, step) => sum + step.saved, 0);
      run.status = hasFailure
        ? requestedSaved
          ? 'partial'
          : 'failed'
        : 'completed';
    } catch (error) {
      this.logger.error({
        runId: run.id,
        accountId: active.accountId,
        operation: 'run',
        message: safeMessage(error),
      });
      run.status = run.saved ? 'partial' : 'failed';
    } finally {
      for (const step of run.steps)
        if (['queued', 'running'].includes(step.state)) {
          step.state = 'skipped';
          step.skipped++;
          step.progress = 'Không thể thực hiện do lỗi phụ thuộc.';
          step.finishedAt = new Date().toISOString();
        }
      run.finishedAt = new Date().toISOString();
      run.progressPercent = 100;
      this.recount(active);
      await this.persist(active, true);
      this.log(active, 'run-finish');
      this.worker.release(run.id);
      this.active.delete(active.accountId);
      syncAccountLocks.delete(active.accountId);
      this.emit(active);
    }
  }

  private async attempt<T>(
    active: Active,
    step: SyncStepId,
    operation: string,
    target: SyncTarget,
    work: () => Promise<T>,
    options: { kind?: 'http' | 'db'; count?: number; monthly?: boolean } = {},
  ): Promise<AttemptResult<T>> {
    const kind = options.kind ?? 'http';
    const count = options.count ?? 1;
    const blocked = async (attempt: number): Promise<boolean> => {
      if (options.monthly && syncMonth() !== active.run.month) {
        await this.recordIssue(
          active,
          step,
          operation,
          target,
          {
            code: 'MONTH_CHANGED',
            message: 'Tháng dữ liệu đã thay đổi; giữ nguyên dữ liệu cũ.',
            status: null,
            retryable: false,
          },
          'blocked',
          attempt,
          count,
        );
        return true;
      }
      if ((kind === 'http' && active.authBlocked) || active.dbBlocked) {
        await this.recordIssue(
          active,
          step,
          operation,
          target,
          {
            code: active.authBlocked ? 'TOKEN_EXPIRED' : 'PERSISTENCE_ERROR',
            message: 'Tác vụ bị chặn bởi lỗi phụ thuộc.',
            status: null,
            retryable: false,
          },
          'blocked',
          attempt,
          count,
        );
        return true;
      }
      return false;
    };
    let waited = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (await blocked(attempt)) return { ok: false };
      const cooldown =
        kind === 'http'
          ? Math.max(
              0,
              (this.cooldowns.get(active.accountId) ?? 0) - Date.now(),
            )
          : 0;
      if (cooldown > 60000 - waited) {
        await this.recordIssue(
          active,
          step,
          operation,
          target,
          {
            code: 'RATE_LIMITED',
            message: 'Đang chờ Vinaphone cho phép request trở lại.',
            status: 429,
            retryable: true,
          },
          'blocked',
          attempt,
          count,
          new Date(Date.now() + cooldown).toISOString(),
        );
        return { ok: false };
      }
      if (cooldown > 0) {
        await this.pause(cooldown);
        waited += cooldown;
        if (await blocked(attempt)) return { ok: false };
      }
      try {
        const value = await work();
        const key = this.issueKey(step, operation, target);
        const prior = active.issues.get(key);
        if (prior)
          await this.recordIssue(
            active,
            step,
            operation,
            target,
            {
              code: prior.code,
              message: 'Đã thử lại thành công.',
              status: prior.httpStatus,
              retryable: prior.retryable,
            },
            'recovered',
            attempt,
            0,
          );
        return { ok: true, value };
      } catch (error) {
        const classified = classifySyncError(error, kind);
        if (classified.status === 401) active.authBlocked = true;
        if (classified.retryAfterMs > 0 && classified.code === 'RATE_LIMITED')
          this.cooldowns.set(
            active.accountId,
            Date.now() + classified.retryAfterMs,
          );
        const delay = Math.max(
          classified.retryAfterMs,
          2000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 200),
        );
        const retry =
          classified.retryable && attempt < 3 && waited + delay <= 60000;
        const status = retry
          ? 'retrying'
          : classified.retryAfterMs > 60000 - waited
            ? 'blocked'
            : 'failed';
        await this.recordIssue(
          active,
          step,
          operation,
          target,
          classified,
          status,
          attempt,
          count,
          retry || classified.retryAfterMs > 0
            ? new Date(Date.now() + delay).toISOString()
            : null,
        );
        if (!retry) {
          if (classified.fatal && classified.code === 'PERSISTENCE_ERROR')
            active.dbBlocked = true;
          return { ok: false };
        }
        await this.pause(delay);
        waited += delay;
      }
    }
    return { ok: false };
  }

  private pause(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
  }
  private issueKey(step: SyncStepId, operation: string, target: SyncTarget) {
    return `${step}:${operation}:${createHash('sha256').update(`${target.kind}:${target.key}`).digest('hex')}`;
  }

  private async recordIssue(
    active: Active,
    stepId: SyncStepId,
    operation: string,
    target: SyncTarget,
    error: {
      code: string;
      message: string;
      status: number | null;
      retryable: boolean;
    },
    status: SyncIssueView['status'],
    attempt: number,
    count: number,
    retryAt: string | null = null,
    shouldPersist = true,
  ) {
    const key = this.issueKey(stepId, operation, target);
    const old = active.issues.get(key);
    const now = new Date().toISOString();
    const priorCount = active.counts.get(key);
    const step = active.run.steps.find((s) => s.id === stepId)!;
    if (priorCount) {
      step[priorCount.skipped ? 'skipped' : 'failed'] -= priorCount.count;
      active.counts.delete(key);
    }
    if (['failed', 'blocked'].includes(status) && count > 0) {
      step[status === 'blocked' ? 'skipped' : 'failed'] += count;
      active.counts.set(key, {
        step: stepId,
        count,
        skipped: status === 'blocked',
      });
    }
    const safeTarget: SyncTarget = {
      kind: target.kind,
      key: safeMessage(target.key).slice(0, 256),
      ...(target.identifiers
        ? {
            identifiers: target.identifiers.filter((v) =>
              /^\+?\d{10,15}$/.test(v),
            ),
          }
        : {}),
      ...(target.msisdns
        ? { msisdns: target.msisdns.filter((v) => /^\d{10,15}$/.test(v)) }
        : {}),
      ...(target.groupId
        ? { groupId: String(target.groupId).slice(0, 100) }
        : {}),
      ...(target.page !== undefined ? { page: target.page } : {}),
      ...(target.endpoint
        ? { endpoint: safeMessage(target.endpoint).split('?')[0].slice(0, 120) }
        : {}),
    };
    const issue: SyncIssueView = {
      id: old?.id ?? randomUUID(),
      runId: active.run.id,
      stepId,
      operation: operation.slice(0, 120),
      target: safeTarget,
      code: error.code,
      message: safeMessage(error.message),
      httpStatus: error.status,
      attempt,
      maxAttempts: 3,
      status,
      retryable: error.retryable,
      retryAt,
      firstOccurredAt: old?.firstOccurredAt ?? now,
      lastOccurredAt: now,
      resolvedAt: status === 'recovered' ? now : null,
    };
    active.allKeys.add(key);
    active.issues.delete(key);
    active.issues.set(key, issue);
    // Keep in-flight/retrying issues until their attempt finishes; terminal preview is bounded.
    if (active.issues.size > 100)
      for (const [oldKey, item] of active.issues) {
        if (item.status !== 'retrying' && oldKey !== key) {
          active.issues.delete(oldKey);
          break;
        }
      }
    active.run.issueCount = active.allKeys.size;
    active.run.issues = [...active.issues.values()].reverse().slice(0, 100);
    this.recount(active);
    this.updates.next({
      accountId: active.accountId,
      event: {
        type: 'sync-issue',
        run: this.view(active.run),
        issue: this.issueView(issue),
      },
    });
    const data = {
      accountId: active.accountId,
      runId: active.run.id,
      issueId: issue.id,
      stepId,
      operation,
      code: issue.code,
      httpStatus: issue.httpStatus,
      attempt,
      status,
      message: issue.message,
      targetKind: issue.target.kind,
      targetKey: issue.target.key,
      page: issue.target.page,
      affected: count,
      maxAttempts: issue.maxAttempts,
      retryAt: issue.retryAt,
    };
    if (status === 'failed' || status === 'blocked') this.logger.error(data);
    else this.logger.warn(data);
    // The event above must never wait for this database write.
    if (!shouldPersist) return;
    try {
      await this.persistIssue(active, issue, key);
      await this.persist(active, true);
    } catch (persistError) {
      active.dbBlocked = true;
      this.logger.error({
        accountId: active.accountId,
        runId: active.run.id,
        stepId,
        operation: 'persist-issue',
        message: safeMessage(persistError),
      });
      const failure = {
        ...issue,
        id: randomUUID(),
        operation: 'persist-issue',
        code: 'PERSISTENCE_ERROR',
        message:
          'Không thể lưu trạng thái lỗi; các phần ghi DB còn lại bị chặn.',
        status: 'blocked' as const,
        retryable: true,
        retryAt: null,
      };
      active.run.issues = [failure, ...active.run.issues].slice(0, 100);
      this.recount(active);
      this.updates.next({
        accountId: active.accountId,
        event: {
          type: 'sync-issue',
          run: this.view(active.run),
          issue: this.issueView(failure),
        },
      });
    }
  }

  private async persistIssue(
    active: Active,
    issue: SyncIssueView,
    key: string,
  ) {
    const targetKey = key.split(':').at(-1)!;
    const data = {
      stepId: issue.stepId,
      operation: issue.operation,
      targetKey,
      target: asJson(issue.target),
      code: issue.code,
      message: issue.message,
      httpStatus: issue.httpStatus,
      attempt: issue.attempt,
      maxAttempts: issue.maxAttempts,
      status: issue.status,
      retryable: issue.retryable,
      retryAt: issue.retryAt ? new Date(issue.retryAt) : null,
      firstOccurredAt: new Date(issue.firstOccurredAt),
      lastOccurredAt: new Date(issue.lastOccurredAt),
      resolvedAt: issue.resolvedAt ? new Date(issue.resolvedAt) : null,
    };
    for (let attempt = 1; attempt <= 3; attempt++)
      try {
        await runWithTenant(
          active.accountId,
          async () =>
            await this.prisma.syncRunIssue.upsert({
              where: {
                accountId_runId_stepId_operation_targetKey: {
                  accountId: active.accountId,
                  runId: issue.runId,
                  stepId: issue.stepId,
                  operation: issue.operation,
                  targetKey,
                },
              },
              create: {
                id: issue.id,
                accountId: active.accountId,
                runId: issue.runId,
                ...data,
              },
              update: data,
            }),
        );
        return;
      } catch (error) {
        if (attempt === 3 || !classifySyncError(error, 'db').retryable)
          throw error;
        await this.pause(2000 * 2 ** (attempt - 1));
      }
  }

  private recount(active: Active) {
    const run = active.run;
    for (const key of ['processed', 'saved', 'failed', 'skipped'] as const)
      run[key] = run.steps.reduce((sum, step) => sum + step[key], 0);
    const completed = run.steps.filter(
      (step) => !['queued', 'running'].includes(step.state),
    ).length;
    const running = run.steps.find((step) => step.state === 'running');
    const fraction = running?.total
      ? Math.min(0.99, running.processed / running.total)
      : 0;
    run.progressPercent = terminal(run.status)
      ? 100
      : Math.max(
          run.progressPercent,
          Math.min(
            99,
            Math.floor(
              (100 * (completed + fraction)) / Math.max(1, run.steps.length),
            ),
          ),
        );
    run.revision++;
  }

  private persist(active: Active, force: boolean): Promise<boolean> {
    if (!force && Date.now() - active.lastFlush < 1000)
      return Promise.resolve(true);
    active.lastFlush = Date.now();
    const run = active.run;
    const step =
      run.steps.find((s) => s.state === 'running') ?? run.steps.at(-1)!;
    const target: SyncTarget = { kind: 'step', key: step.id };
    const key = this.issueKey(step.id, 'persist-run', target);
    const write = () =>
      runWithTenant(
        active.accountId,
        async () =>
          await this.prisma.syncRun.update({
            where: {
              accountId_id: { accountId: active.accountId, id: run.id },
            },
            data: {
              status: run.status,
              revision: run.revision,
              details: asJson({
                steps: run.steps,
                progressPercent: run.progressPercent,
                issueCount: run.issueCount,
              }),
              startedAt: run.startedAt ? new Date(run.startedAt) : null,
              finishedAt: run.finishedAt ? new Date(run.finishedAt) : null,
            },
          }),
      );
    active.writes = active.writes
      .catch(() => false)
      .then(async () => {
        for (let attempt = 1; attempt <= 3; attempt++)
          try {
            await write();
            const failure = active.issues.get(key);
            if (failure && failure.status !== 'recovered') {
              await this.recordIssue(
                active,
                step.id,
                'persist-run',
                target,
                {
                  code: 'PERSISTENCE_ERROR',
                  message: 'Kết nối DB đã phục hồi; trạng thái được lưu.',
                  status: null,
                  retryable: true,
                },
                'recovered',
                attempt,
                0,
                null,
                false,
              );
              await this.persistIssue(active, active.issues.get(key)!, key);
              await write();
            }
            return true;
          } catch (error) {
            const classified = classifySyncError(error, 'db');
            const retry = attempt < 3 && classified.retryable;
            if (!retry) {
              active.dbBlocked = true;
              if (terminal(run.status))
                run.status = run.saved ? 'partial' : 'failed';
            }
            await this.recordIssue(
              active,
              step.id,
              'persist-run',
              target,
              classified,
              retry ? 'retrying' : 'blocked',
              attempt,
              1,
              retry
                ? new Date(Date.now() + 2000 * 2 ** (attempt - 1)).toISOString()
                : null,
              false,
            );
            if (!retry) return false;
            await this.pause(2000 * 2 ** (attempt - 1));
          }
        return false;
      });
    return active.writes;
  }

  private emit(active: Active, force = true) {
    if (!force && Date.now() - active.lastEmit < 250) return;
    active.lastEmit = Date.now();
    this.updates.next({
      accountId: active.accountId,
      event: { type: 'sync-run', run: this.view(active.run) },
    });
  }
  private log(active: Active, operation: string, stepId?: SyncStepId) {
    const step = active.run.steps.find((item) => item.id === stepId);
    this.logger.log({
      timestamp: new Date().toISOString(),
      accountId: active.accountId,
      runId: active.run.id,
      operation,
      stepId,
      status: active.run.status,
      saved: active.run.saved,
      failed: active.run.failed,
      skipped: active.run.skipped,
      processed: step?.processed,
      stepSaved: step?.saved,
      progress: step?.progress,
      durationMs:
        Date.now() -
        new Date(
          step?.startedAt ?? active.run.startedAt ?? active.run.createdAt,
        ).getTime(),
    });
  }
  private async publishLegacy(
    active: Active,
    step: SyncStepView,
    state: 'running' | 'completed' | 'failed',
  ) {
    if (!this.legacy) return;
    const siblings = active.run.steps.filter(
      (item) => legacyJob(item.id) === legacyJob(step.id),
    );
    if (state === 'completed')
      state = siblings.some((item) =>
        ['queued', 'running'].includes(item.state),
      )
        ? 'running'
        : siblings.every((item) => item.state === 'completed')
          ? 'completed'
          : 'failed';
    try {
      await this.legacy.publishUnifiedStatus(
        active.accountId,
        legacyJob(step.id),
        state,
        step.progress,
        active.run.progressPercent,
      );
    } catch (error) {
      this.logger.warn({
        runId: active.run.id,
        operation: 'legacy-summary',
        message: safeMessage(error),
      });
    }
  }

  private issueView(issue: SyncIssueView): SyncIssueView {
    const source = [
      'MONTH_CHANGED',
      'INVALID_INPUT',
      'AMBIGUOUS_IDENTIFIER',
      'IDENTIFIER_AMBIGUOUS',
    ].includes(issue.code)
      ? 'Điều kiện đồng bộ'
      : issue.code === 'PERSISTENCE_ERROR'
        ? 'Server'
        : ['DATA_MISSING', 'SOG_UNVERIFIED'].includes(issue.code) ||
            (issue.code === 'NOT_FOUND' && issue.httpStatus === null)
          ? 'Dữ liệu Vinaphone'
          : [
                'UPSTREAM_UNAVAILABLE',
                'UPSTREAM_FORBIDDEN',
                'INVALID_REQUEST',
                'NOT_FOUND',
                'RATE_LIMITED',
                'TOKEN_EXPIRED',
              ].includes(issue.code)
            ? 'API Vinaphone'
            : 'Server';
    const detail =
      this.config.get<string>('nodeEnv') === 'development'
        ? safeMessage(issue.message)
        : issue.status === 'recovered'
          ? 'Đã thử lại thành công.'
          : `Đồng bộ gặp lỗi (${issue.code}).`;
    return { ...issue, message: `${source}: ${detail}` };
  }
  private view(run: SyncRunView): SyncRunView {
    return {
      ...structuredClone(run),
      issues: run.issues.map((issue) => this.issueView(issue)),
    };
  }
  private hydrate(row: SyncRun, issues: SyncRunIssue[] = []): SyncRunView {
    const jobs = Array.isArray(row.jobs)
      ? (row.jobs.filter(
          (job) =>
            typeof job === 'string' && ALL_SYNC_JOBS.includes(job as SyncJob),
        ) as SyncJob[])
      : [];
    const details = (
      row.details &&
      typeof row.details === 'object' &&
      !Array.isArray(row.details)
        ? row.details
        : {}
    ) as Record<string, unknown>;
    const validStates = [
      'queued',
      'running',
      'completed',
      'partial',
      'failed',
      'skipped',
    ];
    const stored = Array.isArray(details.steps)
      ? (details.steps as unknown as SyncStepView[])
      : [];
    const steps = buildSyncPlan(jobs).map((base) => {
      const item = stored.find((s) => s?.id === base.id);
      return item &&
        validStates.includes(item.state) &&
        ['processed', 'saved', 'failed', 'skipped'].every(
          (k) =>
            typeof item[k] === 'number' &&
            Number.isFinite(item[k]) &&
            item[k] >= 0,
        )
        ? {
            ...base,
            ...item,
            // Older snapshots used the last group's total with all groups' processed count.
            ...(base.id === 'members' &&
            item.state === 'completed' &&
            typeof item.total === 'number'
              ? { total: Math.max(item.total, item.processed) }
              : {}),
          }
        : base;
    });
    const scope =
      row.scope && typeof row.scope === 'object' && !Array.isArray(row.scope)
        ? (row.scope as unknown as SyncScope)
        : { mode: 'selected' as const, identifiers: [] };
    const run: SyncRunView = {
      id: row.id,
      source: row.source as SyncRunView['source'],
      status: row.status as SyncRunView['status'],
      jobs,
      scope,
      month: row.month,
      steps,
      progressPercent: terminal(row.status)
        ? 100
        : typeof details.progressPercent === 'number'
          ? details.progressPercent
          : 0,
      revision: row.revision,
      createdAt: row.createdAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      retryOfRunId: row.retryOfRunId,
      processed: 0,
      saved: 0,
      failed: 0,
      skipped: 0,
      issueCount:
        typeof details.issueCount === 'number'
          ? details.issueCount
          : issues.length,
      issues: issues.map((issue) =>
        this.issueView({
          id: issue.id,
          runId: issue.runId,
          stepId: issue.stepId as SyncStepId,
          operation: issue.operation,
          target: issue.target as unknown as SyncTarget,
          code: issue.code,
          message: issue.message,
          httpStatus: issue.httpStatus,
          attempt: issue.attempt,
          maxAttempts: issue.maxAttempts,
          status: issue.status as SyncIssueView['status'],
          retryable: issue.retryable,
          retryAt: issue.retryAt?.toISOString() ?? null,
          firstOccurredAt: issue.firstOccurredAt.toISOString(),
          lastOccurredAt: issue.lastOccurredAt.toISOString(),
          resolvedAt: issue.resolvedAt?.toISOString() ?? null,
        }),
      ),
    };
    for (const key of ['processed', 'saved', 'failed', 'skipped'] as const)
      run[key] = steps.reduce((sum, s) => sum + s[key], 0);
    return run;
  }

  async latest(accountId: string): Promise<SyncRunView | null> {
    const active = this.active.get(accountId);
    if (active) return this.view(active.run);
    return runWithTenant(accountId, async () => {
      const row = await this.prisma.syncRun.findFirst({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { issues: { take: 100, orderBy: { lastOccurredAt: 'desc' } } },
      });
      return row ? this.hydrate(row, row.issues) : null;
    });
  }
  async list(accountId: string, query: Query) {
    return runWithTenant(accountId, async () => {
      const page = Math.max(1, query.page ?? 1),
        pageSize = Math.min(100, Math.max(1, query.pageSize ?? 20));
      // Date-only filters mean HCM calendar days; ISO timestamps retain their exact instant.
      const from = query.from
        ? new Date(
            /^\d{4}-\d{2}-\d{2}$/.test(query.from)
              ? `${query.from}T00:00:00+07:00`
              : query.from,
          )
        : undefined;
      const to = query.to
        ? new Date(
            /^\d{4}-\d{2}-\d{2}$/.test(query.to)
              ? `${query.to}T23:59:59.999+07:00`
              : query.to,
          )
        : undefined;
      const where: Prisma.SyncRunWhereInput = {
        ...(query.retryOfRunId ? { retryOfRunId: query.retryOfRunId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.source ? { source: query.source } : {}),
        ...(query.job ? { jobs: { array_contains: [query.job] } } : {}),
        ...(from || to
          ? {
              createdAt: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lte: to } : {}),
              },
            }
          : {}),
      };
      const [rows, total] = await this.prisma.$transaction([
        this.prisma.syncRun.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        this.prisma.syncRun.count({ where }),
      ]);
      return {
        data: rows.map((row) => this.hydrate(row)),
        total,
        page,
        pageSize,
      };
    });
  }
  private async requireRow(accountId: string, id: string) {
    const row = await this.prisma.syncRun.findUnique({
      where: { accountId_id: { accountId, id } },
    });
    if (!row) throw new NotFoundException('Không tìm thấy lượt đồng bộ.');
    return row;
  }
  async getRun(accountId: string, id: string) {
    return runWithTenant(accountId, async () => {
      const row = await this.requireRow(accountId, id);
      const issues = await this.prisma.syncRunIssue.findMany({
        where: { runId: id },
        orderBy: { lastOccurredAt: 'desc' },
        take: 100,
      });
      const active = this.active.get(accountId);
      const run =
        active?.run.id === id
          ? this.view(active.run)
          : this.hydrate(row, issues);
      run.retryPlan = await this.retryPlan(
        accountId,
        run,
        await this.loadRetryTargets(id),
      );
      return run;
    });
  }
  async getIssues(accountId: string, id: string, query: Query) {
    return runWithTenant(accountId, async () => {
      await this.requireRow(accountId, id);
      const page = Math.max(1, query.page ?? 1),
        pageSize = Math.min(100, Math.max(1, query.pageSize ?? 20));
      const where = {
        runId: id,
        ...(query.stepId ? { stepId: query.stepId } : {}),
        ...(query.status ? { status: query.status } : {}),
      };
      const [rows, total] = await this.prisma.$transaction([
        this.prisma.syncRunIssue.findMany({
          where,
          orderBy: [{ lastOccurredAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        this.prisma.syncRunIssue.count({ where }),
      ]);
      const row = await this.requireRow(accountId, id);
      return { data: this.hydrate(row, rows).issues, total, page, pageSize };
    });
  }
  private async loadRetryTargets(runId: string): Promise<RetryTarget[]> {
    const targets: RetryTarget[] = [];
    let lastId: string | undefined;
    for (;;) {
      const rows = await this.prisma.syncRunIssue.findMany({
        where: {
          runId,
          status: { in: ['failed', 'blocked'] },
          ...(lastId ? { id: { gt: lastId } } : {}),
        },
        orderBy: { id: 'asc' },
        take: 500,
      });
      for (const row of rows)
        targets.push({
          stepId: row.stepId as SyncStepId,
          operation: row.operation,
          target: row.target as unknown as SyncTarget,
          code: row.code,
        });
      if (rows.length < 500) break;
      lastId = rows.at(-1)!.id;
    }
    return targets;
  }
  private async retryPlan(
    accountId: string,
    run: SyncRunView,
    targets: RetryTarget[],
  ) {
    const plan = makeRetryPlan(run, targets);
    let root = run;
    const seen = new Set<string>();
    while (
      root.scope.mode === 'retry' &&
      !root.scope.identifiers?.length &&
      root.retryOfRunId &&
      !seen.has(root.id)
    ) {
      seen.add(root.id);
      root = this.hydrate(await this.requireRow(accountId, root.retryOfRunId));
    }
    if (
      root.scope.mode === 'selected' &&
      (!root.scope.identifiers?.length ||
        root.scope.identifiers.some((v) => !/^\d{10,15}$/.test(v)))
    ) {
      plan.canRetry = false;
      plan.blockedReasons.push(
        'Phạm vi gốc không hợp lệ; hãy tạo lượt đồng bộ mới.',
      );
      return plan;
    }
    if (root.scope.identifiers?.length)
      plan.scope.identifiers = root.scope.identifiers;
    if (plan.replaySteps.length) {
      plan.reasons.push(
        root.scope.mode === 'all'
          ? 'Phạm vi replay: tất cả SIM trong tài khoản.'
          : `Phạm vi replay: ${root.scope.identifiers?.length ?? 0} SIM/định danh đã chọn.`,
      );
      plan.targetCount = Math.max(
        plan.targetCount,
        ...run.steps
          .filter((s) => plan.replaySteps.includes(s.id))
          .map((s) => s.total ?? s.processed),
      );
      plan.scope.targetCount = plan.targetCount;
    }
    return plan;
  }
  async retry(accountId: string, id: string) {
    return runWithTenant(accountId, async () => {
      const row = await this.requireRow(accountId, id);
      const run = this.hydrate(row);
      if (!terminal(run.status))
        throw new ConflictException('Lượt này vẫn đang chạy.');
      const targets = await this.loadRetryTargets(id);
      const plan = await this.retryPlan(accountId, run, targets);
      if (!plan.canRetry)
        throw new BadRequestException(plan.blockedReasons.join(' '));
      let root = run;
      const seen = new Set<string>();
      while (
        root.scope.mode === 'retry' &&
        !root.scope.identifiers?.length &&
        root.retryOfRunId &&
        !seen.has(root.id)
      ) {
        seen.add(root.id);
        root = this.hydrate(
          await this.requireRow(accountId, root.retryOfRunId),
        );
      }
      const scope: SyncScope = {
        ...plan.scope,
        ...(root.scope.identifiers?.length
          ? { identifiers: root.scope.identifiers }
          : {}),
      };
      const currentTargets = targets.filter(
        (t) =>
          ![
            'INVALID_INPUT',
            'IDENTIFIER_AMBIGUOUS',
            'AMBIGUOUS_IDENTIFIER',
          ].includes(t.code) &&
          (run.month === plan.month ||
            !['masterUsage', 'simUsage'].includes(t.stepId)),
      );
      return this.launch(
        accountId,
        { jobs: plan.jobs, scope },
        'retry',
        id,
        currentTargets,
        plan.replaySteps,
      );
    });
  }
}
