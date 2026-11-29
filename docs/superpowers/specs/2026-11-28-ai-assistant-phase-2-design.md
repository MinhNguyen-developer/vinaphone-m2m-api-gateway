# Thiết kế AI assistant — phase 2

Ngày: 2026-11-28. Trạng thái: user đã duyệt; đã triển khai và kiểm chứng local. Kết quả nằm trong execution ledger của plan phase 2.

## 1. Mục tiêu và phạm vi

Mở rộng assistant hiện tại để thao tác theo toàn nhóm, theo dõi kết quả ngay trong dòng hội thoại, nhập danh sách SIM từ Excel/CSV và quản lý vòng đời session. Dùng tiếp NestJS, Prisma/PostgreSQL, LangChain TypeScript và React/Ant Design trong hai repo hiện có.

User đã chọn **không giữ file gốc**. Chỉ giữ tên file, thông tin sheet/cột đã chọn và danh sách định danh có cấu trúc trong DB theo session. Không thêm S3, multipart upload hay dịch vụ Python.

Giữ các bất biến phase 1: account lấy từ JWT; không sửa dữ liệu nguồn Vinaphone; model chỉ đọc/chuẩn bị đề xuất; thao tác ghi cần nút xác nhận; preview có SĐT, IMSI gốc, IMSI nội bộ và trước/sau; không bỏ ngầm SIM lỗi; tối đa 500 SIM/lệnh ghi; đề xuất hết hạn sau 15 phút; confirm atomic, chống lặp và kiểm tra stale. Giới hạn export 10.000 SIM hiện tại giữ nguyên.

Không bao gồm xoá bản ghi SIM, đồng bộ Vinaphone tự động, thực thi tự động sau upload, khôi phục session đã xoá, lưu/tải lại file gốc, đọc PDF/ảnh, hay dọn các lỗi lint không liên quan của phase 1.

## 2. Các cách đã cân nhắc

- **Đọc file trên dashboard, lưu dữ liệu đã chuẩn hoá ở API — được chọn.** Tái sử dụng thư viện `xlsx` và Ant Design hiện có; file không rời trình duyệt. Backend vẫn xác thực toàn bộ dữ liệu và tự đối chiếu SIM, không tin kết quả resolve từ client.
- **Gửi file gốc lên API, parse rồi bỏ file:** có thể thực hiện nhưng thêm parser/multipart phía server mà không đáp ứng thêm nhu cầu đã nêu.
- **Lưu file gốc trong object storage:** có thêm khả năng tải lại file, nhưng user xác nhận chưa cần; không chọn.

Với lịch sử tác vụ, chỉ thu gọn các card ở cuối chat vẫn để chúng xa lượt yêu cầu. Chọn gắn card vào đúng câu trả lời **và** dùng Collapse cho tác vụ đã kết thúc.

Các giới hạn file, lịch cron và chi tiết API bên dưới là đề xuất kỹ thuật của người triển khai để giữ phạm vi gọn; không coi là yêu cầu user đã xác nhận riêng.

## 3. Phạm vi toàn nhóm và phạm vi dữ liệu nhập

### 3.1. Chọn SIM

Các lệnh hiện có sử dụng danh sách SIM được mở rộng với nguồn chọn có cấu trúc:

- `identifiers`: danh sách SĐT/IMSI như phase 1.
- `group`: toàn bộ SIM đang thuộc một nhóm nội bộ cụ thể.
- `import`: toàn bộ các dòng của một danh sách đã nhập trong session hiện tại.

Giữ nhận `identifiers` cũ để tương thích API/command đang có; không nhận đồng thời `identifiers` và nguồn chọn mới. Nguồn chọn dùng cho thêm/gỡ thành viên, gán/gỡ mã, đổi trạng thái và thành viên ban đầu khi tạo nhóm/mã. Export có thể dùng cùng nguồn import nhưng không thay đổi nghiệp vụ export còn lại.

Ví dụ:

- “Gỡ toàn bộ SIM khỏi nhóm TEST”: nhóm đích TEST, nguồn chọn toàn nhóm TEST.
- “Đổi trạng thái toàn nhóm TEST sang Chờ khoá”: nguồn chọn toàn nhóm TEST, trạng thái 8.
- “Tạo nhóm B với danh sách này”: nguồn import đang được chọn, tên nhóm B.
- “Gỡ các SIM trong file khỏi nhóm A”: nguồn import, nhóm đích A; SIM không thuộc A là blocker như hiện tại.

Backend resolve tên/UUID trong account, lấy toàn bộ thành viên bằng quan hệ DB, kiểm tra giới hạn rồi đóng băng UUID. Không yêu cầu model liệt kê hàng trăm SĐT/IMSI để biểu đạt “toàn nhóm”. Nhóm không tồn tại/tên trùng/nhóm trống/vượt giới hạn trả giải thích rõ và không tạo action có thể ghi. Không tự chia nhỏ để vượt giới hạn.

### 3.2. Preview và confirm

Preview nêu rõ nguồn “Toàn bộ nhóm TEST” hoặc tên danh sách nhập, số dòng và số SIM duy nhất. Phân trang bảng preview như phase 1.

Lệnh dựa trên nhóm lưu thêm UUID nhóm nguồn và tập thành viên đã resolve. Lúc confirm đối chiếu lại **toàn bộ** tập thành viên nhóm nguồn, ngoài snapshot nghiệp vụ hiện có. Có SIM mới vào nhóm, SIM bị gỡ hoặc nhóm bị xoá thì action stale; không thực thi phạm vi cũ dưới nhãn “toàn nhóm”, không thêm SIM mới vào phạm vi đã duyệt.

Nguồn import bất biến sau khi tạo. Lúc chuẩn bị đề xuất phải kiểm tra lại định danh còn resolve về đúng SIM đã xác minh khi nhập. Lúc confirm kiểm tra các UUID và giá trị liên quan như phase 1. Dữ liệu gốc bị thay đổi khiến định danh không còn khớp thì yêu cầu nhập/duyệt lại, không gán sang SIM khác.

## 4. Timeline và Collapse

Mỗi action nằm ngay sau câu trả lời assistant có `actionId` tương ứng, giữ trình tự tin nhắn từ cũ đến mới. Action được cập nhật kết quả tại vị trí đó; không chuyển xuống cuối chat khi user gửi tin mới.

API lấy action gắn với các message của trang hiện tại, thay vì lấy 20 action mới nhất độc lập như hiện nay. Liên kết `actionId` đã lưu trong payload assistant phase 1 được tái sử dụng, nên lịch sử cũ vẫn mở đúng card. Không kéo action từ trang khác vào cuối trang đang xem.

Ant Design Collapse:

- Tiêu đề lấy từ preview có cấu trúc: “Gỡ SIM khỏi nhóm TEST · 2 SIM · Hoàn tất”, có tag trạng thái và mốc giờ; không cần gọi model để viết tóm tắt.
- Pending mở sẵn. Succeeded/cancelled/expired/stale/failed thu gọn mặc định; khi một tác vụ vừa hoàn tất thì tự thu gọn một lần.
- User có thể mở lại bảng chi tiết và thông báo lỗi. Refetch không liên tục ghi đè trạng thái đóng/mở mà user đã chọn.
- Nội dung chi tiết chỉ mount/fetch khi mở; tải lại trạng thái, phân trang preview, recovery khi mất phản hồi và các nút xác nhận giữ hành vi hiện có.
- Header truy cập được bằng bàn phím; tên tác vụ/trạng thái không chỉ thể hiện qua màu. Mobile giữ bảng cuộn ngang bên trong card và không làm cả drawer tràn ngang.

## 5. Nhập Excel/CSV

### 5.1. Luồng user

1. Bấm đính kèm hoặc kéo một file `.xlsx`, `.xls` hoặc `.csv` vào khu nhập chat. Mỗi lượt chỉ chọn một danh sách.
2. Trình duyệt đọc file, cho chọn sheet nếu có nhiều sheet và chọn dòng tiêu đề/cột SĐT, IMSI gốc, IMSI nội bộ. Có thể gợi ý mapping theo tên cột nhưng user thấy và xác nhận mapping.
3. Hiện bản xem trước, số dòng có dữ liệu và các lỗi. Chỉ gửi những cột đã chọn dưới dạng JSON tới API; không gửi byte file, cột không chọn hoặc công thức.
4. API đối chiếu chính xác với SIM trong account; trả số dòng, số SIM duy nhất, số dòng trùng và lỗi kèm số dòng gốc. Chỉ tạo danh sách nhập khi mọi dòng hợp lệ; không bỏ ngầm phần lỗi.
5. Danh sách hợp lệ xuất hiện thành chip ở composer. User nhập yêu cầu bình thường; upload riêng không gọi OpenAI và không cập nhật SIM.
6. Danh sách được giữ theo session. Reload có thể chọn lại danh sách đã nhập; user có thể dùng lại danh sách qua lựa chọn hiển thị rõ. Không tự chọn danh sách khác khi đổi session hoặc khi một tham chiếu “file này” chưa rõ.

Tên file và tóm tắt danh sách được hiển thị cùng tin nhắn sử dụng nó. Composer cho bỏ chọn danh sách mà không xoá lịch sử. Không có nút tải lại file gốc.

### 5.2. Định dạng và giới hạn

- Tối đa 2 MiB/file và 500 dòng không trống sau dòng tiêu đề; phát hiện dòng thứ 501 phải báo vượt giới hạn, không cắt ngầm. Mỗi dòng có ít nhất một trong ba định danh. Một session có thể lưu nhiều danh sách và chọn rõ một danh sách cho mỗi lượt.
- Các cột không chọn bị bỏ ngay tại trình duyệt. Bỏ dòng hoàn toàn trống, giữ số dòng vật lý để báo lỗi; không thực thi công thức, macro, hyperlink hoặc HTML.
- CSV dùng parser thực sự của thư viện, hỗ trợ BOM/quoted fields; không dùng `split(',')`. Định danh CSV luôn đọc thành chuỗi.
- Giữ số 0 đầu. Với ô Excel số, chỉ nhận số nguyên an toàn, dùng định dạng số thuần có zero-padding nếu có; không suy diễn chữ số Excel đã làm mất. Chuỗi dạng scientific notation, công thức hoặc dữ liệu không thể xác định chính xác phải báo lỗi. Preview cho user kiểm tra trước khi lưu.
- Nếu cùng dòng có SĐT và IMSI, tất cả định danh có mặt phải khớp **cùng một SIM**. Sai một định danh là lỗi, không lấy cột hợp lệ để che cột sai. Dòng trùng SIM được gộp cho phạm vi thực thi nhưng vẫn báo số dòng đầu vào.
- Backend áp giới hạn lại cho JSON, field whitelist, độ dài/định dạng từng giá trị, số dòng và account/session. Không nhận UUID SIM do client tự quyết định.
- Parse ở native Web Worker có timeout 5 giây và terminate khi quá hạn/huỷ/đóng UI để file nén hoặc định dạng lỗi không treo giao diện chính. Đọc tối đa đủ phát hiện vượt giới hạn; không parse phần dữ liệu không cần thiết. Kiểm tra phiên bản `xlsx` và các cảnh báo bảo mật của đường đọc file trong bước thực hiện; nếu cần, cập nhật hẹp parser từ nguồn chính thức, không tắt cảnh báo để bỏ qua.

Quyết định kỹ thuật khi triển khai/rà soát: dùng SheetJS chính thức 0.20.3, preflight trước materialize với giới hạn 20 MiB ZIP giải nén, 10.000 dòng vật lý, 256 cột và 150.000 cell records/workbook. File vượt ngân sách bị từ chối toàn bộ. CSV đếm mọi CR/LF vật lý, không dựa trạng thái quote; XLSX kiểm tra row/cell XML thật và XLS kiểm tra record BIFF, không tin worksheet dimension hay `!fullref` để cho phép cắt dữ liệu.

### 5.3. Dữ liệu và context cho agent

Danh sách nhập lưu tên file đã giới hạn, sheet/mapping, các dòng định danh đã chuẩn hoá, UUID SIM đã resolve theo từng dòng, số lượng/timestamps và chủ sở hữu. Không lưu toàn worksheet hoặc nội dung file gốc.

Model nhận metadata ngắn gọn của danh sách **đang được user chọn** và một UUID danh sách do server cung cấp. Tool chuẩn bị action dùng nguồn `import` theo UUID đó; backend kiểm tra nó thuộc đúng account/session và được phép trong lượt đang xử lý. Không nhét toàn bộ file vào prompt, không để model tự tạo danh sách SĐT/IMSI thay cho file.

Nội dung tên file/cell là dữ liệu không đáng tin, không có quyền sửa system prompt hay cho phép execute. Log không ghi nội dung dòng, SĐT/IMSI hoặc token. Dữ liệu nhập không hợp lệ không được gửi cho OpenAI.

Import dùng client-generated UUID để retry cùng yêu cầu không tạo danh sách trùng; cùng UUID với payload khác trả conflict. Sau khi tạo, danh sách bất biến; đổi file/mapping tạo danh sách mới.

## 6. Lưu trữ, xoá và cleanup session

### 6.1. Trạng thái và UI

“Lưu trữ” nghĩa là giữ session lâu dài, loại khỏi danh sách đang hoạt động và miễn cleanup. Có bộ lọc Đang dùng / Đã lưu trữ, nút Lưu trữ / Bỏ lưu trữ và Xoá. Session đã lưu trữ vẫn mở và tiếp tục trao đổi được; trạng thái lưu trữ không tự mất khi gửi tin.

Xoá có modal xác nhận nêu rõ sẽ xoá lịch sử chat, đề xuất và các danh sách nhập, **không hoàn tác hoặc xoá dữ liệu SIM/nhóm/mã đã được thao tác thành công**. Xoá xong chọn session còn lại hoặc hiện trạng thái trống. Xoá session của account khác trả 404. Session đang có lượt agent còn lease hợp lệ không cho xoá/lưu trữ/bỏ lưu trữ; trả 409 và yêu cầu chờ.

### 6.2. Inactive được tính thế nào

Thêm `lastActivityAt` riêng. Cập nhật khi tạo session, ghi nhận một yêu cầu mới, hoàn tất/thất bại lượt agent, nhập danh sách thành công, xác nhận/huỷ/xuất một action hợp lệ hoặc đổi trạng thái lưu trữ. Retry idempotent đã được ghi nhận không tạo sự kiện hoạt động mới.

Đọc lịch sử, mở drawer, polling, GET action, khôi phục lease quá hạn và cron không làm mới `lastActivityAt`. Vì vậy để tab mở hoặc polling không giữ session vô thời hạn. Bỏ lưu trữ đặt mốc hoạt động mới để session cũ không bị cron xoá ngay.

### 6.3. Cron

- Dùng `@nestjs/schedule` đã cài, chạy mỗi giờ; không thêm cron EC2 hoặc sửa `deploy.yml`.
- Xoá session chưa lưu trữ với `lastActivityAt <= thời điểm chạy - 72 giờ`. Đây là 72 giờ trôi qua, không phải ba ngày lịch; session đủ tuổi bị dọn ở tick kế tiếp, thường trong vòng một giờ.
- Bỏ qua lease đang chạy hợp lệ. Lease bỏ dở đã hết hạn được khôi phục mà không thay đổi mốc hoạt động, sau đó kiểm tra lại điều kiện xoá.
- Xử lý theo batch nhỏ, tuần tự theo account bằng `runWithTenant`; không dùng model tenant ngoài account context. Không phụ thuộc token Vinaphone còn hạn hay cấu hình OpenAI.
- Mỗi batch khoá/recheck trong transaction trước khi xoá. Tranh chấp với tin nhắn mới, lưu trữ hoặc confirm được quyết định bằng khoá DB; không chỉ select một danh sách rồi xoá mù bằng ID.
- Có guard không chồng tick trong một process. Nhiều instance có thể chạy cleanup trùng nhưng điều kiện xoá và khoá DB làm thao tác idempotent; không cần queue/distributed scheduler cho tác vụ này.
- Cascade chỉ thuộc dữ liệu assistant. Ghi log số session đã xoá/thời gian/lỗi tổng quát, không ghi nội dung hội thoại/danh sách SIM. Lỗi một batch không làm dừng vĩnh viễn lịch cron.

### 6.4. Cạnh tranh và thứ tự khoá

Các phép thay đổi session và action thống nhất thứ tự khoá: account nếu cần điều phối lượt → conversation → action/import. Không có đường đã khoá action rồi mới quay lại khoá conversation. Không giữ transaction lúc gọi OpenAI hoặc đọc file.

Confirm/cancel/export lấy conversation cha trước action và kiểm tra nó còn tồn tại. Cleanup và xoá thủ công khoá conversation trước khi cascade. Nếu action đã commit trước khi xoá session, thay đổi nghiệp vụ vẫn còn; nếu session bị xoá trước, confirm trả 404 và không ghi nghiệp vụ. Lượt agent hoàn tất muộn vẫn phải thoả CAS lease hiện có, không tạo lại session đã mất.

## 7. Schema và API

Thay đổi additive:

- `AiConversation`: thêm `archivedAt: timestamptz?`, `lastActivityAt: timestamptz`; giữ các trường cũ. Index theo `(accountId, archivedAt, lastActivityAt, id)` phục vụ danh sách và cleanup trong account.
- `AiImport`: UUID; accountId/conversationId bắt buộc; client request UUID; tên file, sheet/mapping; rows JSON có cấu trúc và kết quả resolve; counts; createdAt. Composite FK `(accountId, conversationId)` → conversation, cascade khi xoá session; unique chống retry và index theo account/conversation/thời gian. Thêm vào tenant scope.
- Message payload giữ UUID/metadata danh sách đã dùng; không lặp toàn bộ rows trong mỗi message. Action tiếp tục lưu UUID SIM/snapshot đã đóng băng và nguồn chọn cần thiết cho review.

API bổ sung/mở rộng dưới prefix hiện tại:

| API | Ý nghĩa |
| --- | --- |
| `GET /ai/conversations?archived=false\|true` | Danh sách theo trạng thái, phân trang; trả thêm archivedAt/lastActivityAt |
| `PATCH /ai/conversations/:id` với `{ archived: boolean }` | Lưu trữ/bỏ lưu trữ |
| `DELETE /ai/conversations/:id` | Xoá session thuộc account |
| `POST /ai/conversations/:id/imports` | Nhận JSON các cột đã chọn, xác minh và lưu danh sách; không nhận file nhị phân |
| `GET /ai/conversations/:id/imports` | Danh sách metadata phân trang để dùng lại sau reload |
| `POST /ai/conversations/:id/messages` | Giữ requestId/content; thêm importId tuỳ chọn cho danh sách đang được chọn |
| `GET /ai/conversations/:id` | Action gắn đúng message trong trang, không giới hạn 20 action mới nhất độc lập |

Các endpoint hiện có giữ đường dẫn, JWT guard và dạng lỗi hiện tại. Cùng requestId nhưng content hoặc importId khác trả 409. Các truy vấn và raw SQL đều có account predicate; không nhận accountId từ body để phân quyền. Imports bị rate-limit theo account, tái sử dụng cơ chế giới hạn đang có thay vì mở một đường ghi không giới hạn.

Backfill `lastActivityAt` của session cũ từ mốc mới nhất của conversation, message và action; tất cả session cũ mặc định chưa lưu trữ. Migration không thay đổi nghiệp vụ hoặc xoá session. Chỉ bật scheduler sau khi code tenant-aware mới đã khởi động; giải thích trong release notes rằng session chưa lưu trữ đã inactive quá 72 giờ sẽ đủ điều kiện cleanup. Giữ workflow deploy hiện tại. Rollback code có thể để lại cột/bảng mới; không chạy migration down xoá dữ liệu.

## 8. Kiểm chứng chấp nhận

1. Nhóm TEST có SIM thật: yêu cầu gỡ toàn nhóm tạo preview mà không cần user nhập định danh; chỉ gỡ khi bấm xác nhận. Thêm/gỡ thành viên giữa preview và confirm gây stale; nhóm trống/tên trùng/quá 500 bị chặn.
2. Nhóm nguồn và đích khác nhau được xử lý đúng; source scope không cho chạm account khác. Các lệnh identifiers cũ vẫn chạy.
3. Gửi nhiều lượt, xác nhận/cancel một số action, phân trang lịch sử và reload: mỗi action vẫn ở đúng lượt chat; hoàn tất thu gọn, mở lại xem được danh sách/kết quả và không thực thi lần hai.
4. File Excel/CSV với SĐT/IMSI/IMSI nội bộ, zero đầu, BOM/quoted CSV, nhiều sheet, dòng trống/trùng; sai mapping, công thức, định danh không khớp nhau, SIM không tìm thấy, vượt size/dòng và parse timeout đều cho kết quả rõ ràng; không thành công một phần.
5. Upload riêng không gọi model/ghi nghiệp vụ. Chỉ metadata danh sách đã chọn đi vào context; giả mạo importId ở account/session khác hoặc importId ngoài lượt bị chặn. Retry upload/message không tạo bản ghi/thực thi trùng; reload chọn lại danh sách được.
6. Cron dùng đồng hồ giả: trước/sau ngưỡng 72 giờ, archived, unarchive, GET/polling, lease live/expired, batch lỗi và tick lặp. Session lưu trữ không bị cron xoá; file rows cùng session được dọn khi xoá.
7. PostgreSQL thật: cleanup/delete tranh chấp với archive/send/confirm và nhiều instance không xoá nhầm/ghi sau khi mất session; dữ liệu nghiệp vụ đã commit giữ nguyên. Mọi kiểm tra dùng DB dùng một lần, không dọn session thật để test.
8. Chạy test tập trung rồi bộ test API/dashboard phù hợp, Prisma validate/migrate trên DB dùng một lần, build cả hai; lint các file thay đổi; UI smoke desktop/mobile/keyboard với fixture file. Không dùng pass build để che lỗi lint mới.

Các lựa chọn triển khai nhỏ (tên helper, chia component, chi tiết DTO) do builder quyết định trong kiến trúc hiện tại. Không mở rộng scope để làm sạch toàn bộ repo hoặc thêm cơ chế lưu file chưa được yêu cầu.
