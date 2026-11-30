# Unified Sync Implementation Plan

> **For agentic workers:** Use Superpowers TDD and dispatching-parallel-agents for the disjoint worker/UI domains; the coordinator implements persistence/orchestration and integrates both. Track progress in `docs/superpowers/plans/2026-11-30-unified-sync-progress.md`.

**Goal:** One sequential, scoped, incrementally persisted sync run with immediate error SSE, bounded retries and durable history/manual retry.

**Architecture:** Keep legacy SyncService as a compatibility adapter, introduce SyncRunsService for run lifecycle/history/retry and SyncWorkerService for Vinaphone operations. Store run snapshots and separately paginated issues in PostgreSQL; React uses a new run SSE stream and shared Ant Design steps.

**Tech Stack:** NestJS, Prisma/PostgreSQL, RxJS, React Query, React 19, Ant Design 6. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-30-unified-sync-design.md`.

## Global Constraints

- Preserve uncommitted MB fixes; never reset/clean/stage unrelated files or change deploy.yml.
- Work on the existing non-main codex branch in the user's two active local checkouts; preserve running local workflow. No additional worktree or approval loop.
- Sequential steps: ratingPlans, groupSims, sims, members, masterUsage, simUsage, finalize.
- Default all jobs/all SIMs; selected 1–100 identifiers; server-generated retries may exceed 100.
- Valid usage byte divisor 1024² and two decimals; master monthly source is searchSanLuongThueBao; no fabricated zero/null overwrites.
- Automatic attempts at most 3; 2s/4s backoff with small jitter; Retry-After/cooldown and 60s wait budget.
- Every provider page committed before next page. Failed unit preserves existing rows; later independent units still execute.
- JWT-derived account, encrypted A server-only, composite FKs and tenant scope for both new models.
- No full live sync for tests. Use disposable PostgreSQL and approved samples/fixtures; no new schedule/queue.

## Review Focus

- Concurrent run starts/legacy/cron must share one account lock and never accept a phantom run.
- Immediate issue SSE must arrive before retry delay or slow issue persistence and not leak credentials.
- Interrupted/full-page failures require disclosed whole-step replay; history retry must not lose targets beyond 100.
- Null or invalid usage must preserve the complete affected SIM/history or monthly pair, not introduce default zero.
- Cross-month and missing fresh SOG must block affected usage writes while finalizing every step.

## Shared interfaces

`src/sync/sync-run.types.ts` defines transport types and `SyncExecutionContext` for worker callbacks. Frontend mirrors transport fields in `src/api/sync-runs.api.ts`.

- `SyncJob = ratingPlans | groupSims | sims | monthlyUsage`.
- `SyncStepId = ratingPlans | groupSims | sims | members | masterUsage | simUsage | finalize`.
- `SyncScope = {mode: all|selected|retry, identifiers?: string[], sourceRunId?: string, targetCount?: number}`.
- `SyncRunView`: id, source, status, jobs, scope, month, steps, progressPercent, revision, createdAt, startedAt, finishedAt, retryOfRunId, processed, saved, failed, skipped, issueCount, issues preview, retryPlan optional.
- `SyncStepView`: id, title, state, processed, saved, failed, skipped, total nullable, progress, startedAt, finishedAt.
- `SyncIssueView`: id, runId, stepId, operation, target, code, message, httpStatus nullable, attempt, maxAttempts, status, retryable, retryAt, firstOccurredAt, lastOccurredAt, resolvedAt.
- `SyncRunEvent = {type: sync-run, run: SyncRunView|null} | {type: sync-issue, run: SyncRunView, issue: SyncIssueView}`. Dedicated `/sync/runs/events` avoids breaking old status clients.
- `POST /sync/runs {jobs?,scope?}` returns 202 `{runId,run: SyncRunView}`; GET `/sync/runs?page&pageSize&status&source&from&to&job` returns `{data,total,page,pageSize}`.
- GET `/sync/runs/:id` returns run + retryPlan; GET `/sync/runs/:id/issues` paginated with stepId/status; POST `/sync/runs/:id/retry` creates a linked run. GET `/sync/runs/events` sends `sync-run` and `sync-issue`, data is the event object above.
- `RetryPlan`: canRetry, jobs, scope, targetCount, replaySteps, reasons, month, blockedReasons.
- Worker `executeStep(stepId, ctx): Promise<void>` and `release(runId): void`; ctx exposes accountId/runId/month/jobs/scope/retryTargets, `attempt(step,operation,target,work,{kind?,count?,monthly?}) -> {ok:true,value}|{ok:false}`, `advance(step,{processed?,saved?,skipped?,total?,progress?})`, `issue(step,operation,target,code,message,count?)`, `isMonthCurrent()`.

## Task 1: Run domain, persistence, history, retry, SSE

Files: new `sync-run.types.ts`, `sync-run.logic.ts/.spec.ts`, `sync-runs.service.ts/.spec.ts`, `sync-runs.controller.ts`, `dto/start-sync-run.dto.ts`, `dto/query-sync-runs.dto.ts`; schema, tenant-scope, sync.module, legacy service/controller.

- [x] Write failing behavior tests for plan dependencies, exact identities, month boundary, redaction, retry target reconstruction and nonempty selected scope; run Jest and observe RED.
- [x] Implement transport/types, pure plan/identity/error helpers. Add additive run/issue models with UUID tenant FKs, retry ancestry and history indexes; generate Prisma.
- [x] Implement per-account lock held entire run, accepted run persistence, step counters, immediate issue events, DB-backed snapshots/issues, bounded HTTP/DB retry and cooldown, terminal finalization/interruption restore, redacted history views and paginated retry targets.
- [x] Tests prove 409 lock, account isolation, next step after failure, unchanged prior history, retry >100, interrupted replay disclosure, no early SSE loss or credential leaks.
- [x] Wire dedicated authenticated controllers and stream, preserve old endpoints/cron through shared admission without nesting locks; cron still excludes monthly.
- [x] Verify focused Jest + build and real migration/tenant/decimal integration on a temporary DB.

## Task 2: Incremental resource worker (isolated domain)

Files: new `sync-worker.service.ts/.spec.ts` and optional worker-owned helper files only. Do not edit coordinator files or frontend.

- [x] RED tests using real worker with mocked HTTP/DB boundaries: saved page 1 before fetching page 2; failure page 2 doesn't prevent safe page 3; exact selected filter/dedup; master context lookup; 0 vs missing; monthly master pair; monthly null leaves old data untouched; internal status/note preservation; fresh SOG/month guards.
- [x] Implement executeStep/release against the shared context. Token is loaded per account and never logged; all HTTP goes through ctx.attempt.
- [x] Stream every catalog/SIM/member page, commit bounded batches before next fetch. Avoid full fetch arrays and premature pagination termination. Selected keySearch per identifier only exact matches.
- [x] Use quickSearch usage + only missing fallback; SIM/history atomic transaction, preserve management fields, conditional NEW->ACTIVE. Group member cache upsert without destructive replacement. Add parent SIM context only as specified.
- [x] Fetch master monthly before normal; upsert successful pair immediately, no null-to-zero, continue failed targets. Finalize alerts/aggregates for affected saved SIMs.
- [x] Focused worker tests pass; report RED/GREEN commands and any remaining constraints. No external API calls, commits or migration execution from worker agent.

## Task 3: Frontend control, step progress and history (isolated domain)

Files: new `api/sync-runs.api.ts`, `hooks/useSyncRuns.ts`, `components/Sync/{SyncControl,SyncRunProgress}.tsx`, `pages/SyncHistory.tsx`, pure helper/tests as useful; update App/AppLayout/SyncProgressDropdown/SimManagement/MasterSims/queryKeys. Preserve existing utility precision fixes and APIs.

- [x] RED tests for SSE parsing/revision handling, defaults/dependencies, missing monthly usage and exact 2-decimal display.
- [x] Implement shared run stream/provider behavior without polling, partial/failed counters, immediate issue alerts and recovered retry states, throttled data refresh after saved counts and final refresh.
- [x] One topnav split button: default all/all; modal jobs and all/selected phone/IMSI selector with local paginated lookup plus direct tags. Show dependencies and global catalog scope. Remove old SyncPanel from SIM page.
- [x] Shared vertical Steps/Progress in bell dropdown and history Drawer, latest issues and last successful timestamp/scope, 375px layout and keyboard labels.
- [x] History filters/table/detail issue pagination and retry plan confirmation/new-run navigation; guard active runs and unsafe retry plans.
- [x] MasterSims missing monthly pair -> em dash; MB precision and HCM month consistent.
- [x] Run frontend tests/build and report evidence. No backend edits, migration, live sync, commits or installing dependencies.

## Task 4: Integration and verification

- [x] Integrate disjoint workers, run all API tests/frontend tests and builds; repair contract mismatches with regression tests.
- [x] Back up application DB, apply additive migration only after disposable Postgres proof; preserve all existing data/migrations.
- [x] Exercise authenticated UI with narrow approved SIM fixtures or local mocked upstream, including success/error/retry/partial/reload/history. Never click default full sync for a smoke test.
- [x] Fresh independent review of concrete diff; fix material issues and run affected tests.
- [x] Document operational behavior and run/retry limits, report verified result and any material limits. No merge/push/deploy without user instruction.
