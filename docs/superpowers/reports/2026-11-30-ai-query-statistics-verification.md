# Kiểm chứng phase truy vấn và thống kê Agent

## Hành vi triển khai

- Bảng kết quả trong từng tin nhắn, thu gọn mặc định; phân trang 20/50/100 dòng bằng API đọc trực tiếp, không gọi model khi chuyển trang.
- Bộ lọc AND/OR có giới hạn, sort/top trên DB, thống kê số lượng và dung lượng theo một tháng. Thiếu tháng thì hỏi lại và giữ phạm vi đọc đã xác minh.
- Gợi ý tên nhóm/mã SIM gần giống; người dùng chọn rõ rồi mới tiếp tục ý định gốc. CRUD vẫn qua bản xem trước và nút xác nhận riêng. Không tự sửa SĐT/IMSI.
- Truy vấn và lựa chọn được kiểm tra theo tài khoản, hội thoại và tin nhắn; giữ idempotency, retry và identity SSE.

## Bằng chứng kiểm thử

Backend `0638afa`: 34 suites, **334/334 tests**, không skip, gồm 51 kiểm thử PostgreSQL bật thật trên DB dùng riêng. Production typecheck đạt.
Frontend `e1d044c`: **47/47 tests**, production build và lint các file thay đổi đạt. Kiểm tra whitespace đạt ở cả hai repo.

Dữ liệu giả và model giả được dùng với module Nest/Prisma và panel React thực. Chỉ dùng PostgreSQL 5547, API 3036 và Vite 5187 tách biệt. Không đọc `.env`, không gọi OpenAI/Vinaphone thực, không dùng DB ứng dụng 5435 hoặc server của người dùng 3000/5174.

Kiểm thử trình duyệt xác nhận:

- 26 SIM: trang đầu 20 dòng, trang sau 6; đổi 50 dòng hiển thị đủ 26; bộ đếm model không tăng khi chuyển trang.
- Lỗi GET 503 ẩn các dòng cũ và có nút tải lại; tải lại phục hồi đúng trang.
- AND trả 2 SIM; OR kết hợp nhóm trả 13 SIM duy nhất.
- Tháng 2026-11: 22 SIM không phải chủ có dữ liệu hợp lệ, 2 thiếu/null, 1 âm bị loại; tổng 714 MB và min 0. SIM chủ 5000 MB được trình bày riêng.
- Câu hỏi thiếu tháng và câu trả lời chỉ có `2026-11` giữ đúng nhóm VN38 gồm 4 SIM. Null và 0 có cách hiển thị khác nhau.
- Nhóm VN37 không tồn tại được gợi ý VN38 với 4 SIM; nút nhập lại đưa focus về composer. Chọn VN38 tạo bản xem trước 1 SIM đúng SĐT/IMSI; hủy đề xuất thành công, không thay đổi membership.
- Reload khôi phục thẻ truy vấn đã lưu ở trạng thái thu gọn; mở thẻ đọc đúng phạm vi.
- Hội thoại lưu trữ vẫn đọc được kết quả, chặn gửi và chọn tài nguyên. Đổi tài khoản không giữ lại bảng hoặc tin nhắn của tài khoản cũ.
- Kết quả rỗng, nhóm rỗng, nhóm chồng lấn và bucket chưa gán được hiển thị đúng; panel hẹp/rộng được kiểm tra trực quan. Không có lỗi console trong bước kiểm tra cuối.

## Giới hạn

Dung lượng tháng lấy từ `MonthlyDataUsage` đang lưu, phạm vi SIM/membership hiện tại. Không thay thế dữ liệu tháng bằng `usedMB`, không cộng dung lượng SIM chủ vào tổng thành viên. Thời điểm đọc không phải thời điểm sync; chưa thể xác nhận độ mới hoặc provenance của số 0 lịch sử.

Không thêm migration, dependency, thay đổi sync, workflow deploy, push hoặc triển khai production. Toàn bộ kiểm thử dùng model giả, nên không xác nhận hành vi/độ trễ của OpenAI thật trong đợt này.

Kiểm tra `tsc` gồm toàn bộ test vẫn có hai lỗi cast có sẵn tại `src/backup/backup.service.spec.ts:64,105`; production typecheck đạt. Lint toàn repo không được tuyên bố sạch: ngoài domain/fixture cũ, các test mới `ai-query-agent.spec.ts` và `ai-query-persistence.spec.ts` cũng thêm một số double dùng `any`. Đây là nợ kiểu được review ghi nhận, không được coi là lint sạch. Vite giữ cảnh báo kích thước chunk hiện có.

## Quyết định trong quá trình triển khai

Các quyết định dưới đây được giữ từ ledger của kế hoạch để có thể đối chiếu sau khi dọn workspace kiểm thử:

- Ruling: Keep the user's explicitly selected feature checkouts in place — current branch is codex/checkpoint-ai-assistant-20261130, not main/master, and user is testing these local paths — cost if wrong is local working-tree changes on this feature branch, no deployment.

- Ruling: User's explicit implementation request authorizes execution after the approved design; do not add another plan-approval stop — plan is reviewable at docs/superpowers/plans/2026-11-30-ai-query-statistics.md — cost if wrong is reversible feature-branch rework.

- Ruling: Apply installed ThrottlerGuard on the new result read route — baseline AppModule configured100/minute but no global guard actually enforced it — cost is existing per-IP100/minute cap for this new route; no effect on ordinary CRUD. Added to Task2 step and its HTTP setup requirement.

- Ruling: Write-identifier provenance must be checked against server-origin user text, not only exact DB lookup of model-emitted identifiers — otherwise a model could expand a partial search into a different full SIM identity — cost is asking user to re-specify identities when a prior unbound reference lacks evidence. Group/import server scopes retain their existing validation. Added Task2 regression requirement.

- Ruling: Re-grade M1 count label as Important I2 — group/code resource count labelled Số SIM changes the meaning of a statistic, not merely appearance — correct resource units now; cost if wrong is small label-only rework.

- Ruling: Preserve incoming SSE envelope requestId even when a duplicate selection recovers an older turn — strict client frame binding must remain — optional result-only canonicalRequestId can expose the recovered identity safely; cost is a backward-compatible optional protocol field and client test. Added shared contract; Task2 notified.

- Ruling: Confirm cross-task timeout item as ImportantI4 — new resolveFilters invokes resolver with default Prisma outside Task1 bounded transaction, so the10s SQL read constraint is absent — fix default standalone resolver read boundary and ensure turn deadline/cancellation limits further preflight work, including deterministic resume. Cost is small bounded-transaction overhead per standalone resource resolution. Shared Task1 helper/test edits are authorized to fix integrated provenance/timeout, with new regression proof and scoped rereview.

- Ruling: Verify explicit month evidence before initial query execution; unsupported/no-year/multi-month text must ask, and frozen absolute month resumes unchanged across rollover — cost is asking for clearer formats instead of guessing natural-language periods.

- Ruling: Month ask-back must support a month-only answer without losing owned original query scope — server-owned internal monthClarification source pointer and query-only queryUserText context do this, no freeform history/assistant authority or write inheritance — cost is intentionally limiting short follow-ups to one recognized month; freeform changes use a new request. Spec/plan updated to record accepted workflow.

- Ruling: Start independent frontendTask3 under dispatching-parallel-agents while Task2 fixes its internal month parser — wire contract is frozen at0fcfd19 and source/git writes occur in separate repositories; no shared mutation — cost if backend wire unexpectedly changes is coordinated frontend rework. Preserve separate task review gates and wait for both before end-to-end/final completion.

- Ruling: Retain stored-month correctness/freshness as a disclosed source limit — this phase reads existing DB values and must not repair sync implicitly — cost if wrong is a later sync/provenance task before upstream reconciliation can be claimed.

- Ruling: Keep semantic embeddings, multi-month comparison, quota accounting and historical membership out of this implementation — approved design selected bounded character-based group/code matching and one month — cost if wrong is a separate follow-up feature rather than silent inference now.

- Ruling: Do not claim live provider quality or production-scale latency from synthetic proof — fake-provider local tests establish the deterministic workflow and guards only — cost if wrong is a subsequent controlled live validation before release.

- Ruling: Preserve the requested feature checkouts without push/deploy or upstream sync changes — this turn authorizes feature implementation and local verification — cost if wrong is a later explicit release step.

## Rà soát cuối và dọn dẹp

Review toàn tính năng phát hiện một lỗi quan trọng: frontend từ chối mô tả truy vấn hợp lệ dài hơn 6000 ký tự trong khi backend cho phép 12000, khiến tải lịch sử thất bại. Commit `e1d044c` thống nhất giới hạn description ở 12000; kiểm thử RED/GREEN qua cả API lịch sử và kết quả xác nhận 6538/12000 hợp lệ và 12001 bị từ chối. Scoped review sau sửa xác nhận đã xử lý, không có lỗi quan trọng mới. Các giới hạn chuỗi khác và payload backend 64 KiB vẫn được giữ.

Nợ Minor M1 về kiểu của test double backend được giữ riêng, chưa sửa trong phase này và không được coi là lint sạch.

API/Vite/container PostgreSQL dùng riêng đã dừng và dọn; tab kiểm thử đã đóng, viewport khôi phục và hai file frontend tạm đã xóa. Không dừng server hoặc container của người dùng. Workspace SDD tạm được dọn sau khi lưu báo cáo này. Cả hai repo giữ nhánh `codex/checkpoint-ai-assistant-20261130`, không push hoặc deploy.
