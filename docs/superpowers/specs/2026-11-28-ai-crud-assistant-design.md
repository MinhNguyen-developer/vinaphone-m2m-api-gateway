# Thiết kế trợ lý AI thao tác dữ liệu SIM nội bộ

**Ngày:** 2026-11-28. **Trạng thái:** Đã được người dùng duyệt; đã triển khai trong workspace. Migration mới chỉ được áp dụng vào DB test tách biệt, chưa áp dụng DB ứng dụng.

## 1. Mục tiêu và các quyết định đã chốt

Người dùng thao tác bằng tiếng Việt thay vì phải tìm và sửa từng bản ghi. Một agent dùng LangChain TypeScript và OpenAI API nằm trong NestJS gateway hiện tại; dashboard React/Ant Design cung cấp hội thoại và nội dung xác nhận.

Người dùng đã chọn tích hợp NestJS và yêu cầu:

- Tạo, sửa, xóa nhóm nội bộ và mã SIM; thêm/gỡ SIM khỏi nhóm hoặc mã SIM.
- Nhận diện SIM bằng SĐT hoặc IMSI; trước thay đổi phải hiện SĐT và IMSI của từng SIM thực tế.
- Đổi **trạng thái quản lý nội bộ**, có trạng thái cũ và mới để duyệt.
- Khi export, hỏi các cột cần xuất nếu chưa được cung cấp.
- Mọi thao tác ghi phải chờ xác nhận. Thông tin gốc đồng bộ từ Vinaphone chỉ được đọc.

Tài liệu này tách các quyết định người dùng đã chốt ở trên khỏi mặc định do người thiết kế đề xuất ở mục 12. Chỉ triển khai sau khi tài liệu được duyệt.

## 2. Các hướng đã cân nhắc

| Phương án | Lợi ích | Chi phí và giới hạn | Kết luận |
| --- | --- | --- | --- |
| NestJS + LangChain TypeScript + OpenAI | Tái sử dụng service, JWT, tenant context, Prisma và Docker/EC2 | AI chia sẻ tài nguyên với API; cần giới hạn request | Người dùng đã chọn |
| Python/FastAPI + LangChain + OpenAI | Deploy/scale AI riêng, thuận tiện nếu có xử lý phụ thuộc Python | Thêm service, xác thực giữa service, hợp đồng HTTP và vận hành | Chưa cần với CRUD hiện tại |

Giữ một agent với tập tool hữu hạn. Không thêm agent chuyên biệt, RAG, vector database, Python service, queue hoặc lịch chạy AI trong phiên bản đầu.

## 3. Bằng chứng từ hệ thống hiện tại

- `src/groups/groups.service.ts`: CRUD nhóm và nhận diện SĐT/IMSI nội bộ đã có. `update` với danh sách SIM thay toàn bộ thành viên; không dùng cách đó để thực hiện yêu cầu thêm/gỡ một phần.
- `src/sim-codes/sim-codes.service.ts`: CRUD mã SIM; mỗi SIM có một `simCodeLabel`. Xóa mã bỏ gán trên SIM; cập nhật danh sách thành viên cũng thay toàn bộ danh sách.
- `src/sims/sims.service.ts`: trạng thái nội bộ được cập nhật trong DB, không gửi thay đổi lên Vinaphone. Xác nhận từng SIM yêu cầu trạng thái đang hoạt động; batch hiện không áp dụng cùng kiểm tra này.
- `reset` hiện xóa `usage_history`, `monthly_data_usage` và đặt lại các trường khác. Đây không phải thao tác gán một giá trị `status`.
- `src/auth/tenant-context.interceptor.ts`, `src/prisma/tenant-context.ts`, `src/prisma/prisma.service.ts`: account lấy từ JWT và truyền bằng AsyncLocalStorage, Prisma tự scope các model nghiệp vụ. Model AI mới phải tham gia cùng cơ chế này.
- `prisma/schema.prisma`: tên nhóm không unique; IMSI nội bộ không có unique constraint. Không được giả định một tên/định danh luôn chỉ trả một bản ghi. Xóa nhóm có cascade tới cấu hình cảnh báo và lịch sử kiểm tra liên quan.
- Dashboard `src/pages/SimManagement.tsx` đã có danh mục cột, bộ chọn cột và tạo `.xlsx` bằng `xlsx`. `src/utils/simIdentifiers.ts` hiện chủ yếu đối chiếu SĐT/IMSI nội bộ ở phía client; agent cần đối chiếu phía server, hỗ trợ cả IMSI gốc.
- Dashboard có React Query và xóa cache khi thay tài khoản. Axios hiện timeout 15 giây; request hội thoại cần timeout riêng, không tăng timeout toàn hệ thống.
- `Dockerfile` chạy `prisma migrate deploy` trước NestJS. Workflow thực tế trigger khi PR được merge vào `main`; giữ `.github/workflows/deploy.yml` theo yêu cầu trước đó.

## 4. Ranh giới ghi và đọc

Agent chỉ đề xuất các lệnh trong bảng sau. Backend xác thực lệnh bằng schema và kiểm tra nghiệp vụ, không tin vào việc model nói lệnh đã hợp lệ.

| Nhóm lệnh | Trường/quan hệ được thay đổi |
| --- | --- |
| Tạo/sửa nhóm nội bộ | `name`, `description`; thành viên ban đầu nếu được yêu cầu rõ |
| Xóa nhóm nội bộ | Nhóm và dữ liệu nội bộ cascade hiện có, tất cả được nêu trong preview |
| Thêm/gỡ thành viên nhóm | Chỉ các quan hệ `SimGroup` đã được duyệt |
| Tạo/sửa mã SIM | `code`, `description`; thành viên ban đầu nếu yêu cầu rõ |
| Xóa mã SIM | Bỏ gán mã trên SIM và xóa bản ghi mã theo nghiệp vụ hiện tại |
| Gán/gỡ mã SIM | Chỉ `simCodeLabel` của tập SIM được duyệt |
| Đổi trạng thái nội bộ | `Sim.status`; `confirmedAt` chỉ do nghiệp vụ server tự đặt khi xác nhận |

SĐT, IMSI gốc, IMSI nội bộ, trạng thái Vinaphone, gói cước, dung lượng, ngày kích hoạt và các trường nguồn khác chỉ dùng để đọc/hiển thị/export. Không cung cấp tool gọi generic `patchSim`, reset, xóa bản ghi SIM, thực thi SQL, gọi HTTP tùy ý hoặc sửa dữ liệu nhóm thuê bao/SOG từ Vinaphone.

Các kiểm tra và tác dụng phụ nghiệp vụ thuộc `GroupsService`, `SimCodesService`, `SimsService`; không sao chép các quy tắc này vào prompt. Thêm các phương thức thao tác một phần và truyền transaction client cho phần cần atomicity. Không thay toàn bộ thành viên để mô phỏng thêm/gỡ.

Đổi về `status = 1` chỉ gán trạng thái Mới, không gọi reset hoặc xóa lịch sử/dung lượng/ngày kích hoạt. Chuyển sang Đã xác nhận giữ điều kiện đang hoạt động của thao tác hiện có; SIM đã ở trạng thái đích được báo là không cần thay đổi. Không tạo máy trạng thái nghiệp vụ mới hoặc tự đặt thêm quy tắc ngoài quy tắc hiện có.

## 5. Kiến trúc và tool calling

Thêm `AiModule` trong gateway, import các module nghiệp vụ đang export service. Dùng `langchain`, `@langchain/openai` và schema tool có kiểm tra runtime, dự kiến `zod`; chốt version tương thích Node 20 khi lập kế hoạch triển khai.

Phân công trách nhiệm:

- Controller AI: JWT, request validation, giới hạn kích thước/tần suất và hợp đồng phản hồi.
- Agent service: đọc lịch sử giới hạn, gọi OpenAI qua LangChain, chạy vòng tool có giới hạn và trả câu hỏi/đề xuất.
- Công cụ đọc: tìm SIM, nhóm, mã SIM, thông tin thành viên và danh mục export trong account hiện tại.
- Công cụ đề xuất: chuẩn hóa lệnh, gọi logic đọc/validate của nghiệp vụ để tính tác động và tạo dữ liệu preview.
- Action service: lưu đề xuất, lấy preview, kiểm tra lại, xác nhận/hủy và thực thi lệnh đã duyệt.
- Service nghiệp vụ: sở hữu phép cập nhật dữ liệu và transaction; AI không ghi trực tiếp model nghiệp vụ.

**Model không có tool confirm/execute.** Mọi tool mang ý nghĩa ghi chỉ chuẩn bị đề xuất. Nút xác nhận của user gọi API riêng, không cần gọi lại OpenAI. Tin nhắn do model hoặc dữ liệu DB chứa chữ “đã xác nhận” không thể tạo quyền thực thi.

Không dùng đồng thời LangGraph checkpoint và một bộ pending-action riêng. Phiên bản đầu kết thúc lượt agent sau khi tạo đề xuất; action trong DB tiếp tục tồn tại độc lập với lượt gọi model. Cách này dùng tool calling chuẩn của LangChain nhưng không phải giữ một graph bị pause trong suốt thời gian chờ người dùng.

Mỗi hội thoại chỉ có một đề xuất ghi đang chờ. Một yêu cầu nhiều thao tác độc lập được chia thành các bước duyệt tuần tự; thao tác trên nhiều SIM trong cùng một lệnh vẫn là một action. Tạo nhóm/mã kèm danh sách thành viên ban đầu có thể là một action atomic. Sửa nội dung đề xuất tạo action mới và hủy đề xuất cũ; không sửa lén action đã được hiển thị.

## 6. Nhận diện SIM và xử lý yêu cầu chưa rõ

- Mọi định danh là chuỗi; giữ số 0 đầu, không đổi sang số JavaScript. Chỉ chuẩn hóa khoảng trắng/dấu phân tách và định dạng SĐT được hệ thống hỗ trợ; không tìm gần đúng để ghi.
- Đối chiếu chính xác SĐT, IMSI gốc và IMSI nội bộ trong account đang đăng nhập. Nếu cùng một đầu vào khớp nhiều bản ghi, yêu cầu người dùng chọn/làm rõ; không lấy bản ghi cuối từ một Map.
- Một SIM được chỉ định bằng cả SĐT lẫn IMSI chỉ xuất hiện một lần trong action. Preview phân biệt số đầu vào với số SIM thực tế.
- Không tìm thấy, trùng định danh, thiếu mã/nhóm đích hoặc tên nhóm trùng nhau là blocker. Hiện kết quả đã tra cứu và câu hỏi cụ thể; chưa tạo action có thể xác nhận. Không tự bỏ phần lỗi rồi chạy phần còn lại.
- SIM không thuộc mã/nhóm được yêu cầu gỡ được nêu rõ. User phải điều chỉnh hoặc xác nhận lại phạm vi chỉ gồm các SIM hợp lệ trước khi có action mới.
- Thiếu IMSI trong DB hiển thị “Chưa có IMSI”; không suy diễn hoặc bịa giá trị. UI tách nhãn “IMSI” và “IMSI nội bộ”.
- Phạm vi ghi đóng băng bằng UUID của các SIM đã resolve. Nếu yêu cầu dựa trên bộ lọc, preview hiện chính xác các SIM/số lượng tại lúc chuẩn bị; confirm không tự chạy lại bộ lọc để thêm SIM mới vào phạm vi đã duyệt.

## 7. Preview, xác nhận và cạnh tranh dữ liệu

Preview là payload có cấu trúc do server tính từ DB. UI render nội dung đó; câu trả lời tự do của model không quyết định danh sách bị tác động.

- Gỡ khỏi mã SIM A: hiện SĐT, IMSI, IMSI nội bộ, mã hiện tại và kết quả “Bỏ gán A”. Bản ghi SIM và các SIM khác giữ nguyên.
- Đổi status: hiện cùng định danh, trạng thái cũ, trạng thái mới và số SIM thực sự cần cập nhật. Hiển thị rõ đây là trạng thái nội bộ.
- Gán mã khác: hiện mã cũ → mã mới cho từng SIM; không che việc SIM đang thuộc mã khác.
- Tạo/sửa nhóm/mã: hiện trường cũ → mới và mọi thay đổi thành viên nếu có.
- Xóa nhóm: hiện danh sách SIM được bỏ liên kết, cấu hình cảnh báo và số lịch sử kiểm tra bị cascade. Xóa mã: hiện các SIM bị bỏ gán và thông tin cấu hình cảnh báo còn tham chiếu chuỗi mã nếu có; không tự xóa/chuyển các cấu hình này ngoài nghiệp vụ hiện tại.

Action giữ command đã chuẩn hóa, target IDs, snapshot các giá trị/quan hệ liên quan, người/account, thời gian hết hạn, trạng thái và kết quả. Không giữ DB transaction trong lúc user xem hoặc chờ OpenAI.

Khi confirm, trong **một transaction ngắn**:

1. Lấy action bằng `(accountId, actionId)` và khóa hàng action. Kiểm tra JWT, trạng thái, phiên bản và hạn dùng.
2. Đọc lại target và các quan hệ/tác dụng phụ liên quan. So sánh với snapshot đã preview; không cần đối chiếu các trường không liên quan như dung lượng khi chỉ đổi thành viên.
3. Nếu thay đổi, đánh dấu stale, trả HTTP 409 và yêu cầu preview/xác nhận mới. Không tái sử dụng sự đồng ý cũ cho danh sách mới.
4. Nếu hợp lệ, thực thi lệnh qua service nghiệp vụ và ghi kết quả/action succeeded cùng transaction. Không gọi LLM trong transaction.

Dùng isolation Serializable cho xác nhận để kiểm soát cả quan hệ phát sinh trong lúc giao dịch. Retry lỗi serialization tối đa hai lần, mỗi lần đều kiểm tra lại snapshot; chạy các query trên cùng transaction tuần tự. Lỗi trước commit rollback toàn bộ dữ liệu nghiệp vụ. Không cho phép thành công một phần trong một action.

`actionId` là khóa chống thực hiện trùng: hai request confirm đồng thời được tuần tự hóa ở hàng action; request lặp sau thành công nhận kết quả đã lưu. Khi kết nối mất lúc commit, client GET action trước và chỉ retry cùng ID. Hủy/hết hạn/stale không được thực thi; action thành công không có nút thực thi lại. Reload chỉ khôi phục trạng thái để hiển thị, không tự confirm.

## 8. Export

Phiên bản đầu dùng Excel `.xlsx`, tái sử dụng thư viện và danh mục cột hiện có của dashboard. Tách phần tạo file/định dạng cột khỏi trang `SimManagement` thành helper dùng chung khi triển khai; giữ hành vi export thủ công hiện tại.

Agent làm rõ hai phần, không hỏi lại thông tin user đã nêu:

- **Phạm vi:** SIM được chỉ định, nhóm/mã SIM cụ thể, bộ lọc được user nêu, hoặc toàn bộ tài khoản nếu user yêu cầu rõ. Không hiểu “export” mặc định là toàn DB. Bộ lọc UI chỉ được gửi như ngữ cảnh có cấu trúc và phải được user chọn dùng, không ngầm áp dụng.
- **Cột:** dùng whitelist cột dữ liệu có thật; nếu chưa nêu, yêu cầu chọn. “IMSI” là cột IMSI gốc; IMSI nội bộ là lựa chọn riêng. Không chọn mặc định tất cả, không chấp nhận cột `action` hoặc field nội bộ không thuộc danh mục.

Sau khi đủ thông tin, server tạo export proposal chứa target IDs, bộ lọc diễn giải, cột và số dòng. User chọn “Xuất Excel” để bắt đầu; không cần một lượt xác nhận chat bổ sung.

Endpoint dữ liệu export xác thực account/action, hạn dùng và quyền đọc hiện tại; chỉ trả đúng cột/target đã duyệt. Đọc theo trang 500 bản ghi; trong một lần lấy export dùng read transaction nhất quán, không tải quan hệ không cần thiết và không gửi toàn bộ dữ liệu qua LLM. File thể hiện giá trị tại lúc lấy dữ liệu export, ghi rõ thời gian đó; preview chỉ đóng băng đối tượng và cột, không hứa cố định mọi giá trị export từ trước.

Giới hạn đề xuất ban đầu 10.000 dòng/file; nếu vượt, yêu cầu user thu hẹp phạm vi, tuyệt đối không cắt ngầm. Backend trả dữ liệu có kiểu cho trình duyệt tạo Excel; SĐT/IMSI là ô text để giữ số 0 và tránh biến chuỗi thành công thức. Khi thiếu target do dữ liệu bị xóa thì trả stale, yêu cầu chuẩn bị lại.

Lưu metadata kết quả export (cột, số dòng, thời gian), không lưu file hoặc toàn bộ nội dung file trong lịch sử chat. Việc tải export lặp là thao tác đọc được phép khi action chưa hết hạn; dữ liệu có thể mới hơn và thời gian được cập nhật. Không áp dụng cam kết thực thi đúng một lần của lệnh ghi cho tải file. UI chỉ báo tạo file khi exporter thực sự thành công; backend không khẳng định trình duyệt đã lưu file.

## 9. Trạng thái hội thoại, persistence và API

Thêm ba model trong PostgreSQL, đều có UUID, `accountId` bắt buộc từ JWT, timestamps và không có default gán Account A:

| Model | Nội dung chính |
| --- | --- |
| `AiConversation` | Chủ sở hữu, thời gian cập nhật, active turn ID và hạn lease cho lượt đang chạy |
| `AiMessage` | Hội thoại, vai trò, nội dung giới hạn, client request ID, trạng thái lượt và tham chiếu action; không lưu chain-of-thought |
| `AiAction` | Hội thoại/lượt nguồn, operation thuộc whitelist, command/preview/snapshot có cấu trúc, hạn dùng, trạng thái, kết quả/lỗi an toàn |

Quan hệ cha/con dùng composite account + UUID để ngăn tham chiếu xuyên tài khoản. Thêm model vào tenant-scope hiện tại; raw SQL phục vụ khóa hàng phải có account predicate. Chỉ index đường truy cập thực tế: hội thoại theo account + updatedAt; message theo account + conversation + thứ tự; action theo account + conversation + thời gian. Client request ID unique trong hội thoại; action gắn duy nhất với một đề xuất của lượt đó.

Lệnh ghi có trạng thái `pending`, `succeeded`, `cancelled`, `expired`, `stale`, `failed`; không persist trạng thái executing ngoài transaction để tránh lệnh bị treo khi process chết. Export dùng cùng action record với loại đọc, lưu riêng metadata lần tải cuối.

Hợp đồng API đề xuất dưới prefix hiện có:

| Endpoint | Trách nhiệm |
| --- | --- |
| `POST /ai/conversations` | Tạo hội thoại của account hiện tại |
| `GET /ai/conversations` | Danh sách hội thoại phân trang |
| `GET /ai/conversations/:id` | Lấy message phân trang và action đang chờ |
| `POST /ai/conversations/:id/messages` | Gửi tin nhắn + UUID requestId; trả lời/câu hỏi/đề xuất có cấu trúc |
| `GET /ai/actions/:id` | Lấy metadata và preview theo trang, khôi phục sau reload |
| `POST /ai/actions/:id/confirm` | Thực thi lệnh ghi đã preview; không nhận lại command/target từ client |
| `POST /ai/actions/:id/cancel` | Hủy lệnh chưa chạy |
| `POST /ai/actions/:id/export` | Lấy dữ liệu export theo cột/target đã duyệt |

Mọi endpoint dùng JWT nội bộ B. Token A không cần cho các thao tác này. JWT hết hạn phải đăng nhập lại trước khi đọc/confirm/tải file; cùng tài khoản đăng nhập lại có thể đọc đề xuất còn hạn. Trả 404 cho tài nguyên account khác.

Chỉ một lượt agent đang chạy trong một hội thoại. Dùng lease/CAS ở conversation, không dùng mutex chỉ có trong memory. Gửi lại cùng requestId trả lượt cũ, không gọi OpenAI lần nữa; request mới khi bận nhận 409. Lượt hết lease được đánh dấu thất bại khi đọc/gửi tiếp, không tự replay. Kết quả đến muộn không được persist nếu không còn sở hữu lease. Các đề xuất chỉ được lưu khi hoàn tất lượt hợp lệ, không lưu dở từ một tool call đã timeout.

Giữ lịch sử và đề xuất trong DB qua reload/restart. Chỉ đưa số lượt gần nhất và dữ liệu đọc tối thiểu vào context model; không đưa toàn bộ lịch sử hay preview hàng nghìn SIM. Thời hạn pending không phải thời hạn lưu audit. Bản đầu giữ lịch sử theo chính sách backup/database hiện tại, chưa thêm lịch tự xóa; không log nguyên nội dung chat hoặc danh sách SIM vào application logs.

## 10. Dashboard, lỗi và quan sát

Tích hợp entry point trợ lý vào layout hiện tại; vị trí/chiều rộng và chi tiết trình bày do builder chọn theo Ant Design, keyboard/focus và responsive. Không cần mockup hoặc hệ thống design mới để chốt hợp đồng nghiệp vụ này.

UI render các kiểu phản hồi: văn bản, câu hỏi làm rõ, lựa chọn cột, preview, kết quả. Preview và kết quả dựa trên payload backend, có phân trang để xem toàn bộ danh sách, số lượng tổng, nút xác nhận/hủy và trạng thái đang thực thi. Thêm thông báo khi dữ liệu stale/hết hạn; không diễn giải thành công chỉ từ lời model.

Sau ghi thành công, invalidate React Query theo tài nguyên bị ảnh hưởng: SIM list/detail/all-items, groups, simCodes, dashboard overview và alerts khi có cascade/ảnh hưởng bộ lọc. Logout/đổi account đóng trợ lý, xóa state tạm và cache theo cơ chế hiện tại; không hiện chat cũ của account khác.

V1 dùng HTTP request/response có timeout riêng cho hội thoại; không thêm SSE/socket cho chat. Khi chờ model, UI hiện đang xử lý. Refresh có thể lấy lại lượt đã hoàn tất hoặc trạng thái lỗi có thể thử lại; không hứa tiếp tục tác vụ LLM sau khi server đã hủy deadline. Xác nhận DB và export không phụ thuộc việc OpenAI đang hoạt động.

Thiếu API key/model hoặc OpenAI lỗi thì endpoint chat trả lỗi rõ, CRUD thông thường vẫn hoạt động. Endpoint AI tự có guard tần suất vì cấu hình `ThrottlerModule` hiện tại chưa đồng nghĩa đã áp dụng guard. Giới hạn concurrency chung cho các lượt AI trên một process và giới hạn theo account; khi đầy trả 429, không xếp hàng vô hạn.

Log account/action/request ID, loại thao tác, số lượng, latency, token usage và mã lỗi; không log token, credentials hoặc payload đầy đủ. Theo dõi thành công, stale, bị từ chối, timeout và số token để điều chỉnh. Nội dung nhóm/ghi chú/DB được coi là dữ liệu không đáng tin, không phải chỉ dẫn cho agent.

## 11. Triển khai và kiểm tra chấp nhận

Thêm `OPENAI_API_KEY`, `OPENAI_MODEL` vào cấu hình server; không có key phía Vite. Model phải hỗ trợ tool calling và được chọn sau khi đánh giá tiếng Việt/độ đúng/chi phí, không tự chuyển sang model đắt hơn khi lỗi. Khi chưa cấu hình, tính năng AI báo chưa khả dụng nhưng API vẫn khởi động.

Migration chỉ tạo bảng/index/quan hệ AI mới, không sửa bảng hoặc giá trị nguồn sync, không sửa migration đã chạy. Giữ workflow deploy và startup migration hiện có. Có thể rollback ứng dụng bằng cách bỏ entry point/module AI, để nguyên các bảng mới; không tự drop lịch sử. Không commit secret hoặc thay đổi EC2/GitHub trong giai đoạn thiết kế.

Khi triển khai, bằng chứng tối thiểu cần có:

1. Mọi yêu cầu ghi chỉ tạo preview; model, message “đồng ý” hoặc prompt injection không tự execute.
2. Input SĐT/IMSI/IMSI nội bộ resolve đúng; giữ số 0, gộp cùng SIM, chặn không tìm thấy/trùng khớp và xuyên account.
3. Gỡ một phần giữ nguyên SIM và thành viên khác; gán mã mới hiển thị đúng thay mã cũ.
4. Đổi status nội bộ giữ nguyên các trường nguồn sync; Mới không reset; kiểm tra xác nhận và timestamp đúng nghiệp vụ.
5. Confirm lặp/đồng thời hoặc mất phản hồi chỉ ghi một lần; action có kết quả được truy vấn lại. Race với sửa tay/sync tạo stale hoặc rollback, không ghi phạm vi chưa duyệt.
6. Cascade xóa nhóm và bỏ gán khi xóa mã đúng preview; rollback không để ghi dở khi một bước lỗi.
7. Export hỏi cột/phạm vi còn thiếu, xuất đúng đủ dòng/cột, giữ chuỗi định danh và không cắt dữ liệu; dữ liệu không đi qua model.
8. Reload/restart/đăng nhập lại/đổi account giữ đúng phạm vi hội thoại và không tự thực thi pending action; expiry hoạt động.
9. OpenAI timeout, lỗi quota, output/schema không hợp lệ hoặc hết giới hạn tool không ảnh hưởng CRUD thường và không có tác động ghi.
10. Build hai repo, test trọng tâm cho resolver, quyền, action transaction/idempotency, source-field immutability và export; dùng model giả cho CI. Live smoke với OpenAI chỉ khi đã có cấu hình và được phép sử dụng quota.

Đây là điều kiện cho giai đoạn triển khai, không phải khẳng định đã chạy các kiểm tra này khi viết thiết kế.

## 12. Mặc định đề xuất và phần builder được tự quyết

Các mặc định sau **do người thiết kế đề xuất**, chưa phải yêu cầu trực tiếp của user:

- Hỗ trợ cả IMSI gốc và IMSI nội bộ; không chỉ 10 số cuối.
- Pending action hết hạn sau 15 phút; một đề xuất ghi đang chờ trong mỗi hội thoại.
- Một lệnh ghi tối đa 500 SIM. Tối đa 10.000 dòng/export; vượt giới hạn phải giải thích và yêu cầu thu hẹp, không chia lệnh âm thầm.
- Deadline lượt agent 45 giây, lease 60 giây, timeout client chat 60 giây; tối đa 8 lần gọi tool và 6 lượt model cho một tin nhắn. Tối đa 1 lượt đang chạy/account và 4 lượt/process; guard chat tối đa 10 tin nhắn/phút/account.
- HTTP thường cho V1; trạng thái xác nhận lưu DB riêng thay vì graph checkpoint; Excel là định dạng đầu tiên; chưa lưu file trên server.
- Khi tồn tại lỗi/định danh chưa rõ, làm rõ toàn bộ phạm vi trước; không mặc định thực hiện phần hợp lệ.

Builder tự quyết tên lớp/file, layout chi tiết, kiểu schema JSON có version, cách canonicalize snapshot, câu chữ tiếng Việt, chiến lược phân trang lịch sử và model cụ thể qua đánh giá. Các lựa chọn này phải giữ những invariant trong tài liệu; nếu cần đổi ranh giới nguồn dữ liệu, bỏ xác nhận, tăng giới hạn đáng kể hoặc thêm upstream write thì phải xin quyết định mới.

## Nguồn tham khảo

- [LangChain TypeScript overview](https://docs.langchain.com/oss/javascript/langchain/overview).
- [LangChain human-in-the-loop](https://docs.langchain.com/oss/javascript/langchain/human-in-the-loop): lựa chọn có sẵn khi cần pause/resume graph; thiết kế này chọn pending action của ứng dụng để tránh hai nơi quản lý approval.
- [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling): model đề xuất lời gọi, ứng dụng thực thi và kiểm tra quyền.
