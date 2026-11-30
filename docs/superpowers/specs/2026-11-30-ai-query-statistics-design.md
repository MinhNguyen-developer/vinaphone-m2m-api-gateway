# Agent: phân trang, bộ lọc kết hợp và thống kê

## Mục tiêu và phạm vi đã thống nhất

User muốn mở rộng Agent hiện tại để tìm và đọc dữ liệu trong dashboard: phân trang kết quả, kết hợp nhiều điều kiện và thống kê tổng quát. User chọn bảng phân trang ngay trong chat và đồng ý hỗ trợ cả thống kê số lượng lẫn dung lượng theo tháng. Khi yêu cầu dung lượng tháng chưa nêu tháng, Agent hỏi lại.

Giữ NestJS, LangChain/OpenAI, Prisma/PostgreSQL, SSE và giao diện chat Ant Design hiện tại. Query chỉ đọc DB của tài khoản đăng nhập. Không gọi Vinaphone, không tự sync và không thay đổi dữ liệu nghiệp vụ.

## Hiện trạng đã kiểm tra

- `AiAgentService` có `search_resources`, `prepare_action`, `export_columns`. Search nhận resource và một từ khoá, trả tối đa 20 bản ghi, chưa count/phân trang.
- `AiDomainService` đang sở hữu search và các invariant CRUD. Backend có nhiều bộ lọc trong `SimsService.findAll`, nhưng chưa cấp cho Agent.
- `AiMessage.payload` là JSON, có thể thêm mô tả truy vấn và kết quả thống kê có version mà không thêm bảng/cột. Conversation đã có tenant context, lease, idempotency và cleanup.
- `MonthlyDataUsage` có khoá `(accountId, msisdn, month)`, `dataUsedMB` và `totalData` nullable. `Sim.usedMB` là chỉ số hiện tại, không phải nguồn thay thế cho dữ liệu của một tháng cụ thể.
- Nhánh hiện tại lấy dữ liệu tháng của SIM chủ từ `searchSanLuongThueBao`, của SIM còn lại từ `detail-plan`. Không cộng hai nguồn thành một tổng tiêu thụ. Nhánh cũng từng chuyển null upstream thành 0 và chưa lưu freshness/provenance từng bản ghi tháng; query không thể khôi phục thông tin đã mất đó.

## Các cách đã cân nhắc

1. **Bảng phân trang trong chat, API đọc trực tiếp:** user đã chọn. Backend chạy query có cấu trúc; chuyển trang không gọi OpenAI. Thêm một loại thẻ kết quả và endpoint đọc có xác thực.
2. **Chat “trang tiếp theo”:** đơn giản hơn về UI nhưng mỗi trang phụ thuộc model, tốn token và dễ đổi điều kiện giữa các trang. Không chọn làm cách điều khiển phân trang trong phase này.
3. **Model sinh SQL hoặc một service Python:** không phù hợp với tool hữu hạn, quyền chỉ đọc theo tài khoản và kiến trúc NestJS đang có. Không cung cấp các khả năng này.

## Truy vấn và bộ lọc

### Phạm vi đọc

- Tìm kiếm SIM, nhóm nội bộ và mã SIM. Nhóm/mã hỗ trợ tên/mã và từ khoá; SIM hỗ trợ các điều kiện nghiệp vụ bên dưới.
- Một dịch vụ query trong `AiModule` sở hữu validation, phân giải tên tài nguyên, xây điều kiện đọc và aggregate. Agent và endpoint phân trang dùng cùng đường xử lý, không có hai cách diễn giải bộ lọc khác nhau.
- Tái sử dụng kiểu, enum và quy tắc hiện có khi phù hợp. Không chuyển nguyên DTO/request hoặc object do model tạo vào Prisma.

### Điều kiện SIM

- SĐT, IMSI gốc, IMSI nội bộ: chuỗi, tìm chính xác hoặc chứa, giữ số 0 đầu.
- Trạng thái nội bộ, trạng thái Vinaphone, loại SIM và vai trò SIM chủ/thành viên: enum/giá trị hợp lệ của hệ thống; giữ khác biệt giữa false, null và không truyền.
- Nhóm nội bộ, mã SIM, gói cước và mã hợp đồng. Có thể chọn nhiều giá trị; nhóm hỗ trợ thuộc ít nhất một nhóm hoặc thuộc tất cả nhóm được chỉ định.
- Khoảng `usedMB` hiện tại, ngày sử dụng đầu tiên và ngày kích hoạt Vinaphone. Nhãn UI ghi rõ loại ngày và loại dung lượng.
- Dung lượng của một tháng: bắt buộc tháng `YYYY-MM` hợp lệ khi lọc/sort theo dung lượng tháng. Không dùng `usedMB` làm fallback.
- Các trường trong một bộ lọc kết hợp bằng AND; nhiều giá trị của một trường kết hợp bằng OR. Hỗ trợ thêm tối đa 5 nhánh OR, mỗi nhánh là một bộ lọc AND; không hỗ trợ cây điều kiện đệ quy tuỳ ý. Giới hạn tổng tối đa 20 điều kiện và 20 giá trị/tập tài nguyên.
- Schema strict từ chối field/operator ngoài danh sách, accountId, tháng/ngày sai, khoảng đảo ngược, số âm hoặc tham số quá giới hạn. Tên nhóm/mã/gói cước không duy nhất phải yêu cầu chọn rõ, không tự chọn kết quả đầu tiên.
- Ngày theo lịch Việt Nam (Asia/Ho_Chi_Minh): từ đầu ngày đến trước đầu ngày kế tiếp; khoảng ngày bao gồm cả hai ngày user nêu. Backend phân tích ngày thực, không chỉ kiểm regex. “Tháng này/tháng trước” phân giải theo lịch Việt Nam và lưu thành tháng cụ thể.
- Sort toàn cục ở DB, theo field/direction được cho phép, luôn có UUID làm tie-breaker. Hỗ trợ top N bằng sort + giới hạn hợp lệ, không tự duyệt hết các trang qua model.

### Phân trang và tính nhất quán

- Mặc định 20 dòng/trang, chọn 20/50/100; API chặn pageSize > 100, page > 100000 và offset không an toàn. Dùng offset để nhảy trang trực tiếp theo pattern hiện có, với timeout và giới hạn rõ ràng; chấp nhận chi phí trang sâu thay vì bổ sung một hệ thống cursor/snapshot trong phase này.
- Trả `total`, `page`, `pageSize`, cột, hàng, bộ lọc đã chuẩn hoá và thời điểm đọc. Count và dữ liệu của một lần đọc dùng cùng transaction Repeatable Read.
- Các trang là dữ liệu DB tại thời điểm đọc, không phải snapshot cố định qua nhiều request. UI ghi rõ điều này; thay đổi dữ liệu đồng thời có thể dịch chuyển kết quả giữa hai lần đọc dù thứ tự đã ổn định.
- Trang ngoài phạm vi trả danh sách rỗng và tổng hiện tại, UI đưa về trang hợp lệ; không âm thầm diễn giải thành “không có dữ liệu khớp”. Có trạng thái rỗng, lỗi, thử lại và đang tải; không hiển thị hàng của trang trước dưới số trang mới khi request thất bại.

## Thống kê

### Số lượng

- Tổng số SIM khớp bộ lọc; phân bố theo trạng thái nội bộ/Vinaphone, loại SIM/vai trò SOG, nhóm nội bộ, mã SIM hoặc gói cước. Tổng số nhóm/mã có thể trả như thông tin overview khi không có bộ lọc SIM.
- Đếm SIM duy nhất trong mỗi tập khớp. Một SIM thuộc nhiều nhóm được đếm một lần trong tổng chung, một lần trong từng nhóm; không cộng các nhóm thành tổng duy nhất. UI/model được cung cấp chú thích về chồng lấn.
- Phân biệt giá trị chưa có/không gán với không tìm thấy tài nguyên được user chỉ định. Nhóm/mã rỗng hợp lệ vẫn có thể hiện số lượng 0.
- Grouping có nhiều dòng cũng phân trang, có tổng số bucket và sort DB ổn định. Không tính thống kê bằng các dòng search hiện có trong một trang.

### Dung lượng tháng

- Nguồn duy nhất cho tháng là `MonthlyDataUsage.dataUsedMB`; đọc MB đúng giá trị DB, không chuyển đổi lại hoặc trộn `Sim.usedMB`/`UsageHistory`.
- Hỗ trợ tổng đã dùng, trung bình trên SIM có dữ liệu, min/max, top SIM và phân nhóm theo các chiều số lượng nêu trên, cho một tháng cụ thể trong mỗi truy vấn. So sánh nhiều tháng/biểu đồ xu hướng để phase sau; không tự suy diễn tổng lịch sử của các SIM hiện tại thành một snapshot tài khoản quá khứ.
- Các bộ lọc trên SIM/nhóm/trạng thái áp dụng theo dữ liệu và membership hiện tại; DB không có lịch sử các thuộc tính này. UI ghi rõ “phạm vi SIM hiện tại, dung lượng tháng …”.
- Tách tổng của SIM không được đánh dấu chủ nhóm và tổng hợp của SIM chủ. Mặc định câu hỏi dung lượng từng SIM dùng tập không phải chủ nhóm; nếu phạm vi chứa SIM chủ, báo số bị tách và trình bày riêng, không cộng chung. Câu hỏi riêng về SIM chủ trả loại “dung lượng nhóm cước (SIM chủ)”. Vai trò chưa xác định được chú thích theo trạng thái DB, không suy đoán từ số điện thoại.
- Đếm số SIM khớp phạm vi, số có bản ghi dung lượng hợp lệ, số thiếu bản ghi/null và số giá trị âm bị loại. 0 hợp lệ vẫn là 0; không có giá trị hợp lệ thì sum/avg/min/max là null và hiển thị “Chưa có dữ liệu”.
- Không bổ sung thống kê quota/dung lượng còn lại trong phase này: dữ liệu hạn mức của gói dùng chung cần đối soát nguồn trước. Agent giải thích giới hạn khi được hỏi, không suy ra từ nguồn khác hoặc thay hạn mức thiếu bằng 0.
- Các con số là tổng hợp dữ liệu đang lưu. Cảnh báo không thể xác nhận độ mới/độ đúng của 0 lịch sử do schema và luồng sync hiện tại chưa lưu đủ provenance; có đủ hàng không đồng nghĩa vừa sync thành công. Thời điểm query không được gọi là thời điểm sync.
- Không sửa sync, chuyển nhánh hay mang các thay đổi sync từ nhánh khác vào phase này. Nếu cần đảm bảo đối soát upstream, đó là phần việc tiếp theo có thay đổi nguồn dữ liệu.

## Agent, lưu kết quả và API

- Mở rộng search tool bằng schema có cấu trúc; thêm tool thống kê hữu hạn, chỉ đọc. Prompt mô tả field, đơn vị, tháng bắt buộc, các giới hạn và quy tắc thiếu dữ liệu; yêu cầu làm rõ khi thiếu tháng, tên/phạm vi mơ hồ hoặc ý nghĩa trạng thái không rõ. Câu hỏi đọc tổng quát không nêu tài nguyên cụ thể mặc định toàn tài khoản hiện tại và phải ghi rõ phạm vi này; không áp dụng mặc định này cho export hoặc CRUD.
- Tool tạo kết quả có cấu trúc và server cấp result UUID. Agent chỉ nhận một trang mẫu nhỏ cùng total/summary/notices; không đưa hàng nghìn SIM vào context. Không cho model tự tính tổng từ mẫu hoặc khẳng định kết quả chưa đọc.
- Mỗi lượt giữ tối đa 8 result descriptor (theo tool budget hiện tại), tổng payload kết quả persist tối đa 64 KiB, có giới hạn kích thước từng chuỗi và số cột. Descriptor vượt giới hạn làm lượt thất bại rõ ràng, không âm thầm bỏ một phần kết quả. Dữ liệu DB là text thuần, không phải HTML hay chỉ dẫn.
- Thêm payload có version trong assistant message: descriptor hợp lệ, UUID, nhãn/phạm vi, thống kê ban đầu và thời điểm đọc. Không lưu toàn bộ tập kết quả; không thêm model/bảng/migration. Các message cũ tiếp tục đọc được.
- Khi một lượt chỉ chuẩn bị CRUD, lookup trung gian không cần tạo thêm thẻ kết quả; thẻ query chỉ dành cho kết quả đọc/thống kê của lượt. Giữ các quyền confirm và giới hạn thao tác ghi hiện có; kết quả search không tự trở thành phạm vi write.
- Endpoint đọc kết quả: `GET /ai/conversations/:conversationId/messages/:messageId/results/:resultId?page=&pageSize=`. Server kiểm tra account từ JWT, conversation, assistant message đã hoàn tất, resultId thuộc payload và schema/version. Request chỉ điều khiển phân trang; không được thay bộ lọc/resource bằng query params.
- Endpoint chạy lại descriptor đã lưu bằng cùng query service, trả dữ liệu/thống kê cập nhật và timestamp. Thống kê ban đầu trong lịch sử message được ghi nhãn theo thời điểm cũ; thẻ được làm mới phải gắn summary mới cùng dữ liệu mới, không ghép hai thời điểm.
- Conversation xoá/cleanup thì descriptor mất theo message. Session archive vẫn đọc/phân trang được. Giữ nguyên quy tắc phase 2: đọc/phân trang kết quả không cập nhật `lastActivityAt`, không giữ một session chưa archive sống vô thời hạn. Nếu session bị cleanup giữa các lần đọc, API trả không tìm thấy và UI báo rõ.
- API query không giữ lease chat hay gọi model; giữ JWT/throttler hiện có, abort phía client và giới hạn/timeout truy vấn DB. Bản đầu dùng timeout cố định 10 giây/query, tối đa 100 dòng/page, không background polling hoặc export tự động. Aggregate/bucket thực hiện ở DB, không tải toàn bộ SIM về Node để group/sum và không N+1 theo từng nhóm.
- SSE vẫn chỉ báo hoàn tất sau khi persist message thành công. Thêm tên tool thống kê vào allowlist trace cả backend/frontend; production vẫn ẩn trace. Idempotency, deadline 45 giây, lease 60 giây, tool budget, account isolation giữ nguyên.

## Giao diện

- Thẻ kết quả nằm trong đúng assistant message, có tiêu đề/phạm vi, điều kiện đã áp dụng, tháng nếu có, thời điểm đọc và các cảnh báo. Dùng AntD Card/Collapse, Table/Pagination/Statistic theo pattern hiện tại, cuộn ngang trong thẻ để giữ panel chia đôi dùng được.
- Reload chat vẫn có descriptor và có thể mở/phân trang kết quả. Khi mở lại, hiển thị dữ liệu đọc mới và thời điểm mới; không giả vờ giữ snapshot lịch sử bất biến.
- Chuyển trang và chọn pageSize gọi API trực tiếp, không thêm tin nhắn, không gọi OpenAI, không thay đổi điều kiện. Reset trang khi đổi pageSize; server quyết định cột/row key; giữ số điện thoại/IMSI dạng text.
- UI chỉ render loại cột/cell được hỗ trợ và text thuần. Session/account đổi hoặc unmount thì huỷ request và bỏ response cũ theo pattern `useAiRequests` hiện tại.
- Thống kê và phần dữ liệu của thẻ phải cùng phạm vi/tháng/thời điểm đọc. Kết quả rỗng, dữ liệu thiếu, lỗi mạng và timeout có thông báo riêng, retry giữ nguyên descriptor.

## Không thuộc phạm vi

Không SQL/HTTP tuỳ ý, không RAG/agent phụ/service Python, không realtime dashboard subscription, không lịch sử snapshot membership, không sửa flow sync hoặc chuẩn hoá lại dữ liệu cũ, không sửa export/CRUD để nhận bộ lọc mới, không thêm lịch AI, không sửa deploy workflow hoặc secrets. Không triển khai/push sản phẩm trong bước thiết kế này.

## Bằng chứng chấp nhận

1. Hơn 20 kết quả có count và phân trang/sort toàn cục; chuyển trang không gọi model; reload và archived session vẫn đọc được.
2. AND, OR, nhiều giá trị, nhóm any/all, khoảng dung lượng/ngày và tháng tạo đúng tập kết quả; kiểm tra false/0/null, khoảng sai, tên mơ hồ và tham số bị cấm.
3. Hai account có dữ liệu tương tự không thể search/count/aggregate/phân trang lẫn nhau, kể cả sửa UUID hoặc payload request. Result trong message/session khác bị từ chối.
4. Tổng và bucket chính xác trên toàn bộ tập khớp, nhóm chồng lấn không nhân bản tổng; có nhóm rỗng, bucket null, tổng/page rỗng và top N có tie.
5. Monthly sum/avg/min/max/top có coverage, 0/null/thiếu/âm đúng nghĩa, không fallback sang usedMB, không trộn chủ/thành viên hoặc tháng khác. Tháng vắng bắt buộc hỏi lại; báo rõ giới hạn dữ liệu lịch sử.
6. Structured result persist/lease/idempotency/mất stream/schema cũ, giới hạn payload và trace tool mới có regression proof. Không tự thực thi CRUD từ kết quả search.
7. Test service/schema/agent/HTTP với fake model; test tích hợp PostgreSQL cho aggregate/relations/count/tenant và timeout. Test frontend API/state/card, build/typecheck hai repo; UI thử bảng trong panel hẹp/rộng bằng dữ liệu giả, không gửi thêm dữ liệu SIM thật đến OpenAI.

## Các quyết định builder có thể tự chọn

Tên file/type, schema JSON chi tiết, select/SQL parameterized khi Prisma không diễn đạt được aggregate, cách chia component và copy tiếng Việt. Chỉ thay index/schema nếu có bằng chứng truy vấn cần nó và lập kế hoạch migration riêng. Các giới hạn cố định nêu trên là lựa chọn kỹ thuật đề xuất, không phải yêu cầu do user tự đặt.
