# CI cho backend, frontend và điều kiện merge

## Mục tiêu

Mọi pull request được chạy test và build bằng GitHub Actions. Nhánh mặc định
`main` của mỗi repo yêu cầu check CI tương ứng đạt trước khi merge.

## Cách triển khai

- Chọn workflow CI độc lập cho từng repo, không sửa workflow deploy EC2.
- Phương án chỉ thêm workflow không đủ chặn merge; phải cấu hình required status
  check trong branch protection/ruleset của `main` trên GitHub.
- Không dùng workflow deploy để chạy PR test vì nó sở hữu quyền/secrets production.
- Giữ checkout feature hiện tại; xác minh build trong bản sao tạm để không xóa
  `dist` của backend đang chạy. Không merge vào main hoặc deploy trong tác vụ này.

## Hợp đồng CI

- Workflow chạy với `pull_request`, `push`, `workflow_dispatch`; không lọc path.
- Node 22, `npm ci`, cache npm theo lockfile; quyền `contents: read`.
- Backend required check: `Backend CI`. PostgreSQL 16 riêng, DB
  `vinaphone_ci_test`, chạy `prisma migrate deploy`, bật cả
  `AI_TEST_DATABASE_URL`, `SYNC_TEST_DATABASE_URL`, `USAGE_TEST_DATABASE_URL`,
  `npm test -- --ci --runInBand` và `npm run build`.
- Frontend required check: `Frontend CI`. Chạy `npm test` và `npm run build`.
- Không bỏ qua test hỏng bằng `continue-on-error` hoặc sửa assertion để làm CI xanh.
- Không thêm lint bắt buộc trong phase này: yêu cầu là test/build và repo có nợ lint
  đã biết. Không đổi lint rules hoặc che lỗi.
- Workflow không dùng secrets ứng dụng, không gọi OpenAI/Vinaphone thật; DB CI chỉ
  chứa fixture. Mỗi job timeout 15 phút; hủy run cũ của cùng PR/ref.
- Giữ các bảo vệ đang có trên `main`; bổ sung check tương ứng. Không gỡ required
  check khác, không bật force push. Required check cũng áp dụng cho admin.

## Kiểm chứng và giới hạn

Kiểm tra YAML, dependency install/build sạch, migration trên PostgreSQL tạm và toàn
bộ test (bao gồm opt-in). Push lên feature branch để quan sát GitHub Actions thực.
Đọc lại cấu hình required checks sau khi lưu. Quyền GitHub hiện có là admin trên
cả hai repo; connector chưa có API chỉnh branch protection nên dùng giao diện
GitHub nếu cần. Nếu phải đăng nhập/xác minh lại, hoàn tất file CI trước khi yêu cầu
người dùng thực hiện bước xác thực đó.
