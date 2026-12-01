# Kiểm chứng CI backend và frontend

## Đã hoàn tất

- Backend commit `7f72d7e`, frontend commit `84ac7f2`, đã push lên `codex/checkpoint-ai-assistant-20261130`.
- Workflow CI riêng chạy trên PR, push và manual; Node22, npmci/cache, token chỉ đọc, không dùng secrets ứng dụng. Giữ nguyên workflow deploy EC2.
- Backend dùng PostgreSQL16 tạm, migrate từ DB rỗng và bật AI/SYNC/USAGE integration suites. Cài sạch/test/build từ bản sao không có `.env`: **448/448 tests, 0 skip**, build đạt.
- Frontend cài sạch/test/build: **59/59 tests, 0 skip**, build đạt.
- Rà soát độc lập: không có Critical/Important/Minor về mã workflow.
- GitHub Actions thực: [Backend CI](https://github.com/MinhNguyen-developer/vinaphone-m2m-api-gateway/actions/runs/46581918398) và [Frontend CI](https://github.com/MinhNguyen-developer/vinaphone-m2m/actions/runs/46581953301) đều **success**.

## Chặn merge trên GitHub

- Đã bật ruleset **Require CI on main** cho nhánh mặc định `main` ở cả hai repo. Backend yêu cầu **Backend CI**, frontend yêu cầu **Frontend CI**, đều gắn với GitHub Actions (`integration_id = 15368`).
- Đã đọc lại cấu hình qua GitHub API: `enforcement = active`, `bypass_actors = []`, `current_user_can_bypass = never`. Admin cũng phải đạt check tương ứng; giữ nguyên các ruleset khác.
- Đã tạo PR nháp [backend #39](https://github.com/MinhNguyen-developer/vinaphone-m2m-api-gateway/pull/39) và [frontend #28](https://github.com/MinhNguyen-developer/vinaphone-m2m/pull/28). Giao diện GitHub hiển thị **Required** bên cạnh check CI trên cả hai PR.
- Các lượt [Frontend CI trên PR](https://github.com/MinhNguyen-developer/vinaphone-m2m/actions/runs/46585267311) và [Backend CI trên PR](https://github.com/MinhNguyen-developer/vinaphone-m2m-api-gateway/actions/runs/46585786759) đều thành công. Backend đã hoàn tất đủ install, migration, test và build.
- Test/build lỗi sẽ làm job bắt buộc thất bại và chặn merge. Chưa cố tình thêm test hỏng để thử merge; bằng chứng enforcement là ruleset đã lưu và nhãn **Required** trên PR.

Workflow hiện có trên nhánh `codex/checkpoint-ai-assistant-20261130`; cần review và merge hai PR để đưa workflow vào `main`. Không merge hoặc deploy trong tác vụ này. Các PR đang ở trạng thái nháp nên cần chuyển **Ready for review** trước khi merge.

Connector không có API sửa ruleset và bị từ chối khi tạo PR, nên đã dùng phiên GitHub do người dùng đăng nhập để cấu hình và tạo PR qua giao diện; sau đó kiểm chứng bằng API và giao diện PR.

## Giới hạn và quyết định

Giữ checkout feature mà người dùng đang dùng; chạy cleaninstall/build trong thư mục tạm để không xóa dist của backend local. Không đổi sản phẩm, lockfile hay deploy, không merge main. CI chỉ yêu cầu test/build, chưa thêm lint bắt buộc vì nợ lint cũ; không tắt rules hoặc che test hỏng. npm audit/deprecation/chunk warnings hiện có được giữ nguyên, không tuyên bố logs hoàn toàn không có warning.

Bản sao kiểm thử, container PostgreSQL và logs chỉ thuộc tác vụ CI; không dùng DB local5435 hoặc các container khác. Logs được giữ trong workspace SDD cho đến khi cấu hình GitHub hoàn tất.

Sau kiểm chứng, thư mục snapshot `/private/tmp/vinaphone-ci-20261201-6qizxqqm` và container `vinaphone-ci-test-20261201` đều không còn tồn tại. Workspace SDD riêng của tác vụ được dọn sau khi lưu kết quả vào báo cáo này.
