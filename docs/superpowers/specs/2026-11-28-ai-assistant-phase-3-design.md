# AI assistant phase 3

## Phạm vi đã được yêu cầu

Hoàn thiện phase 3 sau bản thử panel chia đôi: kéo thả Excel/CSV vào chat, hiển thị hoạt động thực tế ở local/staging và stream phản hồi. Giữ panel hiện tại và bỏ nhãn nhập liệu như đã triển khai. User yêu cầu lập plan và triển khai ngay trong phiên này.

## Thiết kế

- Kéo một file vào vùng chat mở cùng dialog chọn sheet/cột đang có. Không tự nhập hay tự gửi chat. Giữ giới hạn parser, xác minh server và không lưu file gốc. Thả nhiều file, file sai định dạng/quá dung lượng hoặc khi đang bận phải báo rõ; không đọc file đó.
- Thêm `POST /ai/conversations/:id/messages/stream`, body giống endpoint JSON hiện tại, JWT trong Authorization header. Giữ endpoint cũ để tương thích. Cả hai chạy cùng claim/requestId/lease và agent loop.
- Dùng `model.stream()` của LangChain đã cài. Chỉ text công khai được stream; không đưa reasoning, prompt, token hay raw tool results lên UI. Nội dung đang stream là bản nháp. Xoá bản nháp của một vòng gọi model khi nó chuyển sang tool. Sau khi có preview, dùng thông điệp chờ duyệt chuẩn thay cho lời model có thể khẳng định đã sửa dữ liệu.
- SSE gửi `ready`, `accepted`, `text`, `reset`, `activity`, `result`, `error` trong envelope chứa conversationId/requestId. Heartbeat 10 giây. Chỉ `result` sau transaction finish mới xác nhận hoàn tất; UI tải bản ghi DB cuối cùng và thẻ preview từ API hiện tại.
- Backend chỉ chấp nhận vòng model có Responses status `completed`; EOF/failed/incomplete không được lưu như câu trả lời hoàn tất.
- Mất kết nối không huỷ turn đã claim. Dừng gửi SSE, giải phóng heartbeat/listener; server hoàn tất trong deadline/lease hiện tại. UI xoá bản nháp và đọc/poll DB; retry bằng cùng requestId không chạy lại model. Không tạo message giả đã hoàn tất, không tự xác nhận action.
- Hoạt động là sự kiện thật từ agent loop: bắt đầu/kết thúc gọi model; tool đã validate input bắt đầu/kết thúc, tên thao tác/phạm vi ngắn, số lượng, elapsedMs và thành công/thất bại. Không hiển thị suy luận nội bộ. Thu gọn bằng AntD Collapse và giữ trong lượt chat hiện tại; không lưu trace vào DB.
- Server quyết định trace qua `APP_ENV`, mặc định `NODE_ENV` (development khi chưa có). Chỉ `development`, `local`, `staging` được bật; production và giá trị lạ tắt. Dashboard dùng tín hiệu `ready.debug` từ server, không dựa vào Vite DEV.
- SSE dùng `Cache-Control: no-cache, no-transform` và `X-Accel-Buffering: no`; không thay deploy.yml. Reader giới hạn frame 64 KiB và thời gian đọc 65 giây. Client chậm bị ngắt stream nếu write buffer vượt 64 KiB, turn vẫn hoàn tất.

## Các lựa chọn

SSE POST được chọn vì request gắn trực tiếp với một turn, hỗ trợ JWT và không cần broker hay kết nối socket riêng. WebSocket thêm vòng đời kết nối không cần thiết; tiếp tục polling không stream được câu trả lời. Trace không lưu DB để tránh schema/migration và lưu thêm dữ liệu chẩn đoán; sau reload vẫn xem được kết quả/action đã lưu.

## Bất biến

- Account từ JWT/tenant context; không nhận accountId phân quyền từ request.
- Giữ requestId idempotent, account lock, CAS lease, một active turn và giới hạn model/tool/deadline.
- Chỉ explicit confirm mới thực thi CRUD; dữ liệu gốc Vinaphone chỉ đọc.
- Không lưu file gốc, không thêm cron/migration/dependency, không sửa deploy.yml, không commit/push/deploy.
- Giữ toàn bộ thay đổi phase 1/2 đang chưa commit và phiên đăng nhập local.

## Chấp nhận

Test protocol/stream transport, gate production/staging, tool validation/redaction, interruption/idempotency/tenant isolation; test parser và file-drop guard. Build hai repo, chạy suite hiện có, kiểm tra UI kéo thả, stream từng phần, trace, panel đóng/mở/chuyển trang. Kết quả lưu DB vẫn đúng khi client ngắt.
