# AI assistant phase 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Support group/import scopes, chronological collapsible actions, persistent imported identifiers and account-scoped session retention.

**Architecture:** Extend the existing proposal/confirm boundary. Resolve group and import selections on the server, persist only validated identifier rows, and attach action cards to their assistant messages. Session mutations and action commits share conversation-first locking; an hourly Nest scheduler removes only eligible conversations.

**Tech Stack:** NestJS, Prisma/PostgreSQL, LangChain, React, Ant Design, existing SheetJS with bounded worker parsing.

**Spec:** `docs/superpowers/specs/2026-11-28-ai-assistant-phase-2-design.md` (user approved).

## Global Constraints

- JWT account isolation; immutable source fields; explicit preview/confirm; atomic/idempotent writes; 15-minute proposal TTL.
- 500 SIMs/write, 2 MiB/file, 500 nonempty imported rows, 5-second parsing deadline; no raw file persistence.
- Retention: 72 elapsed hours, hourly cleanup; archived sessions exempt; reads/polling do not touch activity.
- Keep phase-1 APIs and legacy identifiers usable; additive schema only; leave deploy.yml unchanged.
- Preserve existing uncommitted work in the shared feature checkouts; no push/deploy. Local real data is not used for cleanup tests.

## Review Focus

- A group gaining a member after preview must stale the entire action (Task 1).
- A file row containing valid phone plus a different SIM's IMSI must block import (Task 2).
- A lost upload/message response must reuse request identity and preserve the selected dataset (Tasks 2, 4).
- Concurrent delete/archive/confirm must not write business data after a session was removed (Task 3).
- Old history beyond 20 actions must remain associated with the correct message and no duplicate approval (Task 4).

## Task 1: Selection schema and group scopes

**Files:** gateway `src/ai/ai.types.ts`, `ai-command.schema.ts`, `ai-domain.service.ts`, `ai-agent.service.ts`, their focused specs.

**Interfaces:** `AiSelection = {type:'group';target:string}|{type:'import';importId:string}`; existing identifiers stay accepted. `AiTurnContext = {conversationId:string; importId?:string}`. `prepare(command, context?)` resolves selections; `ResolvedAiCommand.sourceGroupId?`/`sourceImportId?` and frozen simIds drive review.

- [x] Write/run failing schema tests for legacy/new inputs, mixed sources and malformed scope.
- [x] Write/run failing domain tests: whole group without identifiers, empty/oversize group and new member making snapshot stale.
- [x] Implement bounded account-scoped group resolution and snapshot recheck; update agent tool description/prompt.
- [x] Run domain/schema/runtime suites; expected all pass.

## Task 2: Persistent validated imports and migration

**Files:** gateway `prisma/schema.prisma`, new additive migration, `src/prisma/tenant-scope.ts`, new `src/ai/ai-imports.service.ts`/`ai-import.schema.ts`/`ai-imports.service.spec.ts`; domain/agent/conversations/controller/module/types.

**Interfaces:** `AiImportRow={row:number;phone?:string;imsi?:string;internalImsi?:string}`. `create(conversationId, requestId, filename, sheet, mapping, rows)` persists immutable verified rows and returns summary; `list(conversationId,page,pageSize)` returns metadata. Domain resolves an import only when its UUID matches current turn context and conversation.

- [x] Add failing input/resolution tests: strict row fields, conflicting identifiers, unknown SIM, duplicate SIM, >500 rows, leading zeroes and idempotent mismatch.
- [x] Add `archivedAt`, `lastActivityAt`, `AiImport` and composite tenant FKs/indexes. Backfill last activity from conversation/messages/actions; preserve business data. Generate client.
- [x] Implement transactional import verification, account-scoped retry identity, bounded list and same-SIM row checks; integrate selected import metadata into messages and model context without all rows.
- [x] Run focused tests, Prisma validate and API build; expected pass.

## Task 3: Session lifecycle, retention and conversation locking

**Files:** gateway conversations/actions/controller/DTO/module; new `ai-session-lock.ts`, `ai-cleanup.scheduler.ts` and lifecycle specs; PostgreSQL integration specs.

**Interfaces:** conversations `archive(id, archived)`, `remove(id)`, `cleanupInactive(now)`; list adds archived bucket. Shared `lockConversation(tx, accountId, id)` before action locks. Last activity updated on real mutations, never GET/lease recovery.

- [x] Add failing retention/lifecycle tests: cutoff, archived protection, read/poll immunity, unarchive, live lease and tenant 404.
- [x] Implement archive/delete, mutation activity, message-action association and hourly batched tenant cleanup with locking/rechecks. Preserve expired-lease CAS.
- [x] Rework action lock ordering to conversation→action; record activity in successful mutations and avoid touching activity on idempotent retries.
- [x] Exercise real PostgreSQL: migration preservation, import tenancy, concurrent confirm/delete/archive and duplicate cleanup. Expected no partial/cross-account writes.

## Task 4: Dashboard timeline, imports and session controls

**Files:** dashboard `src/api/ai.api.ts`, `src/components/AI/AiAssistantDrawer.tsx`, `AiActionCard.tsx`, `assistantState.ts`, `assistant.css`; new `AiImportDialog.tsx`, `simImport.ts`, `simImport.worker.ts`; focused tests.

**Interfaces:** API summaries include archivedAt/lastActivityAt/import metadata; send accepts optional importId. `readImportFile(buffer, filename, options)` returns bounded sheet preview; `extractImportRows(preview,mapping,headerRow)` retains row numbers and exact strings.

- [x] Add failing functional tests with real Excel/CSV buffers for zeroes, safe numbers, quoted/BOM CSV, formula rejection and 501st data row. Add action-association test with >20 turns and retry/import identity.
- [x] Implement bounded worker file parsing; sheet/header/mapping preview; JSON import submission and selectable persisted dataset chip. No raw file upload.
- [x] Render actions directly after their associated message using Ant Collapse, auto-close once on terminal status, lazy detail mounting; preserve explicit confirmation and recovery.
- [x] Add archive filter/actions/delete modal, keep account switch/request guards and reset selected import on conversation change.
- [x] Run dashboard tests/build and lint changed production files; expected pass.

## Task 5: Final verification and local smoke

**Files:** focused integration tests, README, this execution ledger.

- [x] Run API suite against disposable PostgreSQL, dashboard suite, Prisma validation/migration diff and both builds. Check changed-file lint and report inherited phase-1 debt separately.
- [x] Backup then apply only additive migration to the intended local application DB; restart local API. Do not delete real sessions to demonstrate retention.
- [x] UI smoke: whole-group preview (cancel), import fixture/reload/reuse, correct Collapse timeline, archive/unarchive; delete only explicitly disposable fixture sessions if authorized.
- [x] Fresh independent final review against spec and current uncommitted changes; fix important findings with focused regression proof.
- [x] Record exact outcomes and limitations; keep local app running, remove disposable test resources; no deploy/push.

## Execution ledger

- Ruling: continue in the existing `feature/adjust-and-optimize` checkouts — phase 1 is uncommitted and the user's authenticated local UI runs here; do not move or lose that baseline. Keep progress here rather than git-only commit artifacts. Do not commit the user's combined work implicitly.
- Ruling: execute inline under the user's approval to plan and implement; no additional plan-approval round. Use one fresh reviewer at completion.
- Pre-flight: Tasks 1→2 share selection/context types; Tasks 2→3 share conversation/import schema and tenant scope; Tasks 2/3→4 share DTO/metadata and action-message association. Interfaces above match the approved spec.
- Baseline: phase-1 verification recorded 126 API tests, 16 dashboard tests, both builds passing; module-wide inherited lint debt documented in the phase-1 ledger. Recheck focused baseline with Task 1 tests before editing runtime code.

- Tasks 1–4: implementation complete; API 138 tests including 16 real PostgreSQL cases pass, dashboard tests/build checked. Final parser regression/lint/UI smoke in progress.
- Ruling: SheetJS official0.20.3 replaces0.18.5 due prototype-pollution/ReDoS advisories in the new untrusted-file path. Keep original export behavior verified.
- Ruling: file parsing is further bounded by20MiB expanded ZIP,10,000 physical rows,256 columns and150,000 cell records before materialization; out-of-budget files reject wholly. Native worker still enforces5s. Reviewer repros for sparse/misdeclared dimensions and CSV dialect ambiguity have regression coverage.
- Migration preservation: fixture DB at phase1 schema migrated forward; one existing SIM/message/action retained and lastActivityAt correctly backfilled from latest action (2026-11-22). Prisma migrate diff: no differences.
- Local DB backup: `/private/tmp/vinaphone-before-ai-phase2-1795810871038.dump` (mode600, archive list verified).

## Final verification — 2026-11-28

- API: **24 suites / 138 tests passed**, including 16 opt-in tests against real disposable PostgreSQL. Covered HTTP import/archive/delete and auth/DTO checks, conflicting identifiers, idempotent upload, tenant/session/turn import binding, archive retention, cutoff/read immunity, live/expired leases, confirm/delete and archive/cleanup races, and historical actions beyond the old20-action window. API build and Prisma validate passed; migration diff reported no differences.
- Dashboard: **25 tests passed**, including real XLSX/XLS zero-padding and sheet selection, unsafe integer/formula rejection, BOM/quoted CSV, oversize rows/ZIP expansion, sparse CSV, false XLSX dimensions and CSV quote/delimiter budget bypass regressions. Production build passed with the existing large-chunk warning.
- Lint: no errors/warnings in new backend production files, agent/DTO files, all AI frontend components and AI API client. This is a focused check, not a claim that inherited phase-1 unsafe-any/test-mock debt across the entire API has been cleaned up.
- Independent review found one Important (full-sheet work before row cap) and one Minor (stale Collapse header after recovery GET). Both fixed; Important CSV mismatch follow-up reproduced RED then passed after counting physical newlines independently of CSV dialect. Reviewer confirmed no blockers in recheck.
- Applied only `20261128100000_ai_assistant_phase2` to the backed-up local application DB and restarted API with Node20.19.6; dashboard uses Node22.23.2. Gateway/frontend/application PostgreSQL remain running.
- Authenticated UI: “Gỡ toàn bộ SIM khỏi nhóm TEST” produced the exact two-member preview without requesting identifiers. Cancelled it. Uploaded UTF-8 CSV through native file chooser, confirmed auto-mapping/row preview and server verification, prepared a group from the selected import, reloaded and recovered both import and pending proposal, then cancelled. No business mutations were confirmed.
- UI timeline: cancelled actions collapse at their own assistant turns before the next user message; keyboard Enter expands/collapses. Archived session retained its import and could still chat, then unarchived. Delete modal opened and was cancelled; permanent deletion and cleanup execution were validated only in disposable PostgreSQL. Mobile375×812 inspected; viewport override reset.
- Read-only application DB check: group TEST still has2 members, unconfirmed demo group count0, imported dataset has2 structured rows /2 unique SIMs. Kept the demo session/import so the user can inspect it; did not run cleanup manually on application sessions.
- Updated README with retention/upgrade behavior and official parser source. No deploy workflow changes, commits, push or deployment.
