# AI Assistant Phase 3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Hoàn thiện kéo thả file, operational trace local/staging và streaming chat trên panel hiện tại.

**Architecture:** Một turn vẫn do AiConversationsService sở hữu; callback chỉ quan sát tiến trình, không sở hữu lease hay thực thi. Controller đóng gói SSE, frontend phục hồi bằng bản ghi DB. Import dùng nguyên worker/dialog hiện có.

**Tech Stack:** NestJS, LangChain ChatOpenAI Responses, native fetch/ReadableStream, React 19, AntD 6.

**Spec:** `docs/superpowers/specs/2026-11-28-ai-assistant-phase-3-design.md`

## Global Constraints

- Account từ JWT/tenant context; không nhận accountId phân quyền từ request.
- Giữ requestId idempotent, account lock, CAS lease, một active turn và giới hạn model/tool/deadline.
- Chỉ explicit confirm mới thực thi CRUD; dữ liệu gốc Vinaphone chỉ đọc.
- Không lưu file gốc, không thêm cron/migration/dependency, không sửa deploy.yml, không commit/push/deploy.
- Giữ toàn bộ thay đổi phase 1/2 đang chưa commit và phiên đăng nhập local.
- Trace chỉ local/development/staging do server quyết định. Không stream reasoning, prompt, token hay raw tool results.

## Review Focus

- Client ngắt giữa turn: bản nháp không được coi là kết quả, turn vẫn lưu DB và retry không gọi model lần hai.
- Tool có input sai hoặc bị bịa: không có tool-start giả và không có thực thi/nhận định đã CRUD.
- Production build trên staging: trace vẫn bật theo APP_ENV, production và môi trường lạ không phát trace.
- Frame tách giữa UTF-8/CRLF hoặc thiếu terminal event: client đọc đúng hoặc phục hồi, không tự gửi lại.
- Drop khi bận/nhiều file/URL kéo vào: không đọc dữ liệu ngoài một file hợp lệ và không điều hướng browser.

---

### Task 1: Agent stream và operational events

**Files:** API `src/ai/ai-agent.service.ts`, `ai-stream.types.ts`, `ai-agent.service.spec.ts`, `ai-model-transport.spec.ts`.

**Interfaces:** `AiAgentService.run(history, context?, emit?: (event: AiAgentEvent) => void): Promise<AiAgentResult>`; events `text {text}`, `reset`, `activity {id,name,phase,label,status?,elapsedMs?,count?}`.

- [x] Write/run failing tests: incremental text before provider completion; no reasoning; reset tool-round draft; prepared result uses safe confirmation text; only validated supported tools emit start/end; failure marks real operation failed, no raw result/secret.
- [x] Replace invoke loop with installed model.stream and chunk concatenation, retain budgets and deadline. Emit bounded text (6,000 chars per answer), real model/tool start/end. Stop raw text emission once proposal prepared.
- [x] Run agent and real adapter transport tests against fake Responses SSE (no network), then suite.

### Task 2: Authenticated SSE và durable completion

**Files:** API `src/ai/ai-conversations.service.ts`, `ai.controller.ts`, `ai-stream.ts`, stream specs; `src/config/configuration.ts`, `.env.example`, README.

**Interfaces:** New POST `conversations/:id/messages/stream`, existing AiMessageDto. SSE event `turn`, JSON `{conversationId,requestId,...AiStreamEvent}`. Add `ready {debug}`, `accepted`, `result {status}`, `error {status,message}`.

- [x] Write/run failing tests for events only after successful claim, replay without model, no emissions to foreign tenant, result after persisted messages/action, throwing observer cannot fail turn; disconnected/slow client still completes; trace gate whitelist and sanitized errors.
- [x] Extend send with optional observer. Wrap callback so it cannot break persistence. Emit accepted after claim; agent events in same tenant context. Controller owns headers/heartbeat/listeners/output limit; catches errors after SSE opens; filter activities on server before writing. Terminal result comes from send completion.
- [x] Add APP_ENV documentation, leave deploy workflow intact. Response header disables Nginx buffering; heartbeat stays below existing 60-second read timeout.
- [x] Run focused tests and API suite/build.

### Task 3: Frontend stream UI và phục hồi

**Files:** dashboard `src/api/ai.api.ts`, new `src/api/ai-stream.ts`, `src/components/AI/assistantStream.ts`, `AiAssistantPanel.tsx`, `AiActivityTrace.tsx`, `assistant.css`, `tests/ai-stream.test.mjs`.

**Interfaces:** `streamAiMessage(id,body,onEvent,signal)` uses access token header and same requestId. State reducer scoped by requestId contains provisional text and max 32 activity records. Stream ends in result or throws; DB detail remains canonical.

- [x] Write/run failing parser/transport/state tests: split UTF8/CRLF, heartbeat, malformed/overlarge frames, missing result, HTTP auth errors, AbortSignal; request ID mismatch ignored/rejected; trace bounded; reset clears provisional text; no cross-turn mutation.
- [x] Add fetch SSE with 65s bound and cleanup. Preserve old JSON method for compatibility. UI sends through stream, renders current user plus provisional assistant without duplicate persisted messages; only after response fetches final DB/detail/action. On interruption clear provisional answer, refetch/poll existing turn, retain original requestId for uncertain retry. Hide panel does not abort; auth/unmount does.
- [x] Show actual trace Collapse only when server ready.debug=true; distinguish preview preparation and confirmed action execution, no reasoning.
- [x] Run dashboard tests/build/focused lint.

### Task 4: Direct drop vào chat

**Files:** dashboard `src/components/AI/AiAssistantPanel.tsx`, `AiImportDialog.tsx`, new `chatFileDrop.ts`, `assistant.css`, test in `tests/ai-stream.test.mjs`.

**Interfaces:** `getChatDropFile(files: readonly File[], busy: boolean): File` validates exactly one Excel/CSV <=2 MiB. `AiImportDialog.initialFile?: File` enters same parsing flow once.

- [x] Write/run failing tests for file guard: 0/many files, >2 MiB, wrong extension and busy reject; valid one preserves File identity.
- [x] Handle file-only drag/drop on whole chat, show drop overlay, prevent browser navigation. Open existing import dialog with dropped file, create conversation if needed; keep file only until dialog unmount. Do not treat dropped text/URL as commands and do not autosend. Existing upload button stays keyboard fallback.
- [x] Test guard and existing import tests; UI drop, preview/cancel, busy rejection, panel draft persistence.

### Task 5: End-to-end proof và review

- [x] Run both complete unit suites and builds; scoped lint; verify existing real-Postgres AI integration with isolated test DB if required, never reset local data.
- [x] Restart local API using Node20 and current .env without printing secrets. Inspect UI streaming, actual search/prepare trace, import drop/cancel, minimize and navigate during response. Verify DB outcome after disconnect and trace off in production via tests.
- [x] Fresh reviewer reads phase3 baseline-to-current diff, spec/plan and evidence; fix Important/Critical with regression proof.
- [x] Update this ledger with results and final report/config needed. Keep changes uncommitted.

## Progress ledger

- Baseline source snapshot: `/private/tmp/vinaphone-phase3-baseline` (only source/config templates; no .env).
- Working in existing feature checkout because phase1/2 and panel trial are uncommitted and local runtime uses these directories. No worktree/branch/commit/deploy changes.
- User explicitly requested plan + implementation; proceed without an extra approval checkpoint. Native execution chosen for the coupled backend/frontend protocol; one independent final review per executing-plans skill.

- Task 1 implemented: stream-agent tests 3/3 plus existing agent tests 5/5, installed Responses SSE adapter transport 1/1. RED observed before implementation.
- Task 2 implemented: claim/observer test and SSE tests passed; unit suite 136 passed (16 opt-in DB tests pending). Account isolation, idempotency and CAS retained.
- Tasks 3/4 implemented: dashboard 30/30 tests, build and scoped lint passed. Missing modules observed RED before adding stream reader/reducer/drop guard. UI proof pending.
- Disposable Postgres `vinaphone-ai-phase3-tests`, localhost:55439, DB ai_phase3_test; existing 36 migrations applied there only. API local PID58526 stopped and new compiled API started with APP_ENV=local.

- Task 5 proof: API full suite with temporary PostgreSQL passed 27 suites / 152 tests; dashboard 30 tests and both builds/scoped lint passed. UI confirmed live draft before completion, model/search/prepare activities and timings; cancelled preview, no business writes. Navigation/minimize/reopen and reload restored DB result. File chooser/parser UI check pending; direct drop guard covered by unit tests.
- Final review package: `/private/tmp/vinaphone-phase3-review.diff`, baseline snapshot comparison (working changes are intentionally uncommitted).

- Final review: 2 Important, 0 Critical/Minor; report `/private/tmp/vinaphone-phase3-final-review.md`. Both fixed in one pass.
- Final fixed provider EOF/incomplete/failed terminal accepted as success — installed adapter tests observed 3 failing cases RED then GREEN by checking Responses response_metadata.status=completed. Fake provider fixtures now supply real completion metadata.
- Final fixed modal multiple-file truncation — actual dialog callback plus installed rc-upload test observed 1 unexpected arrayBuffer read RED; capture-phase full-list validation now yields 0 reads GREEN. Keeps stale preview cleared on invalid idle selection.
- Final proof: 155/155 API tests with disposable real PostgreSQL, 31/31 dashboard tests, both production builds and scoped new-code lint pass; git diff --check clean; deploy.yml unchanged.
- UI CSV picker/parser preview validated both approved SIMs and inferred phone/imsi mapping; cancelled without persisting import or changing SIMs. Direct drag handler/guard and rc-upload integration tested programmatically; native OS drag into Codex cannot be automated because native Codex app control is disallowed.
- Review boundaries: no deployment/proxy or real production environment was exercised; source gates/headers tested. Live provider UI showed public incremental response and real tool events; no broad semantic correctness claim. Responsive panel/focus/navigation exercised by parent, not repeated by read-only reviewer. No deferred minor findings.

Native OS drag gesture remains unverified manually; all corresponding code and programmatic drop tests are complete.

- Final local smoke after provider-completion fix passed with real OpenAI: completed answer and model activity duration visible, provisional draft removed. Local API remains running on port3000 (log `/private/tmp/vinaphone-ai-phase3-local-api-final.log`). Temporary DB container and source CSV fixture removed after verification. Code is uncommitted; no deploy performed.
