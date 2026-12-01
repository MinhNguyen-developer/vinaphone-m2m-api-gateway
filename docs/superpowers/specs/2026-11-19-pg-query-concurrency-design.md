# Thiết kế dự kiến: xử lý cảnh báo truy vấn đồng thời của pg

**Trạng thái:** Bản đề xuất để duyệt; người dùng yêu cầu lập kế hoạch trước. Chưa sửa code ứng dụng, dependency, cấu hình production hoặc database.

## Mục tiêu và giới hạn

Ngăn các lời gọi SQL chồng lấn trên cùng kết nối transaction của PostgreSQL, xử lý cảnh báo `Calling client.query() when the client is already executing a query`. Giữ nguyên kết quả API, tenant isolation, transaction/rollback và bản sửa P2029 trong commit `66a4c5a`.

Không sửa frontend, không thay schema, không tắt cảnh báo, không sửa `node_modules`, không mặc định nâng/hạ dependency. Các transaction và truy vấn dùng kết nối khác nhau tiếp tục chạy đồng thời.

## Bằng chứng

- Local đang có `pg 8.20.0`, `@prisma/adapter-pg 7.7.0`, `@prisma/client 7.7.0`; production dùng image Node 20 theo `Dockerfile`. Phiên bản package thực tế của production cần đối chiếu khi triển khai.
- `node_modules/pg/lib/client.js:34-37,690-694` chứa đúng thông báo và phát cảnh báo khi hàng đợi truy vấn trên một client đã có phần tử.
- `src/sims/sims.service.ts:132` dùng `$transaction([findMany(...), count(...)])`; `findMany` tải `monthlyDataUsages`, `simGroups` và `simCode`.
- Khảo sát bằng Prisma Client thật và adapter trả dữ liệu giả lập: cùng mẫu transaction này đạt `peakConcurrentAdapterCalls = 3`, lần lượt trên `monthly_data_usage`, `sim_groups`, `sim_codes`. Hai thao tác cấp cao trong transaction không cần `Promise.all` của ứng dụng để hiện tượng này xảy ra.
- Khảo sát trên xác nhận sự chồng lấn ở interpreter/adapter, chưa phải chạy với database thật hoặc stack trace production. Cần xác nhận ở staging trước khi kết luận tất cả cảnh báo production có cùng nguồn.
- Chưa tìm thấy lời gọi trực tiếp `new pg.Client`/`new Pool` trong code nghiệp vụ; kết nối hiện do `PrismaPg` trong `src/prisma/prisma.service.ts` sở hữu.

Nguồn chính thức:

- [node-postgres: hướng dẫn chờ query trước kết thúc](https://github.com/brianc/node-postgres/issues/3612).
- [Prisma: báo cáo tải nhiều quan hệ đồng thời trên một transaction](https://github.com/prisma/orm/issues/30925). Đây là báo cáo upstream đang mở khi khảo sát, không phải bằng chứng một phiên bản phát hành cụ thể đã sửa lỗi.

## Các hướng đã cân nhắc

1. **Bản sửa chính thức của Prisma/adapter:** ít mã duy trì nhất khi có bản phát hành đã xác nhận sửa đúng ca tái hiện. Hiện chưa xác định được phiên bản đáp ứng; không nâng version theo phỏng đoán.
2. **Chạy tuần tự tại adapter cho từng transaction — đề xuất:** xử lý nơi cùng một kết nối được chia sẻ, bao phủ cả truy vấn quan hệ do Prisma tự sinh. Thêm một wrapper nhỏ, cần kiểm thử kỹ thứ tự, lỗi và vòng đời transaction; có chi phí duy trì đến khi upstream sửa.
3. **Đổi các service sang await tuần tự hoặc bỏ transaction:** không chọn. Await cấp service không chặn các relation load nội bộ; bỏ transaction thay đổi ranh giới dữ liệu và vẫn bỏ sót các luồng ghi có nhiều relation.

## Thiết kế đề xuất

`src/prisma/serialized-pg-adapter.ts` cung cấp `createSerializedPgAdapter(connectionString: string): PrismaPg`. Factory sử dụng `PrismaPg` hiện có và bọc mỗi transaction do `startTransaction()` trả về.

Mỗi transaction có một chuỗi promise riêng, chạy tuần tự `queryRaw`, `executeRaw`, `commit`, `rollback` và các thao tác savepoint mà adapter hiện có hỗ trợ. Các phương thức gốc được gọi với đúng đối tượng `this`; thao tác nội bộ không tự xếp lại vào chính hàng đợi đang chạy. Một query thất bại vẫn trả lỗi gốc; phần điều phối tiếp tục cho phép rollback, không nuốt lỗi hoặc làm hỏng transaction kế tiếp.

`PrismaService` chỉ thay cách tạo adapter. Giữ nguyên tenant extension, proxy, `$connect` và `$disconnect`. Không đặt mutex toàn cục, không đổi `pool.query()` và không chặn song song giữa các transaction.

## Điều kiện chấp nhận và rollback

- Tối đa một thao tác driver đang chạy trên mỗi transaction; hai transaction độc lập vẫn có thể cùng chạy.
- Không có cảnh báo mục tiêu trong ca tái hiện chạy ở process Node mới với `--trace-deprecation`; truy vấn vẫn trả đúng dữ liệu.
- Query lỗi, rollback, commit, savepoint và giải phóng kết nối hoạt động đúng, không treo queue hoặc release hai lần.
- Test tenant và ca 40.000 SIM chống P2029 vẫn qua; hợp đồng API không đổi.
- Theo dõi staging với nhiều request và sync đồng thời; không tăng timeout hoặc giảm khả năng phục vụ do khóa toàn cục.
- Nếu có lỗi, revert riêng commit adapter; giữ nguyên commit `66a4c5a`. Không có migration phải đảo ngược.
