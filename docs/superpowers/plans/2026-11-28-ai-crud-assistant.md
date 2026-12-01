# AI CRUD Assistant Implementation Plan

> **For agentic workers:** Use Superpowers execution and focused independent frontend/domain tasks, followed by a whole-change review. Track each task below. User approved the design and explicitly requested implementation; proceed without another approval gate.

**Goal:** Ship a Vietnamese assistant for local SIM management with durable server previews, explicit confirmation and Excel export.

**Architecture:** LangChain/OpenAI runs inside NestJS and can read or prepare proposals only. PostgreSQL owns conversations, leases and confirmed action results. Existing domain services own mutations; React/Ant Design renders backend previews and creates Excel files.

**Tech Stack:** NestJS, Prisma/PostgreSQL, LangChain TypeScript, OpenAI, Zod, React, Ant Design, React Query, existing xlsx.

**Spec:** `docs/superpowers/specs/2026-11-28-ai-crud-assistant-design.md` (approved 2026-11-28).

## Global Constraints

- Only local groups, SIM codes, memberships and internal SIM status may change; no Vinaphone source-field changes/reset/upstream calls.
- JWT account context is mandatory on every data operation; three AI models join existing tenant scope without Account A defaults.
- All mutations require explicit HTTP confirmation of a stored action. Model tools cannot execute or confirm.
- Pending expiry 15 minutes; max 500 SIM/write, 10,000 rows/export, page reads 500.
- Agent deadline 45 seconds, turn lease 60 seconds, chat client timeout 60 seconds, max 8 tool calls/6 model calls.
- Max 1 active turn/account, 4/process, 10 chat requests/minute/account. No transaction open while awaiting OpenAI/user.
- Preserve existing workflow, deployment and manual CRUD/export; additive migrations only.
- Work in the shared feature checkout; preserve existing untracked concurrency design/plan documents. Do not push, deploy, apply DB migrations or consume a live OpenAI quota.

## Review Focus

- A 10-digit identifier can match two different SIMs; writes must block instead of selecting one.
- Confirm repeats/races, cancellation, expired actions and commit-response loss cannot repeat effects.
- A long LLM request may expire while a later turn starts; old output must not persist.
- Group deletion may cascade alerts; preview and stale checks include all affected records.
- Export preserves leading zeroes, emits cells as text when appropriate, excludes unknown/action columns and never silently truncates.

## Shared interfaces

Backend types live in `src/ai/ai.types.ts`; frontend mirrors wire types in `src/api/ai.api.ts`.

`AiPreview = {title:string, description:string, columns:{key:string,label:string}[], rows:Record<string,string|number|null>[], total:number, changes?:{field:string,before:string|null,after:string|null}[], notices?:string[]}`.

`AiActionView = {id:string,conversationId:string,operation:string,status:'pending'|'succeeded'|'cancelled'|'expired'|'stale'|'failed',expiresAt:string,createdAt:string,preview:AiPreview,result?:{message:string,affected?:number},page:number,pageSize:number}`. GET pages rows, `preview.total` remains total.

`AiMessageView = {id:string,role:'user'|'assistant',content:string,status:'processing'|'completed'|'failed',requestId:string,createdAt:string,actionId?:string,exportColumns?:{key:string,label:string}[]}`.

`GET /ai/conversations -> {data:{id,title,updatedAt}[],total,page,pageSize}`; `POST /ai/conversations -> {id,title,updatedAt}`.

`GET /ai/conversations/:id?page=1&pageSize=50 -> {id,title,messages:AiMessageView[],total,page,pageSize,actions:AiActionView[]}`. Page 1 is the latest messages sorted ascending; actions include the latest pending/result cards.

`POST /ai/conversations/:id/messages {requestId:UUID,content:string} -> {conversationId,requestId,status}`. Client re-fetches detail afterwards; repeated requestId never calls model again. Processing result can be polled only while processing.

`GET /ai/actions/:id?page=1&pageSize=50 -> AiActionView`; `POST /ai/actions/:id/confirm -> AiActionView`; `POST /ai/actions/:id/cancel -> AiActionView`; `POST /ai/actions/:id/export -> {columns:{key,label}[],rows:Record<string,string|number|null>[],total:number,exportedAt:string}`.

Domain `AiCommand` is a validated discriminated operation object supporting `create_group`, `update_group`, `delete_group`, `add_group_sims`, `remove_group_sims`, `create_sim_code`, `update_sim_code`, `delete_sim_code`, `assign_sim_code`, `unassign_sim_code`, `set_sim_status`, `export_sims`. Inputs use `target` (exact name/code/UUID), `identifiers`, `name`, `description`, `status`, `columns`, and `scope` (explicit all, group, simCode, identifiers or supported SIM filters). No accountId or arbitrary Prisma filters.

`AiDomainService.prepare(input:AiCommand):Promise<PreparedAction>`; `review(command:ResolvedAiCommand,tx:Prisma.TransactionClient):Promise<PreparedAction>`; `execute(command:ResolvedAiCommand,tx):Promise<{message:string,affected:number}>`; `exportRows(command,tx):Promise<ExportPayload>`; `search(resource:'sims'|'groups'|'sim_codes',query:string):Promise<unknown>`.

`PreparedAction = {command:ResolvedAiCommand,preview:AiPreview,snapshot:string}`. Command contains frozen target UUIDs and normalized operation values, never user-controlled account scope. Snapshot covers relevant identities/values/relationships; no unrelated usage changes.

### Task 1: Contracts, dependency and persistence

**Files:** `src/ai/ai.types.ts`, `src/ai/ai-command.schema.ts`, `prisma/schema.prisma`, additive `prisma/migrations/20261128090000_add_ai_assistant/migration.sql`, `src/prisma/tenant-scope.ts`, `package.json`, lockfile.

- [x] Add focused command-validation/tenant-model tests; reject unknown fields, source updates and invalid statuses/limits; observe failure first.
- [x] Implement shared contracts and strict runtime schemas; add three UUID models with composite-account foreign keys and practical indexes.
- [x] Install Node-20-compatible LangChain/OpenAI/Zod versions and generate Prisma client without applying migrations.
- [x] Validate Prisma and run contract/tenant tests; keep workflow unchanged.

### Task 2: Domain preview and safe mutations

**Files:** `src/ai/ai-domain.service.ts`, `src/ai/ai-domain.service.spec.ts`, `src/groups/groups.service.ts`, `src/sim-codes/sim-codes.service.ts`, `src/sims/sims.service.ts`.

**Interfaces:** Produces `AiDomainService` specified above; consumes Task 1 contracts and existing services.

- [x] Write failing tests for ambiguous/deduplicated exact identifiers, unrelated members, before/after status, frozen scope, cascade, and read-only source fields.
- [x] Extend existing domain methods with optional transaction clients; add partial membership operations and internal-status assignment preserving source fields.
- [x] Implement prepare/review/execute/exportRows; reject unresolved identifiers or oversized actions; snapshot affected relations/cascade and freeze UUIDs.
- [x] Run focused domain tests; query reads on one transaction remain sequential. No OpenAI calls.

### Task 3: Durable action/conversation API

**Files:** `src/ai/ai-actions.service.ts`, `src/ai/ai-conversations.service.ts`, `src/ai/ai.controller.ts`, `src/ai/ai.module.ts`, corresponding tests, `src/app.module.ts`.

**Interfaces:** Consumes Tasks 1/2 and runtime from Task 4; exposes shared HTTP contract.

- [x] Write failing tests for account isolation, expiry, idempotent confirm, stale commit, repeated requestId and late-turn output.
- [x] Implement short serializable confirmation transaction with tenant predicate and row locking, bounded serialization retries and atomic results; no external API inside transactions.
- [x] Implement DB conversation leases, per-account active lease protection and message idempotency; persist previews only after valid model completion, expire abandoned turns without replay.
- [x] Wire JWT-protected DTO-validated endpoints and safe errors. Re-fetching never executes actions.
- [x] Run focused tests and API build.

### Task 4: LangChain runtime and configuration

**Files:** `src/ai/ai-agent.service.ts`, `src/ai/ai-agent.service.spec.ts`, `src/ai/ai-limits.ts`, `src/config/configuration.ts`, `.env.example`, `README.md`.

- [x] Test model/tool limits and missing-key behavior with fake model, no paid calls.
- [x] Implement LangChain ChatOpenAI tool loop: bounded search, export column catalog, prepare_action; no write/confirm tool.
- [x] Keep full previews outside model context; strictly validate tool input; use minimal summaries, bounded history, deadline/abort and account/process/rate guards.
- [x] Add server-only key/model config and instructions for local/production startup migration; unavailable AI must not prevent API startup.
- [x] Run runtime tests, nearest affected suite and build.

### Task 5: Ant Design assistant and shared Excel generation

**Files:** dashboard `src/api/ai.api.ts`, `src/components/AI/*`, `src/components/Layout/AppLayout.tsx`, `src/utils/simExport.ts`, `src/pages/SimManagement.tsx`, focused `tests/*ai*.test.mjs` and export tests.

**Interfaces:** Consumes the shared HTTP shapes above; no backend edits in this task.

- [x] Add API wrapper with 60-second chat timeout and runtime-safe errors; create responsive accessible assistant entry/dialogue.
- [x] Implement conversation history/reload, processing-only status polling, column choice, actual paginated backend previews, confirm/cancel and recovery after request failure.
- [x] On success invalidate affected query roots; ensure auth change clears UI and late results cannot display prior-account data.
- [x] Extract existing Excel column formatter for manual+AI use. Export only approved columns with phone/IMSI text and no formulas; never assert success before file creation.
- [x] Add focused behavior/export tests and run dashboard build/tests. Follow `ui-ux-pro-max` and existing Ant Design patterns.

### Task 6: Integration, review and handoff

- [x] Run targeted backend suites, Prisma validation, both builds and dashboard tests; inspect every result.
- [x] Fresh review focuses on tenant isolation, immutable Vinaphone fields, approval bypass, race/idempotency and export completeness; fix material findings with regression proof.
- [x] Update plan ledger and local setup docs. Report exact verified results and the unperformed live DB/OpenAI smoke tests.
- [x] Leave concrete changes reviewable in shared workspace; do not push, merge or deploy.

## Execution record — 2026-11-28

- Implemented backend + dashboard in the shared feature checkout; existing unrelated documents preserved. No push, merge or deployment.
- Backend: 21 suites /124 tests passed, including9 real PostgreSQL integration tests on a disposable container; both gateway and dashboard builds passed. Frontend:16 tests passed and responsive fixture smoke completed (375px, landscape, desktop).
- All35 migrations applied from scratch on the disposable DB; Prisma migrate diff reported no differences. Application DB untouched; test container removed after verification.
- Actual LangChain/OpenAI transport smoke used2 mocked HTTP responses and produced only a proposal; no live API quota consumed.
- Regression proof: Prisma raw SQL serialization errors use driverAdapterError.cause.originalCode40001 underP2010; bounded retry now covers this plusP2034 and deadlocks. Concurrent confirmations execute once.
- Regression proof:10/11digit local M2M phone formats normalize consistently with84/+84; exact IMSI collisions block. Standard text blocks are displayed while reasoning blocks are excluded.
- Fresh independent review found no important correctness/security issues. Final full suite revalidated changes. Dashboard build retains its existing large-bundle warning.
- Required user setup: server OPENAI_API_KEY + OPENAI_MODEL; apply migration to intended local DB via npm run db:deploy. Production keeps existing Docker startup migration and unchanged deploy workflow.

## Local verification — 2026-11-28

- Backed up the existing local PostgreSQL database, then applied the pending AI migration. Backup: `/private/tmp/vinaphone-before-ai-local-check-1795804096111.dump`. Existing application data and its Docker volume were retained.
- Tested the authenticated dashboard at `http://localhost:5174` against the local gateway and the configured real OpenAI model. The user authorized testing with two existing SIMs and confirmed deletion of the three disposable test groups/codes.
- Fixed a live-model failure: the installed LangChain adapter sent `max_tokens` for `gpt-6-luna`, which the model rejects. Explicit Responses API transport now uses `max_output_tokens`. A regression test exercises the installed adapter for both `gpt-4.1-mini` and `gpt-6-luna` without external calls. Also removed an unused JSON-schema destructuring binding flagged by ESLint.

### Verified on the UI

- Group and SIM-code creation, renaming and descriptions; previews show actual identities and before/after values. Typing agreement in chat does not execute a proposal; the separate confirmation button is required.
- Add/remove individual SIMs using phone, source IMSI and internal IMSI; unrelated members/groups are retained. A request containing two identifiers for the same SIM affects one row.
- Change internal statuses for two SIMs. Setting one SIM to Mới keeps its code, groups, usage, activation date and source Vinaphone status. Source-field edits are refused; nonexistent SIMs and removing a nonmember do not create an actionable proposal.
- Pending proposals and history survive reload. Editing a group in another tab makes its prior proposal stale and prevents overwriting the newer description. An expired export proposal cannot be executed again.
- Export without columns asks for them; the checkbox picker creates the requested four-column, two-row proposal. Export and retry both reach the prepared-data state without browser-console errors. The browser automation could not capture the Blob download for filesystem inspection; workbook serialization, exact columns, identifier text types and formula safety are covered by automated tests.
- Delete one populated group, one populated SIM code and one empty group through their explicit previews and confirmation buttons. SIM records, unrelated groups and source fields remain intact. Deleted only the disposable test objects; restored both SIMs to their original Test new code and Chờ khoá status.

### Automated verification

- Full gateway suite: 22 suites / 126 tests passed, including 9 real PostgreSQL tests on a separate disposable database. The sandbox initially blocked the loopback DB connection; rerunning with local-network permission passed.
- After the lint-only schema cleanup: adapter/runtime suites passed (7 tests), relevant ESLint checks passed, and the gateway build passed again.
- Broader `eslint src/ai` is not clean: 415 errors / 36 warnings, primarily unsafe `any` usage and async test mocks without `await`. These remain separate from the passing runtime tests/build; this verification does not claim a clean module-wide lint gate.
- Dashboard: all 16 tests passed; production build passed with its existing bundle-size warning.
- Removed the disposable synthetic PostgreSQL container/volume and temporary synthetic JWT state after testing; retained the application database backup.
- Local gateway, dashboard and application database remain running for manual testing. No push, deployment or deploy-workflow change.
