# Thiết kế đồng bộ Vinaphone chung

Ngày: 2026-11-30. Trạng thái: bản thiết kế để duyệt trước khi triển khai.

## Mục tiêu và quyết định đã chốt

- Một nút Đồng bộ dùng được từ mọi trang. Mặc định đồng bộ tất cả job và tất cả SIM của tài khoản đang đăng nhập.
- Người dùng có thể chọn job và giới hạn dữ liệu SIM vào một hoặc nhiều SĐT/IMSI.
- Các job chạy tuần tự trong một lượt; người dùng đã chọn phương án này.
- Mỗi trang/lô Vinaphone trả thành công được upsert trước khi tải trang/lô tiếp theo. Một lô lỗi không làm mất các lô đã lưu.
- Progress dùng Ant Design Progress và Steps qua SSE, lưu DB để reload/đóng mở tab vẫn thấy đúng lượt đang chạy.
- Backend có log tiến trình theo lượt và step. Lỗi phát sinh được log và đẩy ngay qua SSE, kèm step/operation đang lỗi, kể cả khi đang retry hoặc các request khác trong lô chưa xong.
- Báo lỗi không kết thúc sớm toàn bộ lượt: retry có giới hạn, giữ dữ liệu cũ của đơn vị bị lỗi, rồi xử lý các phần độc lập còn lại tới khi mọi step có trạng thái cuối.
- Có màn hình Lịch sử đồng bộ để xem các lượt, chi tiết từng step và thử lại phần lỗi. Người dùng đã chọn phạm vi này; không thêm dừng/tiếp tục lượt đang chạy.
- Giữ phần sửa độ chính xác dung lượng đang có trong working tree. Không sửa deploy.yml, không tự bật lịch cron, không chạy sync toàn bộ để kiểm thử.

## Bằng chứng và phụ thuộc hiện tại

- Sim tham chiếu RatingPlan qua (accountId, ratingPlanId); gói cước cần sẵn sàng trước khi ghi SIM.
- GroupSim là danh mục nhóm thuê bao Vinaphone; khác nhóm thiết bị nội bộ do user quản lý.
- syncSims hiện tích lũy toàn bộ quickSearch rồi mới ghi DB. Các fetch danh mục cũng tích lũy trước khi upsert.
- Job tháng hiện gọi detail-plan cho SIM thường trước, rồi mới searchSanLuongThueBao cho SIM chủ, và chỉ lưu khi tải xong cả hai nguồn.
- Frontend chưa invalidate master-sims sau sync và chưa có handler syncMonthlyUsage.
- Thử trên SIM thành viên 841388217531: quickSearch.usagedData = 18673973 byte, tương đương 17.81 MB; detail-plan.dataUseInMonth = null.
- SIM chủ đúng của SIM đó là 841388405305. searchSanLuongThueBao trả dataUsed = 9618 tại thời điểm thử và totalData = 307200; ảnh Vinaphone sau đó hiển thị 9619/307200 MB. detail-plan.limitDataUsage cũng = 307200 nhưng dataUseInMonth = null.
- Tổng usedMB thành viên local không bằng sản lượng gói của SIM chủ. Chưa có chứng cứ rằng usagedData và dataUseInMonth có cùng kỳ tính.

## Các phương án

1. Một bộ điều phối theo tài khoản, các bước tuần tự: đơn giản hóa phụ thuộc, khóa chống chạy chồng và hạn chế request đồng thời. Đây là phương án người dùng chọn.
2. Tải song song hai danh mục độc lập rồi chạy phần còn lại tuần tự: nhanh hơn một phần nhỏ, nhưng tăng độ phức tạp điều phối và request đồng thời. Không chọn.

Mở rộng đã được người dùng yêu cầu: thay vì chỉ lưu trạng thái gần nhất trong sync_job_states, thêm lịch sử từng lượt và từng lỗi trong DB. Các step/counters là snapshot JSON có giới hạn trong một bản ghi lượt; lỗi/đơn vị cần retry có bảng riêng để phân trang và không mất target khi có trên 100 lỗi. Không tạo bảng cho từng dòng log console hoặc từng bản ghi sync thành công.

Giữ NestJS, Prisma/PostgreSQL, React Query, SSE và Ant Design hiện có. Không thêm queue, Python service, worker riêng hoặc dependency mới.

## Giao diện

- Đặt một nút Đồng bộ có menu cạnh icon thông báo ở topnav. Thay bốn nút riêng trong SyncPanel bằng control chung này; bỏ phần SyncPanel khỏi trang danh sách SIM.
- Bấm phần chính chạy tất cả với scope all. Menu có Đồng bộ tùy chọn để mở modal.
- Modal mặc định chọn Gói cước, Nhóm thuê bao, SIM, Dung lượng tháng; chọn tất cả SIM hoặc SIM được chọn.
- Dùng Select nhiều giá trị với tìm kiếm/phân trang từ API danh sách SIM hiện có; nhãn hiển thị SĐT và IMSI. Cho nhập trực tiếp SĐT/IMSI để sync thuê bao chưa có local. Không tải toàn bộ danh sách SIM vào selector.
- Scope selected yêu cầu ít nhất một định danh; tối đa 100 định danh duy nhất mỗi lượt. Hỗ trợ SĐT 0xxx/84xxx và IMSI đầy đủ. IMSI nội bộ nhập trực tiếp chỉ dùng được nếu local giải quyết duy nhất sang SĐT; không đoán một kết quả Vinaphone mơ hồ.
- Phạm vi SIM áp dụng cho job SIM và dung lượng. Các danh mục gói cước/nhóm thuê bao là dữ liệu chung trong tài khoản và luôn sync đầy đủ khi được chọn; modal ghi rõ phạm vi này.
- Nếu chọn SIM thì cần gói cước làm bước phụ thuộc; nếu chọn dung lượng tháng thì cần làm mới SIM/SOG và gói cước trước. Modal thể hiện các bước phụ thuộc được tự thêm để người dùng biết kế hoạch thực thi.
- Khi một lượt đang chạy, vô hiệu hóa nút chạy mới; vẫn xem dashboard và dropdown tiến trình được. Đóng modal hoặc chuyển trang không hủy công việc trên server.
- Trong dropdown thông báo hiển thị một lượt sync chung, scope, thanh Progress, Steps dọc, bước đang chạy, số bản ghi đã ghi/đang xử lý, cảnh báo và timestamp. Không đặt thêm progress bar trong trang danh sách.
- Các bước không được chọn không xuất hiện trong kế hoạch. Phân biệt đang chờ, đang chạy, hoàn tất, thiếu dữ liệu/lỗi một phần, thất bại và bỏ qua do phụ thuộc.
- Khi có lỗi, dropdown hiện Alert ngay với tên step, tác vụ/lô/SIM liên quan nếu có và trạng thái đang thử lại hay lỗi cuối cùng. Vẫn hiển thị các lỗi/cảnh báo chưa xử lý khi lượt chuyển sang bước khác; không để một thông báo progress mới xóa mất lỗi trước đó.
- Dùng nhãn/focus/keyboard của Ant Design, hiển thị trạng thái bằng chữ cùng màu, dropdown/modal có chiều rộng đáp ứng màn hình nhỏ.

## Màn hình Lịch sử đồng bộ

- Thêm menu Lịch sử đồng bộ và route /sync-runs, tách khỏi Lịch sử sử dụng dung lượng hiện có.
- Danh sách phân trang, mặc định 20 và tối đa 100 lượt/trang, mới nhất trước với id làm khóa phụ ổn định. Lọc theo trạng thái, ngày chạy (Asia/Ho_Chi_Minh), job và nguồn manual/cron/retry.
- Mỗi dòng có thời điểm bắt đầu/kết thúc, thời gian chạy, job/phạm vi (tất cả hoặc số SIM), trạng thái, step đang chạy, counters thành công/lỗi/bỏ qua và liên kết tới lượt gốc nếu là retry. runId UUID có thể copy để đối chiếu log.
- Trạng thái lượt: queued, running, completed, partial, failed, interrupted. Đang thử lại là trạng thái hiển thị của step/request khi lượt vẫn running, không phải một lượt mới.
- Chi tiết dùng Drawer với Steps/Progress, thời điểm và counters mỗi step, bảng issue phân trang lọc theo step/trạng thái. Hiển thị rõ target/SIM/lô, loại lỗi, số attempt, thời điểm, thông báo đã lọc và đã phục hồi hay chưa; không tải toàn bộ lỗi của lượt lớn vào một response.
- Danh sách và chi tiết lượt đang chạy cập nhật qua SSE; lịch sử đã kết thúc đọc từ DB. Lượt cuối giữ dữ liệu và trạng thái sau khi reload, logout/login hoặc chạy lượt mới.
- Có nút Thử lại phần lỗi cho lượt đã kết thúc có target phù hợp; không cho retry lượt đang chạy hoặc khi tài khoản đã có một lượt khác chạy. Nút disable nếu không có phần lỗi còn có thể thử lại.
- Trước retry thủ công, hiển thị kế hoạch do backend tính: job, phạm vi, số target và phụ thuộc cần thêm. Khi không thể xác định SIM của trang nguồn lỗi, ghi rõ sẽ chạy lại bước đó trong phạm vi gốc, không âm thầm chuyển retry một vài SIM thành sync tất cả.
- Sau khi chấp nhận retry, mở tiến trình lượt mới; giữ liên kết hai chiều lượt gốc/lượt retry. Không sửa kết quả cuối của lượt gốc thành thành công chỉ vì lượt sau thành công.
- Không thêm xóa lịch sử, cleanup tự động, dừng hay resume trong phạm vi đã chọn. Lịch sử bắt đầu từ feature mới; không suy diễn các lượt cũ từ bốn snapshot job hiện có.

## Thứ tự thực thi

1. Gói cước: fetch từng trang, upsert ngay từng lô, rồi mới lấy trang tiếp.
2. Danh mục nhóm thuê bao: fetch từng trang và upsert ngay.
3. SIM: quickSearch từng trang hoặc từng keySearch; cập nhật SIM và usage_history theo lô nhỏ ngay sau khi trang đó sẵn sàng. Dùng fallback get-data-used chỉ khi thiếu usage hợp lệ như phần sửa hiện tại.
4. Thành viên nhóm gói cước: xử lý các nhóm SOG liên quan, ghi từng trang memberOfGr ngay khi nhận.
5. Dung lượng SIM chủ: searchSanLuongThueBao theo lô, ghi monthly_data_usage ngay sau mỗi lô. Đưa bước này trước phần SIM thường để trang Sim chủ có dữ liệu sớm.
6. Dung lượng tháng SIM thường: detail-plan với concurrency có giới hạn và nghỉ giữa các lô như hiện tại; mỗi lô hoàn tất thì ghi ngay.
7. Cảnh báo/tổng hợp: cập nhật dựa trên dữ liệu đã lưu của các SIM bị tác động, hoàn tất trạng thái và phát SSE.

Trong một job có thể có các request nhỏ đồng thời theo giới hạn sẵn có (ví dụ detail-plan tối đa 10); các job/bước lớn không chạy song song. Tải dữ liệu qua HTTP không nằm trong transaction DB dài.

Nếu người dùng chỉ chọn danh mục, chỉ thực thi các bước danh mục tương ứng. Khi SIM và dung lượng được chọn cùng nhau, dùng chung tập SIM đã lấy để không chạy lại quickSearch toàn bộ.

## Chọn đúng SIM bằng keySearch

- Không ghép nhiều SĐT thành một chuỗi keySearch nếu upstream chưa chứng minh hỗ trợ.
- Mỗi định danh sau khi chuẩn hóa có một truy vấn keySearch riêng; phân trang đầy đủ nếu có nhiều kết quả. Lọc chính xác SĐT/IMSI được chọn trước khi ghi.
- Kết quả tìm kiếm gần đúng không mở rộng phạm vi ghi. Không tìm thấy/không giải quyết duy nhất thì báo định danh đó; không chuyển sang sync tất cả.
- Khử trùng một SIM được chọn bằng cả SĐT lẫn IMSI. Không chuyển SĐT sang Number trước khi xử lý tiền tố 0/84.
- SIM được chọn phải thuộc tài khoản từ JWT hoặc được trả bởi token A của chính tài khoản đó. DTO không nhận accountId để phân quyền.
- Với SIM thành viên, thêm SIM chủ qua sog.msisdn_chu_nhom/sogMaster vào phần ngữ cảnh cần thiết: cập nhật bản ghi SIM chủ và dung lượng gói của chủ nếu job dung lượng được chọn. Báo rõ số SIM chủ được tự bổ sung.
- Việc tải danh sách thành viên của nhóm liên quan chỉ cập nhật cache quan hệ sim_group_members. Không sync dữ liệu chính/usage của các SIM ngoài tập được chọn và SIM chủ ngữ cảnh.

## Nguồn dữ liệu, tính nhất quán và ghi tăng dần

- Giữ sims.usedMB/usage_history.usedMB lấy từ quickSearch.usagedData (hoặc fallback byte get-data-used), chia 1024² và làm tròn tối đa 2 chữ số.
- monthly_data_usage của SIM chủ lấy dataUsed và totalData từ searchSanLuongThueBao; đây là số MB theo response đã đối chiếu với UI Vinaphone.
- monthly_data_usage của SIM thường lấy dataUseInMonth chuyển byte sang MB; limitDataUsage giữ đơn vị MB như luồng hiện có. Không lấy totalData trả cho SIM thành viên từ searchSanLuongThueBao để thay hạn mức gói chủ.
- Không tự thay dung lượng tháng bằng quickSearch khi field tháng null; chưa xác nhận cùng kỳ tính. Không lấy tổng usedMB local làm sản lượng gói chủ.
- Giá trị 0 hợp lệ khác null/thiếu/NaN/âm. Chỉ upsert khi fetch, validate và các phụ thuộc của đơn vị đó đã thành công. Request/record lỗi không sinh update với giá trị mặc định, null hoặc collection rỗng thay cho dữ liệu cũ.
- Nếu quickSearch và fallback đều không có usage hợp lệ, bỏ qua transaction SIM + usage_history của SIM đó: giữ bản ghi cũ nguyên trạng, hoặc không tạo SIM mới với số 0 giả. Báo issue để retry sau. Đây là cập nhật theo yêu cầu mới về bảo toàn dữ liệu, thay cho đề xuất trước đó vẫn cập nhật metadata khi thiếu usage. Giá trị 0 hợp lệ từ Vinaphone vẫn được ghi.
- Đối với bản ghi monthly_data_usage, coi usage/quota là một cặp từ cùng nguồn. Khi thiếu/không hợp lệ một trong hai field cần thiết, không upsert cặp dữ liệu đó, giữ bản ghi cũ và ghi DATA_MISSING; không tạo quota-only rồi hiển thị usage thành 0. Dữ liệu null đã tồn tại từ trước vẫn được UI hiển thị là chưa biết.
- Ghi các field hợp lệ của một bản ghi tháng trong cùng upsert; SIM và usage_history từ cùng kết quả quickSearch được ghi cùng transaction theo lô nhỏ. Không ghi đè note, mã SIM, nhóm thiết bị hoặc trạng thái quản lý do user sửa ngoài các chuyển trạng thái tự động đã có.
- Upsert dùng unique key theo tài khoản. Khi trang tiếp theo lỗi, các trang đã commit được giữ nguyên và được phản ánh trong kết quả lỗi một phần.
- Giữ dữ liệu cũ áp dụng cho SIM/lô/thao tác bị lỗi; các lô thành công vẫn cập nhật ngay, không rollback toàn bộ tài khoản khi một phần lỗi. Nếu transaction một lô rollback do một record lỗi, chỉ tách ra xử lý từng record sau rollback đã xác nhận để phần hợp lệ vẫn được ghi; mỗi record vẫn giữ tính atomic của các bảng liên quan.
- Không xóa rồi tạo lại SIM, lịch sử tháng hoặc toàn bộ thành viên nhóm trước fetch. Khi một trang thành viên nhóm lỗi, giữ các liên kết cũ; không dùng kết quả nhóm chưa đầy đủ để xóa các thành viên còn thiếu.
- UI Sim chủ hiển thị dấu — nếu dataUsedMB chưa biết; cột còn lại cần cả usage lẫn quota hợp lệ. Không dùng ?? 0 cho dữ liệu tháng chưa biết. Dùng formatter MB tối đa hai chữ số thống nhất.
- Frontend tải lại các query liên quan khi có bản ghi mới đã lưu (gộp thông báo tối đa khoảng một lần mỗi 5 giây) và ngay khi lượt kết thúc, kể cả kết thúc lỗi một phần. Không polling liên tục; dùng SSE hiện có.
- Tháng dữ liệu được backend chốt theo Asia/Ho_Chi_Minh ở đầu lượt; frontend chọn tháng theo cùng timezone. Vì upstream không có tham số chọn tháng, kiểm tra lại tháng trước mỗi request và trước commit dữ liệu usage. Nếu đi qua đầu tháng mới, bỏ kết quả usage chưa commit và đánh dấu các đơn vị phụ thuộc tháng còn lại là không thể xử lý trong lượt này; các bước độc lập vẫn đi tới kết quả cuối. Không gán dữ liệu tháng mới vào tháng cũ hoặc âm thầm đổi tháng giữa lượt. Chạy lượt mới cho tháng mới.
- Chọn nguồn monthly theo SOG được xác minh trong lượt hiện tại từ quickSearch hoặc detail fallback, không suy đoán từ cache nếu refresh không phân loại được chủ/thành viên. Giữ SOG đã lưu khi upstream thiếu thông tin, nhưng bỏ qua phần monthly của SIM đó với issue rõ ràng. Cờ phân loại đã xác minh chỉ cần nằm trong ngữ cảnh lượt đang chạy, không thêm cột freshness riêng.

## API và trạng thái

- Thêm POST /sync/runs. Body mặc định tương đương jobs = [ratingPlans, groupSims, sims, monthlyUsage], scope = { mode: all }.
- Body tùy chọn: jobs là tập enum không rỗng; scope = { mode: selected, identifiers: [...] } hoặc { mode: all }. Validate kiểu, số lượng, định dạng và khử trùng. Nếu chỉ có job danh mục, scope selected không có ý nghĩa và UI dùng scope all.
- Trả 202 với runId UUID, scope và danh sách bước đã bao gồm phụ thuộc. Chấp nhận HTTP chỉ có nghĩa lượt đã được đăng ký, không báo sync xong.
- Đăng ký trạng thái và giữ khóa theo tài khoản cho toàn bộ lượt trước khi trả 202. Chạy trùng trả 409 rõ ràng, gồm cả request cũ/cron chồng vào lượt mới.
- Thêm trạng thái syncAll vào GET /sync/status và SSE /sync/events, chứa thông tin lượt chung. Giữ các khóa job cũ để client/endpoint cũ vẫn dùng được.
- SyncRun/sync_runs là nguồn lịch sử chuẩn, mỗi lượt có UUID riêng: accountId, nguồn chạy, jobs, scope, tháng, status, startedAt/finishedAt, retryOfRunId nullable, revision và details JSONB chứa steps/counters. retryOfRunId tham chiếu lượt trước cùng tài khoản. Terminal state của lượt không bị lần chạy tiếp theo ghi đè.
- SyncRunIssue/sync_run_issues lưu từng đơn vị lỗi/cảnh báo: UUID, accountId, runId, stepId, operation, targetKey/target tối thiểu có kiểu, code, thông báo đã lọc, HTTP status, attempt, firstOccurredAt/lastOccurredAt, retryAt/resolvedAt, trạng thái retrying/recovered/failed/blocked. Unique theo (accountId, runId, stepId, operation, targetKey) để retry cùng đơn vị cập nhật đúng issue, không tạo bản sao cho mỗi attempt.
- Lưu đầy đủ target lỗi trong bảng issue, không cắt mất target sau 100 lỗi. Snapshot/SSE chỉ kèm preview có giới hạn hoặc một issue delta; xem toàn bộ bằng API phân trang. Không lưu payload Vinaphone, token hay raw Axios error.
- sync_job_states giữ summary/lastSyncedAt tương thích các endpoint cũ; không thêm một bản sao details vào bảng này nữa. Payload syncAll lấy run đang hoạt động hoặc run mới nhất từ SyncRun. Trạng thái run/issue và summary liên quan được ghi nhất quán qua transaction ngắn.
- API history: GET /sync/runs, GET /sync/runs/:runId, GET /sync/runs/:runId/issues và POST /sync/runs/:runId/retry. Chi tiết trả retryPlan để UI xác nhận; POST retry tự tính lại từ issue server, không tin job/target/accountId do client tự mở rộng.
- Phần trăm dựa vào tiến độ các bước được chọn, không đi lùi; chỉ đạt 100 khi mọi bước đã có kết quả cuối cùng. Số bản ghi lưu được tính sau commit, không chỉ sau fetch.
- Lượt chung phân biệt completed, partial và failed. partial nghĩa có kết quả đã ghi nhưng còn request/định danh/field cần thiết bị lỗi hoặc thiếu; không gắn nhãn thành công toàn bộ.
- Các khóa job cũ giữ bốn state hiện tại để tránh làm vỡ client cũ; trạng thái partial và chi tiết bước thuộc payload lượt chung mới.
- lastSyncedAt chỉ thay khi phần tương ứng hoàn tất đầy đủ; lượt partial vẫn có thời điểm kết thúc/counters trong details. Hiển thị cả scope để không hiểu lần sync một SIM là sync đầy đủ toàn tài khoản.
- Lưu chuyển bước và kết quả cuối ngay; các cập nhật counters trong cùng bước được throttle như cơ chế persist hiện có. Reload/tab mở lại dùng trạng thái server đã lưu và SSE.
- API restart đánh dấu lượt queued/running cũ là interrupted, giữ dữ liệu đã ghi và bước/counters/issue. Không tự tiếp tục hoặc chạy lại âm thầm; dùng cơ chế retry thủ công từ màn lịch sử.
- Dev hiển thị lỗi đã loại token/headers; production hiển thị thông báo lỗi chung cùng tên bước/counters, không trả chi tiết nội bộ.

## Log backend và báo lỗi tức thời theo step

Yêu cầu bổ sung của người dùng: có log tiến trình trên backend; khi xảy ra lỗi phải log lỗi và frontend biết ngay lỗi gì, ở step nào.

### Log trên server

- Dùng NestJS Logger hiện có với dữ liệu có cấu trúc: timestamp, accountId, runId, stepId/tên step, operation, trang/lô, attempt/maxAttempts nếu đang retry, counters và thời gian xử lý. Định danh SIM chỉ có khi cần xác định bản ghi bị tác động; không dump danh sách SIM ở mỗi log.
- LOG khi bắt đầu/kết thúc lượt, chuyển bước, lưu xong một trang/lô và kết quả cuối. Số saved chỉ tăng và được log sau commit thành công. Chi tiết từng request SIM có thể ở mức DEBUG; không ghi một log LOG cho từng record của lượt hàng chục nghìn SIM.
- WARN cho retry, rate limit hoặc dữ liệu thiếu/bỏ qua; ERROR cho request hết retry, lỗi validation không thể xử lý, lỗi DB và lỗi làm dừng lượt. Phân biệt fetch/validate/persist/finalize để biết HTTP đã thành công nhưng ghi DB thất bại.
- Error log chứa mã lỗi, HTTP status nếu có, message/stack đã lọc và ngữ cảnh step. Tuyệt đối không log raw Axios error/config, Authorization, token A/B, password, khóa mã hóa hoặc query string có credential; áp dụng lọc cả message và stack.
- Mỗi lỗi có issueId liên kết với runId và stepId để đối chiếu thông báo UI với log server.

### Đẩy lỗi sang frontend

- Ngay tại catch của request hoặc thao tác DB, cập nhật issue trong trạng thái lượt và phát snapshot SSE có issue mới. Không đợi hết retry, hết Promise.allSettled của lô, hết step hoặc hết lượt mới báo lỗi.
- Cập nhật lỗi/chuyển trạng thái là sự kiện ưu tiên: bỏ qua throttle progress và throttle invalidate dữ liệu 5 giây. Phát SSE ngay trong tiến trình; yêu cầu persist trạng thái/issue ngay bằng force write theo thứ tự hiện có, không để DB chậm chặn thông báo lỗi. Nếu persist thất bại, retry DB có giới hạn, vẫn báo lỗi persistence qua SSE và phân loại các phần không còn ghi an toàn là blocked; đưa mọi step tới kết quả cuối thay vì để running vô hạn.
- Với lỗi còn retry: giữ step running, hiện Đang thử lại cùng attempt và thời gian chờ. Khi retry thành công, đánh dấu issue đã phục hồi; không tính mỗi attempt là một SIM thất bại và không làm lượt cuối bị partial chỉ vì một retry đã phục hồi.
- Khi hết retry, lỗi dữ liệu cần thiết hoặc lỗi DB: cập nhật lỗi cuối cùng của item/lô và step; lượt kết thúc partial/failed theo kết quả đã commit. Các lô độc lập có thể tiếp tục như chính sách lỗi đã chốt.
- Payload lỗi gồm issueId, runId, stepId, operation, thời điểm, mã nguyên nhân ứng dụng, message, httpStatus nếu có, thông tin trang/lô/SIM nếu có, attempt, retryInMs, retrying/resolved. Không truyền raw request/response/stack về client.
- Môi trường development trả message chi tiết đã lọc. Production giữ chính sách trước đây: message chung theo nhóm nguyên nhân, nhưng luôn có tên step/tác vụ và mã nguyên nhân an toàn (ví dụ UPSTREAM_UNAVAILABLE, RATE_LIMITED, TOKEN_EXPIRED, PERSISTENCE_ERROR, DATA_MISSING) để user biết phần nào đang gặp vấn đề.
- Frontend dùng payload SSE cập nhật Alert và Steps ngay, không chờ một request query status hoặc polling khác. Lỗi thuộc account hiện tại và run hiện tại; sự kiện cũ không được ghi đè trạng thái mới. Dùng revision tăng dần trong snapshot lượt để xử lý khởi tạo/reconnect và cập nhật đồng thời.
- Chặn khoảng trống đăng ký SSE giữa snapshot ban đầu và stream trực tiếp; subscribe stream cùng lúc tải snapshot, bỏ snapshot có revision cũ. Giữ ping/reconnect hiện tại.
- Mỗi issue mới/đổi trạng thái được phát dưới dạng sync-issue delta có runId/revision, không gửi lại hàng nghìn lỗi trong mỗi progress snapshot. UI hiện Alert tổng hợp theo step/mã lỗi, không tạo hàng nghìn toast; lịch sử lỗi chi tiết được phân trang từ SyncRunIssue.
- Reload/reconnect nhận lại preview tối đa 100 issue cùng tổng counters và step tương ứng từ DB; mọi issue vẫn truy vấn được qua lịch sử. Một lỗi xảy ra lúc tab đóng vẫn xuất hiện khi mở lại sau khi được persist. Không lưu toàn bộ log console vào DB.

## Retry và chạy tiếp sau lỗi

### Retry tự động trong cùng lượt

- Tối đa 3 attempt cho một đơn vị (1 lần đầu + 2 retry), backoff khoảng 2 giây, 4 giây và jitter nhỏ. Log/phát SSE từng lỗi và từng lần thử lại ngay khi phát sinh. Không thêm vòng lặp retry toàn bộ lượt tự động.
- Retry lỗi mạng, timeout và HTTP 429/5xx. Tôn trọng Retry-After hợp lệ của upstream. Áp dụng cooldown cho request Vinaphone trong tài khoản, tránh các request khác tiếp tục gọi trong khoảng bị hạn chế.
- Ngân sách chờ backoff tự động cho một đơn vị tối đa 60 giây, ngoài timeout từng request hiện có. Nếu Retry-After vượt ngân sách còn lại, không gọi sớm hơn upstream cho phép: ghi retryAt và RATE_LIMITED, đánh dấu các phần cần gọi Vinaphone trong cooldown là blocked rồi hoàn tất các bước còn xử lý an toàn được. Lượt retry thủ công cũng kiểm tra cooldown.
- Không auto-retry lỗi input/validation, 400/404, thiếu dữ liệu hợp lệ nhưng response đã thành công, hoặc lỗi FK/unique xác định. Báo rõ target và nguyên nhân để user thử lại sau khi nguồn/đầu vào đã được sửa.
- DB chỉ auto-retry lỗi tạm thời như kết nối chập chờn, deadlock/serialization sau khi transaction rollback hoặc qua upsert idempotent. Không retry một cách mù quáng lỗi schema/FK/unique. Tái dùng cùng payload/unique key để không tăng usage cộng dồn, tạo trùng history hoặc đếm saved hai lần.
- Sau khi hết retry của một đơn vị, giữ dữ liệu cũ, ghi issue cuối và tiếp tục đơn vị/lô độc lập tiếp theo. Không dùng circuit breaker chỉ vì một số SIM lỗi để kết thúc sớm toàn bộ lượt; mọi target phải được xử lý hoặc ghi rõ lý do không thể thực hiện.
- Khi không còn điều kiện chạy an toàn (token hết hạn, cooldown upstream, DB mất kết nối kéo dài hoặc thiếu phụ thuộc bắt buộc), không gửi request/ghi dữ liệu chắc chắn sai. Đánh dấu các đơn vị phụ thuộc là blocked/skipped có lý do, tiếp tục bước độc lập, và finalize mọi step/run. Đây là phần tiếp tục điều phối tới kết thúc, không phải nuốt lỗi hoặc báo thành công giả.
- completed chỉ khi toàn bộ phần cần thiết thành công; partial khi có dữ liệu đã commit và còn failed/blocked/skipped cần xử lý; failed khi không thể cập nhật phần dữ liệu yêu cầu nào. Retry đã phục hồi không tính failed; attempt count khác số target bị lỗi.

### Retry thủ công từ lịch sử

- Mỗi lần retry thủ công tạo SyncRun UUID mới với retryOfRunId trỏ tới lượt gốc. Giữ nguyên kết quả và issue cuối của lượt gốc; hiển thị liên kết để so sánh hai lượt.
- Với lỗi xác định được SĐT/IMSI/groupId/batch target, chỉ chạy lại các đơn vị đó và phụ thuộc cần thiết, khử trùng target và vẫn giới hạn theo account. Không lấy preview 100 lỗi làm toàn bộ danh sách retry.
- Giới hạn 100 định danh chỉ áp dụng cho scope selected do người dùng nhập ở POST /sync/runs, không áp dụng cho worklist retry do server xây dựng từ lịch sử của scope lớn. Retry có thể xử lý hàng nghìn target đã biết trong một lượt, đọc issue theo trang và thực thi theo lô giới hạn; client không được dùng API retry để tự gửi target vượt giới hạn. Scope retry lưu tham chiếu lượt gốc/điều kiện target và số lượng, không nhét toàn bộ target vào payload SSE hoặc JSON snapshot.
- Với lỗi trang danh mục/quickSearch không xác định được các record bị thiếu, retry nguyên step trong scope gốc vì phân trang upstream có thể đã thay đổi. retryPlan phải thông báo việc này trước khi user bấm xác nhận; không âm thầm coi số trang cũ là một snapshot bất biến.
- Với lượt interrupted, những step đang chạy/chưa bắt đầu có thể không có issue cho từng target. Retry-plan lấy cả các step chưa kết thúc, replay nguyên step trong scope gốc cùng các phụ thuộc cần thiết, và báo rõ có thể xử lý lại các record đã commit trong step dở dang. Không giả định counters là một checkpoint theo từng SIM; không bổ sung ledger thành công từng record trong feature này. Upsert idempotent và fetch lại nguồn bảo đảm replay không tạo trùng hoặc dùng payload cũ. Các step đã hoàn tất đầy đủ không được replay nếu không là phụ thuộc cần thiết.
- Không retry riêng một thao tác ghi DB bằng payload cũ từ lượt lịch sử. Lượt mới fetch lại nguồn và validate để tránh dữ liệu cũ ghi đè thay đổi mới. Các field quản lý nội bộ và chuyển trạng thái có điều kiện vẫn được bảo vệ.
- Lượt terminal chỉ đọc; retry đang chạy hoặc chạy trùng trong tài khoản trả 409. Lỗi token yêu cầu đăng nhập lại trước khi retry; target input không hợp lệ yêu cầu sửa input trước. Không dùng token hay scope của tài khoản khác.
- Nếu tháng gốc đã qua, không retry ghi usage tháng cũ bằng API chỉ trả tháng hiện tại. retryPlan đánh dấu các target phụ thuộc tháng đó không thể replay; người dùng có thể khởi tạo lượt đồng bộ mới cho tháng hiện tại. Các phần metadata không phụ thuộc tháng vẫn có thể retry.
- Mọi lượt retry mới dùng tháng hiện tại. Nếu replay step SIM để cập nhật metadata đồng thời lấy usage mới và ghi usage_history, UI ghi rõ phần history đó thuộc tháng hiện tại; không sửa history tháng gốc hoặc coi dữ liệu tháng mới là đã phục hồi số liệu tháng cũ.

## Lỗi, phụ thuộc, rate limit và cron

- Không giữ transaction DB khi chờ Vinaphone. Chạy request theo lô có giới hạn, giữ retry/backoff hiện có và xử lý 429 có thời gian chờ.
- Không mặc định coi ~5000 request/ngày trong comment là quota đã xác minh. Một lần detail-plan toàn bộ có thể cần khoảng một request/SIM (chưa tính retry); modal cần mô tả đây là bước chạy lâu, cho phép bỏ chọn hoặc thu hẹp phạm vi.
- Gói cước thiếu hoặc không lưu được thì không ghi SIM tham chiếu tới gói chưa có. Các bước phụ thuộc bị đánh dấu bỏ qua/lỗi; các bước độc lập vẫn được xử lý khi an toàn.
- Một lô HTTP/DB lỗi không ghi số 0 thay thế; retry rồi tiếp tục các lô độc lập. Nếu DB/trạng thái không còn ghi đáng tin cậy sau retry, đánh dấu các phần liên quan blocked và finalize, không tiếp tục tải hàng nghìn bản ghi không thể lưu. SSE/log là thông báo tức thời; khi DB đang mất kết nối không hứa lưu được lịch sử bền vững, persist kết quả cuối theo best effort khi kết nối trở lại.
- Token A hết hạn/401: không tiếp tục gọi upstream bằng token đó, yêu cầu đăng nhập lại và finalize các phần phụ thuộc là blocked; không tự đăng nhập bằng mật khẩu lưu trong DB. HTTP 403 không auto-retry đơn vị bị cấm; bước độc lập khác có thể tiếp tục nếu token vẫn hợp lệ và được phép.
- Cron/endpoint legacy tái sử dụng bộ điều phối và khóa; cron giữ danh sách job đang có (gói cước, nhóm thuê bao, SIM), chưa tự thêm dung lượng tháng hay đổi lịch chạy trong feature này.
- Thiết kế điều phối cho một API instance hiện tại. Không bổ sung điều phối nhiều instance trong phạm vi này.

## Migration và bảo toàn công việc hiện có

- Migration additive thêm sync_runs và sync_run_issues; thay cho đề xuất trước đây chỉ thêm details vào sync_job_states. Giữ nguyên bảng snapshot cũ, không sửa hoặc xóa migration cũ, kể cả migration AI có trong local DB nhưng không nằm ở nhánh main này.
- UUID cho run/issue và accountId; FK composite (accountId, runId) bảo đảm issue không tham chiếu run tài khoản khác. retryOfRunId cũng chỉ tham chiếu trong cùng account. Thêm hai model vào tenant scoping hiện có. Index (accountId, createdAt, id), (accountId, status, createdAt) cho run và (accountId, runId, stepId, status) cho issue; giới hạn payload message/target và phân trang API.
- Giữ nguyên migration hỗ trợ MB thập phân đang có. Prisma generate và kiểm tra migration trên DB tạm; backup trước khi áp dụng migration additive lên local ứng dụng.
- Không đổi dữ liệu xác thực, accountId, workflow deploy hoặc bật đăng nhập bằng tài khoản khác.
- Không tự commit/push các thay đổi cũ của người dùng cùng với tài liệu hoặc code feature mới. Tài liệu thiết kế/plan được lưu rõ theo quy trình Superpowers.

## Điều kiện nghiệm thu

- Một nút mặc định chạy mọi job theo thứ tự; tùy chọn job thực thi đúng các bước và phụ thuộc đã hiển thị.
- Sync theo nhiều SĐT/IMSI dùng keySearch, khử trùng, lọc đúng SIM, báo không tìm thấy và không ghi dữ liệu SIM ngoài phạm vi đã mô tả.
- Test nhiều trang chứng minh trang 1 được lưu trước khi gọi trang 2, trang 2 lỗi vẫn giữ trang 1, không dừng phân trang sớm khi trang đầu đủ pageSize.
- Test null/0/invalid, byte->17.81 MB, nguồn SIM chủ 9619/307200 và quota của member khác quota chủ; không gộp sai hai loại usage.
- Test chuyển tháng khi request đang chờ: không ghi response tháng mới vào tháng cũ, các phần phụ thuộc được finalize blocked và không để running; test SIM mới/đã có thiếu usage không tạo số 0 giả hay ghi đè bản ghi cũ; test SOG không xác minh được không gọi sai API monthly.
- Test token/account không bị dùng chéo, request chồng bị từ chối, bảo toàn note/status/user relations, retry không ghi trùng history.
- Test progress/counters chỉ tăng sau commit, partial/failed phản ánh đúng, reload/server restart và SSE theo tài khoản khôi phục đúng steps/scope.
- Test lỗi request được log/phát SSE trước khi retry chờ xong hoặc các request khác trong lô kết thúc; lỗi DB chậm/không persist được vẫn tới UI ngay và khiến các phần không chạy an toàn được finalize blocked đúng chính sách.
- Test issue chỉ đến đúng account/run, reconnect không mất lỗi hoặc bị snapshot cũ xóa lỗi; retry phục hồi không tăng số item failed và không làm partial giả.
- Test lọc token/headers/credential trong message và stack log, dev/prod nhận payload lỗi đúng chính sách; test lỗi fetch khác lỗi persist có đúng step/operation.
- Test frontend modal, scope rỗng/định danh lỗi, phụ thuộc tự thêm, disable khi chạy, Steps/Progress, dữ liệu tháng null, refetch sau commit/kết thúc.
- Test UI nhận issue trong khi step vẫn running: Alert hiện ngay đúng step, hiện đang retry/đã phục hồi, giữ các issue chưa xử lý khi tiến trình chuyển bước; không đợi query refetch để hiển thị lỗi.
- Test lô 1 lỗi hết retry, lô 2 vẫn được fetch/ghi và các step độc lập vẫn kết thúc; bản ghi/quan hệ của lô lỗi giữ nguyên, dữ liệu lô thành công được lưu, toàn lượt partial thay vì completed giả.
- Test backoff/3 attempt, Retry-After/cooldown, lỗi không retry, transaction rollback/tách record và retry idempotent không tăng counters/usage/history trùng.
- Test lịch sử nhiều lượt không ghi đè nhau, issue trên 100 target không mất; danh sách/chi tiết/phân trang và retry-plan/retry đều từ chối truy cập chéo tài khoản.
- Test retry tạo lượt mới liên kết lượt gốc, chỉ chọn phần lỗi khi biết target, công khai retry cả step khi không biết target, fetch lại nguồn thay vì ghi payload cũ, không replay tháng đã qua và chống double-start.
- Test retry server-generated có trên 100 target không bị cắt hoặc bị giới hạn của input manual; test lượt interrupted chưa có issue vẫn tạo đúng replay-plan cho các step dở dang/chưa chạy, chỉ rõ phạm vi replay và giữ idempotence cho dữ liệu đã commit.
- Test màn lịch sử/filter/Drawer/Steps/bảng issue/retry-confirmation, SSE cập nhật lượt đang chạy và lịch sử vẫn đọc được sau reload/lượt mới.
- Chạy test/build phù hợp cả hai repo, kiểm tra migration thật trên PostgreSQL tạm và kiểm tra UI desktop/mobile. Live smoke nếu cần chỉ dùng cặp SIM đã được cho phép; không chạy full sync để nghiệm thu.

## Phần giao người triển khai quyết định

Tên helper/file nội bộ, kích thước lô DB vừa phải và cách tách helper trong SyncService để dễ kiểm thử; dùng pattern/dependency đã có, không tạo framework tổng quát. Chuẩn hóa payload details có kiểm tra kiểu khi restore; không tin JSON cũ/hỏng.
