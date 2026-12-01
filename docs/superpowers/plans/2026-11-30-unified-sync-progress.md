# Execution ledger — plan: docs/superpowers/plans/2026-11-30-unified-sync.md

Spec approved by user request “Hãy giúp mình triển khai” on 2026-11-30.

Ruling: Continue in existing non-main codex/fix-vinaphone-usage-units branches and active local checkouts — user explicitly requests implementation in the local system; preserve all MB fixes and avoid another setup approval loop.

Ruling: Use disjoint parallel worker/frontend domains after freezing shared interfaces, coordinator owns lifecycle/schema/integration — no shared file edits, and independently verifiable behavior at the API/context boundaries. This uses dispatching-parallel-agents rather than per-task SDD implementer/reviewer sequencing.

Pre-flight: worker context and transport shapes are frozen in plan and sync-run.types.ts; frontend mirrors transport, backend worker imports context. Dedicated run SSE preserves legacy client stream payloads. All new models must be registered in tenant scoping.

Task 1: complete — persistent runs/issues, tenant history/retry endpoints, dedicated SSE, legacy/cron shared admission. Restart increments revision and terminalizes unfinished step snapshots while preserving saved counters.
Task 2: complete — incremental worker, strict usage pairs, fresh SOG/month guards, canonical 84 identities with existing 0 alias support, safe partial writes.
Task 3: complete — topnav default/custom sync, selected SIM lookup/direct identifiers, progress/error bell, history/detail/paginated issues/retry ancestry. Last completion uses YYYY-MM-DD HH:mm in HCM timezone.
Task 4: complete — migration/data preservation, API/DB/UI proof and independent final review.

## Verification (2026-11-30, Asia/Ho_Chi_Minh)

- API: 19 suites / 142 tests passed, no skips, with both SYNC_TEST_DATABASE_URL and USAGE_TEST_DATABASE_URL pointed to isolated PostgreSQL on 55441. Includes actual worker+DB usage writes, tenant isolation, >100 targets, restart, immediate SSE, error recovery and date bounds. Final log: /private/tmp/unified-sync-api-full-final.log.
- Frontend: 17 tests passed; API and UI production builds passed. Vite warns about the application's existing large shared bundle; no new dependency added.
- Scoped runtime ESLint and coordinator regression-spec lint passed; git diff --check passed in both repositories. This does not claim the repository-wide pre-existing lint debt is resolved.
- Browser: separate real Nest app on 3002, fake upstream on 3003, isolated PostgreSQL and Vite5175. Synthetic account only; no real provider token or upstream calls. Exercised all selected jobs for a single member with parent context, reload at 42% restoring progress, immediate HTTP500 retry issue, recovered issue, missing monthly value producing partial run, safe continuation to finalize, manual retry after fixture recovery, linked successful run after reload, history old run unchanged, and 375px Drawer/bell/layout. Temporary browser tab closed and viewport reset.
- Last-sync formatting verified across UTC month boundary: 2026-11-30T18:00Z -> 2026-12-01 01:00 HCM.
- Local main API3000 Swagger responded with the 5 unified route patterns; normal API/UI local processes retained.

## Migration and preservation

Application local database was backed up before applying the additive migration 20261130100000_add_sync_runs. Backup retained in /private/tmp/vinaphone-before-unified-sync-t0erfywm/database.dump (0600); backup folder also holds before.csv/after.csv/query.sql. Old business data counts and usage hashes matched before/after: 17,557 SIM; 69,460 usage_history; 21,714 monthly_data_usage. No fabricated historical run backfill. No deployment workflow changes or new cron schedule.

## Final review

Fresh independent read-only review identified 3 Important issues, all corrected with RED/GREEN regression tests and then re-reviewed as resolved:

1. Full IMSI dependency retries now retain uniquely resolved canonical phone context for member and parent monthly work.
2. Aggregate-only failures reconstruct tenant-owned aggregate codes from persisted targets and actually repair current totals; another account's same code remains unchanged.
3. Blocking/month guards are rechecked on every attempt and after cooldown waits, so a concurrent401 prevents a sleeping retry from calling upstream.

Also fixed exact ISO/HCM history date filtering and restart revision/pending step snapshots. No remaining material review findings. Multi-instance coordination, cancellation/resume, and historical cleanup remain outside the approved scope.

## Delivery status

Implementation remains uncommitted in both existing codex/fix-vinaphone-usage-units checkouts; previous MB fixes preserved. No merge, push or deploy performed. Full real Vinaphone sync was intentionally not run; upstream request cost/real rate-limit policy remains an operational consideration for large monthly syncs. Temporary smoke servers and temporary PostgreSQL container are removed after verification; proof logs and local DB backup are retained.

## Follow-up: issue origin, duration and member counters

- Read-only verification of run b0d36f9e-9d99-43b3-928f-6d5fb7293bed found 15,932 membership writes / 15,932 distinct MSISDN / 22 groups in the member step time window. The old denominator798 was the final group's total, whereas processed/saved summed all groups. No active run existed before edits.
- Member pagination now sums each group's reported total once, across pages, with observed row count as a lower bound. Completed historical member snapshots normalize the denominator in responses without mutating the stored row. Read-only compiled-service check against local DB returned15932/15932.
- API/SSE issue messages now identify API Vinaphone, Dữ liệu Vinaphone, Server, or Điều kiện đồng bộ. Development details remain redacted; production remains generic. New monthly validation errors identify endpoint and missing/invalid field names; no fallback zero or overwrite behavior changed.
- Duration>=60minutes uses hours/minutes (395m56s ->6h35m); shorter duration retains minutes/seconds. Shared formatter used by history rows and Drawer.
- Regression RED:11 API assertions and1 UI assertion failed for the reported mechanisms. GREEN:46 focused API tests; full default API142passed,11existing DB-gated tests skipped; frontend18passed. Both builds and scoped ESLint passed; git diff --check passed. No schema/migration changes or Vinaphone calls for this follow-up.

## Follow-up: legacy last_synced_at NOT NULL constraint

- Local schema inspection proved last_synced_at remained NOT NULL; Prisma already declared it optional. Missing syncMonthlyUsage row made the first running-state insert write null and fail. The recorded legacy repair migration added missing columns but did not remove this existing constraint.
- Added additive/idempotent migration20261130150000_repair_sync_job_state_nullable_timestamp: DROP NOT NULL only, with5s lock timeout. No runtime code, fake timestamp or business data mutation required. Keep nullable constraint during code rollback.
- Reproduced failure on disposable PostgreSQL by restoring the old NOT NULL constraint; existing repairs returned false from real SyncService.publishUnifiedStatus. New repair passes first running/failed/completed lifecycle and repeated repair, with old completion timestamps preserved.
- Backed up local DB at /private/tmp/vinaphone-before-sync-state-nullable-ec5nmqdi/database.dump (0600) before migrate deploy. Applied new migration locally; verified is_nullable=YES. Before/after sync-state row hash and business counts unchanged (17,557SIM /69,460usage_history /21,768monthly_data_usage).
- Full API154/154tests across20suites passed with both PostgreSQL gates enabled; build and focused ESLint passed. Proof log /private/tmp/sync-state-api-final-tests.log. Temporary PostgreSQL container vinaphone-sync-state-test removed after verification.
- User run a9ce5f4a-8334-499c-8cb4-5c8e193ea75c remains partial independently: searchSanLuongThueBao lacked valid dataUsed/totalData; no Vinaphone sync retriggered and no history rewritten.

## Follow-up: global master-SIM monthly sorting

- Removed per-page client sorting for remainingMB/currentUsedMB. Dashboard sends sort and explicit HCM month, resets page1 on sort changes, preserves normal pagination and URL sort across reload.
- MasterSimsService now owns one shared SQL filter for sorted page IDs and count, then hydrates only that page through Prisma. Computed monthly sorts use tenant+phone+month join, valid usage/quota pair, NULLS LAST in both directions, stable phone/UUID ties. Parameters are bound; sort expressions/directions come from an allowlist. RepeatableRead keeps count/page/hydration consistent during sync updates. Ordinary sorts and all existing filters remain supported.
- Regression RED6failures observed with current per-phone sort; GREEN12real PostgreSQL cases verify asc/desc across3pages, zero/unknown/overage, same-phone second tenant, combined/text/group filters, no duplicate group joins, empty pages/count, bound malicious filter and invalid sort, existing phone/group-count sort, HCM month boundary.
- Full API166/166 across21suites passed with both PostgreSQL gates; API/UI builds and18UI tests passed. Backend scoped ESLint passed. MasterSims.tsx retains pre-existing lint debt (any/effect/double negation); no claim of repository-wide lint cleanliness. git diff --check passed in both repos. Logs /private/tmp/master-sort-api-full.log and /private/tmp/master-sort-ui-tests-final.log.
- Browser proof uses separate real Nest/Vite with13synthetic master SIMs on disposable PostgreSQL55443; only fake auth upstream. Monthly desc brought row12 from original page2 to first position on page1; page2held2,1,unknown13. Switching to remaining asc reset to page1; remaining desc and reload preserved the global order. No real Vinaphone request or application DB changes. Temporary tab/processes/container cleaned up after proof.

## Follow-up: Nest watch compiler131errors

- Read user's VSCode Terminal2 (npm run start:dev):131TypeScript errors; API3000had no listener. Reproduced with tsc --project tsconfig.build.json --noEmit. All errors came from numbered copies src/generated/prisma/index.d3.ts (123) and runtime/client.d2.ts (8), actual file names contain a space before their copy number. These names are not .d.ts declaration files and were collected as source roots.
- Added src/generated to tsconfig.build.json excludes; proper imported client declarations still resolve. Typecheck passed even before cleanup, proving exclusion covers numbered generated artifacts. Moved21numbered generated duplicates into /private/tmp/vinaphone-prisma-duplicate-backup-7lpf65pd with SHA256manifest; generated fresh Prisma7.7client from current schema. No application source reset or DB migration.
- Final tscnoEmit exit0, actual user's watcher restarted Nest successfully (PID30763), listener3000active; Swagger HTTP200, protected master-sims without JWT HTTP401. Verified startup in user's terminal and left it at current log output. No separate app process started; no full build run alongside watcher.

## Publication requested by user

User requested commit/push of all implemented changes to a new Git branch. Target branch in both GitHub origin repositories: codex/unified-sync-management-20261130. Scope includes unified sync and retries/history, usage precision, global master usage sort, Vietnamese calendar locale, and generated-client compiler recovery. New migration files remain included; deployment workflows and environment files are unchanged.

Fresh pre-push proof:166/166API tests with both real PostgreSQL gates (temporary DB55444),18/18UI tests, backend typecheck and frontend build passed. No live upstream sync for publication. Full logs: /private/tmp/vinaphone-prepush-api-tests.log and /private/tmp/vinaphone-prepush-ui-tests.log. Temporary test DB is removed after publication.

Publication note: the Prisma-generated add_sync_runs SQL retains its extra blank line at EOF to preserve the checksum already applied to local/test databases. Staged whitespace validation disables only blank-at-eof; all other whitespace checks remain enabled.
