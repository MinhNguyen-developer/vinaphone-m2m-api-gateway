# AI Query and Statistics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship paginated chat search, combined SIM filters, account-scoped statistics and explicit fuzzy resource selection without changing sync or CRUD confirmation permissions.

**Architecture:** Keep the existing NestJS agent and durable message/lease pipeline. A bounded query service and a shared resource resolver own read semantics, validation and target provenance; assistant JSON payloads hold read descriptors and unresolved intents. The dashboard renders result/selection cards inside the corresponding message and pages directly through authenticated APIs.

**Tech Stack:** NestJS, Prisma/PostgreSQL, Zod 4, LangChain/OpenAI, React, TanStack Query, Ant Design.

**Spec:** `docs/superpowers/specs/2026-11-30-ai-query-statistics-design.md` (including fuzzy amendment).

## Global Constraints

- Account from JWT/tenant context only; never accept accountId for authorization.
- No Vinaphone/OpenAI calls using real SIM data during tests. No migrations, dependencies, sync changes, deploy workflow changes, push or deployment.
- Page default 20, sizes 20/50/100, max 100, max page 100000; database timeout 10 seconds/read and Repeatable Read per page.
- AND fields, OR values, at most 5 OR branches, 20 conditions and 20 values/set. No arbitrary SQL/Prisma fields from input.
- Monthly usage uses MonthlyDataUsage only, one explicit YYYY-MM month. No usedMB fallback, owner/member sum mixing, missing-to-zero conversion or invented freshness.
- Fuzzy groups/sim_codes only, top 5, inspect at most 2000 resource names, no automatic candidate selection. Existing SIM write identifiers remain exact.
- Model cannot confirm choices or CRUD. A verified UI choice only resumes a frozen intent; CRUD still requires its existing confirmation preview.
- Existing request identity, account lock, lease/CAS, cleanup and archived-session rules remain authoritative. Reads do not refresh lastActivityAt.
- Result/choice JSON payload version 1, at most 8 query descriptors/turn and 64 KiB total persisted read/choice payload.
- Work in the user's existing feature checkouts. Preserve the approved spec amendment and all existing source changes. Task commits may be created; never push.

## Review Focus

- New resource names must not silently replace a missing VN37 with VN38, including attempts to submit the candidate UUID directly: Task 1 resolver tests and Task 2 agent/choice tests.
- Monthly 0, null, missing, negative and owner values need different count/sum behavior: Task 1 PostgreSQL integration fixtures.
- Overlapping internal groups must not multiply totals or lose empty/null buckets: Task 1 aggregate integration tests.
- A duplicate selection with a new requestId must recover its original turn, even when a response is lost: Task 2 transaction/HTTP tests.
- Paging errors/account switches must not show previous-page or previous-account rows under new labels: Task 3 state/API/card tests.

## Shared Interfaces

These names are binding across tasks; detailed internals remain with the owning task.

- Backend `src/ai/ai-query.types.ts` exports `AiQueryInput`, `AiLookupContext`, `AiTargetBinding`, `AiQueryPage`, `AiQuerySummary`, `AiStoredQuery`, `AiResolutionView`, `AiStoredResolution`, `AiResourceSelection`, `AiReadIntent`.
- `AiQueryInput`: `kind: 'search' | 'statistics'`; `resource: 'sims' | 'groups' | 'sim_codes'`; optional `query`, `filters`, `anyOf`, `month`, `metric: 'count' | 'monthlyUsage'`, `groupBy: 'status' | 'vinaphoneStatus' | 'simType' | 'sogIsOwner' | 'group' | 'simCode' | 'ratingPlan'`, `sort: { field: string; direction: 'asc' | 'desc' }`, `top: number` (1..1000). Validate kind/resource/metric/groupBy/sort combinations, not only field names.
- SIM filters: `phone`, `imsi`, `internalImsi` as `{value, match:'exact'|'contains'}`; `statuses`, `vinaphoneStatuses`, `simTypes`, `sogRoles: ('owner'|'member'|'unknown')[]`, `systemStatuses`, `productCodes`, `contractCodes`, `groups` (name/UUID), `groupMatch:'any'|'all'`, `simCodes` (code/UUID), `ratingPlanIds`, `ratingPlanNames`, `usedMB`, `monthlyUsedMB` as `{min?,max?}`, `firstUsedAt`, `activatedAt` as `{from?,to?}`. Unknown/empty/invalid conditions rejected. Month required for monthlyUsedMB or monthly sort.
- `AiLookupContext = { userText: string; bindings: AiTargetBinding[] }`; binding contains `slot`, `resource:'groups'|'sim_codes'`, `requested`, `id`, `label`. Slots identify paths such as `target`, `selection.target`, `scope.target`, `filters.groups.0`, `anyOf.0.simCodes.0`, `query`.
- `AiQueryPage = {version:1,id,title,description,columns:{key,label}[],rows:Record<string,string|number|null>[],total,page,pageSize,readAt,notices:string[],summary:{key,label,value:number|null,unit?:string}[]}`. Each row has stable `id`. Numeric identifiers always strings.
- `AiQuerySummary = {id,title,description,readAt,total,notices,summary}`. `AiStoredQuery = {version:1,id,input:AiQueryInput,context:AiLookupContext,initial:AiQuerySummary}`; never persist the entire result set.
- `AiResolutionView = {id,resource,requested,slot,candidates:{id,label,simCount:number}[],notices:string[],status:'pending'|'selected',selectedId?:string}`. Internal `AiStoredResolution` additionally holds `version:1,intent:AiReadIntent,context:AiLookupContext,importId?:string,selection?:{candidateId,requestId}`.
- `AiReadIntent = {type:'query',input:AiQueryInput} | {type:'command',command:AiCommand}`. The frozen input is stored server-side; the client never submits an edited intent.
- `AiResourceSelection = {sourceMessageId:string,resolutionId:string,candidateId:string}`; optional field `selection` in the existing JSON and streaming message body, carried in pending-request identity/retries.
- SSE envelope conversationId/requestId always identify the incoming transport request. A result event may add `canonicalRequestId?: string` (UUID) when selection recovery returns an earlier turn; never replace envelope requestId or relax frame identity checks. The UI may use canonicalRequestId for pending/history recovery, never to auto-replay a turn.
- `AiResourceResolverService.resolve(resource,target,slot,context,db?) -> Promise<AiTargetBinding>`; `verifyChoice(view,candidateId,db?) -> Promise<AiTargetBinding>`. Throws exported `AiResolutionRequired` carrying `view:AiResolutionView` when literal target is missing/ambiguous. A target with no literal evidence in userText and no verified binding is rejected, not auto-selected from model history.
- `AiQueryService.execute(input, context, page=1,pageSize=20,id?) -> Promise<{stored:AiStoredQuery,result:AiQueryPage}>`; `read(stored,page=1,pageSize=20) -> Promise<AiQueryPage>`. Runtime-validates both incoming and saved descriptors. Returns resulting context with verified exact bindings in stored.context.
- `AiAgentResult` adds `queries?: AiStoredQuery[]`, `resolution?: AiStoredResolution`; `AiMessageView` adds `queryResults?: AiQuerySummary[]`, `resolution?: AiResolutionView`. Internal intent/context never leak through messageView.
- API: `GET /ai/conversations/:id/messages/:messageId/results/:resultId?page=&pageSize=`; response AiQueryPage, every ID checked against tenant and the completed assistant payload. Query params may only page, never replace filters.

---

### Task 1: Bounded query engine and resource resolver

**Files:** Create `src/ai/ai-query.types.ts`, `ai-query.schema.ts`, `ai-query.service.ts`, `ai-query-sql.ts`, `ai-resource-resolver.service.ts`, focused schema/resolver/query specs and `ai-query-postgres.integration.spec.ts`. Modify no agent/controller/domain/frontend code in this task.

**Interfaces:** Consumes PrismaService, tenant context, existing AiCommand/AiColumn; produces all Shared Interfaces through AiQueryService and AiResourceResolverService. Query SQL helper owns explicit columns/conditions/aggregates; resolver owns names/provenance/fuzzy. No generic query-builder extension API.

- [x] Write focused failing tests for strict filter validation (false/0/null, invalid calendar/month/range, conditions/OR bounds), literal-evidence/UUID bypass, VN37 exact vs VN38 candidate, normalisation ambiguity, >2000-resource refusal and choice staleness.
- [x] Run `npm test -- --runInBand ai-query.schema ai-resource-resolver`; record the expected RED output.
- [x] Implement schema and resolver. Literal evidence uses Unicode-normalised case/whitespace matching with identifier boundaries, never an unescaped regex. Fuzzy diacritic folding is ranking-only. Freeze/verify candidate label and ID, never trust model-supplied binding state.
- [x] Write query-service tests and opt-in PostgreSQL tests with >20 A records, matching B records, overlapping/empty groups, null buckets, and monthly 0/null/missing/negative/owner/member rows. Assertions: global sorting/count, AND/OR/group all, UTC+7 end-date boundaries, top limits, exact tenant filtering on every SQL relation, coverage, separate owner summary, and null aggregates when no valid usage.
- [x] Implement parameterized SQL/Prisma read queries and DB-side aggregates. Keep count/rows/summary in a bounded RR transaction with SET LOCAL statement_timeout. Whitelist order expressions; use deterministic row/bucket IDs. Database aggregates operate on the full distinct matched SIM set. No N+1, all-SIM fetch/group in JS, or unsafe SQL interpolation.
- [x] `execute` produces a UUID/descriptor and initial summary. `read` revalidates descriptor/context/bindings, executes same query and preserves result ID; stale binding returns an explicit conflict. Name resolution can throw AiResolutionRequired without broadening scope.
- [x] Run focused tests, entire backend unit suite and `npx tsc --noEmit`. Existing opt-in DB tests may skip until Task 4 creates a disposable database. Record exact skipped evidence, not a false pass claim.
- [x] Self-review and commit only Task 1 code/tests; write report with RED/GREEN evidence and commands. Do not stage spec/plan files.

### Task 2: Agent tools, durable results, safe selection and HTTP

**Files:** Modify `src/ai/ai-agent.service.ts`, `ai-domain.service.ts`, `ai-conversations.service.ts`, `ai.controller.ts`, `ai.module.ts`, `ai.types.ts`, `ai-stream.types.ts`, `dto/ai-request.dto.ts`, existing AI tests/test utilities as needed; create `ai-query-persistence.spec.ts` and choice/HTTP integration tests. Split bounded payload/selection helpers to `ai-query-payload.ts` or `ai-resource-selection.ts` if needed rather than duplicating claim/finish pipelines.

**Interfaces:** Consumes Task 1 Shared Interfaces. Produces wire message/API fields above. Extend AiTurnContext with `userText?:string`, `bindings?:AiTargetBinding[]`; production agent paths always receive server-origin user text. Existing internal domain.review/execute continue using frozen resolved commands.

- [x] Write RED tests: tool schema exposes paging/filter/statistics; no month asks back; saved results survive get/retry; foreign message/result blocked; payload >64 KiB/8 descriptors refused. Add bypass test: raw user VN37, model prepares VN38/its UUID -> no action.
- [x] Wire query service/resolver in module. Expand search_resources schema preserving old resource/query calls; add query_statistics tool, include safe tool descriptions and updated prompt. Public samples to model max 5 rows; total/summary/notices authoritative. No arbitrary SQL, tool confirms or forged selections. Trace name allowlist adds query_statistics.
- [x] Domain target resolution uses the shared resolver/context for command target, source-group selection, export group/code scope. Record exact target bindings for subsequent slots. For write commands carrying identifiers, verify each identifier has full-token evidence in server-origin user text (allow existing phone-format normalization); an identifier expanded from a partial search result is not user-selected. Group/import scopes use their validated server selection instead. Test typed partial/wrong-one-digit input followed by model-emitted full identifiers: no action. Keep legacy direct domain-test calls and action snapshot review behavior compatible without weakening the production agent boundary.
- [x] Catch AiResolutionRequired as a terminal clarification result for the current validated query/command; retain frozen intent/context/importId. Stop the model loop immediately; never also return prepared action. For CRUD success, suppress intermediate read cards as specified.
- [x] Persist versioned queries/resolution within assistant payload in finish transaction after lease CAS; validate bounds/schema. messageView only exposes summaries/public choice data. Endpoint pages a stored completed assistant result after full account/conversation/message/result verification, without calling model or refreshing lastActivityAt. Apply the installed ThrottlerGuard to the new read endpoint with the existing app configuration (100 requests/minute); configuration alone does not enforce it. HTTP test modules importing AiModule must supply ThrottlerModule configuration as production already does.
- [x] Add strict nested selection DTO to both message transports. During existing serialized claim, verify the source resolution and candidate, canonicalise selection content server-side, reject edited intent/import context. CAS mark selected and remember requestId before creating the new user turn. Same reference+candidate with any requestId returns original turn; different candidate on consumed reference conflicts. Selection source failure/archive/stale label cannot prepare actions.
- [x] Preserve the missing-month question flow with an internal owned-source marker: an immediately following month-only reply restores only original read evidence, validates month from the new reply, and cannot prepare writes. Test JSON/SSE two-turn continuation, foreign/failed source, arbitrary assistant wording and freeform new request; do not add public DTO or infer authority from text generated by the model.
- [x] Resume frozen query/command deterministically using verified bindings (no model call is necessary). Reuse normal finish/fail/lease handling. If a second slot needs selection, persist the next clarification with prior verified bindings; do not execute query/prepare until every required slot resolves. SIM identities and operation/filters remain from the original intent. User still confirms any resulting CRUD preview.
- [x] Run focused RED/GREEN tests then entire backend suite, typecheck, DTO/HTTP checks. Test JSON and SSE transport, lost response, concurrent duplicate choices, selected metadata disclosure, cleanup/archive, name mutation and two accounts. Update old test constructor doubles only for new dependency/fields, keep their original assertions.
- [x] Self-review and commit Task 2 code/tests only; detailed report with exact evidence.

### Task 3: Chat result and resource-choice UI

**Files:** Modify dashboard `src/api/ai.api.ts`, `src/api/ai-stream.ts`, `src/components/AI/AiAssistantPanel.tsx`; create `AiQueryCard.tsx`, `AiResourceChoice.tsx` and focused API/state/card tests. Minimal CSS in existing AI styles only if necessary.

**Interfaces:** Mirror public AiQueryPage/AiQuerySummary/AiResolutionView/AiResourceSelection wire types; never copy internal intent/context into UI. `aiApi.getQueryResult(conversationId,messageId,resultId,page,pageSize,signal?)`; extend message send/stream/pending body with optional selection. Existing `send(content,retry=false)` may take a third selection argument; retries preserve the whole body.

- [x] Write RED tests for direct authenticated paging (no send/stream call), query-page isolation, selection metadata identity, retry and malformed/stale/error state. Include a real card interaction proof using the existing React test loader where feasible; never assert source text.
- [x] Render each query card and pending resolution in its assistant message. Query card uses Card/Collapse, Table with server columns/plain text, total/pageSize, readAt/current-data notice, summary and data-quality notices. Request on open/page with useQuery; no polling. Error must hide stale-page rows; out-of-range total returns to a valid page; 20/50/100 controls reset page.
- [x] Resource choice shows requested name and each candidate label/count with explicit Choose button, no default candidate. Keep-original/re-enter button focuses composer without selecting. Disabled during active turn/archived/selected; selected result displays selected label. `onChoose` calls existing send pipeline with sourceMessageId/resolutionId/candidateId, preserving identity after lost response; no direct CRUD call.
- [x] All async UI uses account/unmount guards and AbortSignal. Extend SSE tool-name validation to query_statistics; production trace policy unchanged. Existing streaming draft, imports, export choice, action Collapse, session management and dashboard split panel remain intact.
- [x] Run focused tests, all frontend tests, build, scoped ESLint and git diff --check. Compare pre-existing lint findings to baseline; do not refactor unrelated effects.
- [x] Self-review and commit only frontend Task 3 code/tests; report results and concerns.

### Task 4: Disposable PostgreSQL and end-to-end proof

**Files:** Existing/new AI PostgreSQL integration specs from Tasks 1/2; add narrowly necessary regression tests for any gap exposed by the end-to-end exercise. Update this plan's progress ledger, not product scope.

**Interfaces:** Consumes all previous tasks; verifies cross-layer result/selection payload and the authenticated APIs actually used by the dashboard.

- [x] Provision a disposable PostgreSQL database/container with the same schema; never migrate, truncate, cleanup or rewrite the user's application DB. Use AI_TEST_DATABASE_URL and current Prisma schema to set up the isolated database.
- [x] Run real PostgreSQL tests for query aggregates/filters/tenant and the HTTP pipeline with fake model. Test timeout/rollback and selection replay using real transaction/JSON semantics.
- [x] Browser smoke through CUA with synthetic data: >20 rows, next page, pageSize, error/retry, blank results, monthly incomplete data, narrow/wide split panel, VN37->VN38 choice, resulting preview/cancel, reload and archived state. No real SIM data sent to OpenAI; use a temporary fixture/adapter if necessary and remove it afterward.
- [x] Run complete backend/frontend suites, typecheck/build as appropriate (do not delete a running backend watch's dist), scoped lint and diff checks. Record existing failures separately and fix regressions within this feature.
- [x] Whole-branch fresh review per SDD skill, then one evidence-backed fix pass for important findings. Confirm no upstream calls, migrations, dependency/deploy/sync changes or push. Present completed behavior, tests, data-source limitations and local commits to user.

## Execution decisions

User explicitly requested implementation of the reviewed design; proceed through this plan without another approval stop. Use subagent-driven implementation/review task gates and preserve the user's current feature checkout. Existing installed dependencies are reused; do not npm install as routine setup. Any deviation is recorded in the progress ledger with its reason and impact.
