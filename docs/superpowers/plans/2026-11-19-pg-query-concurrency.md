# pg Query Concurrency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task after approval. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Loại bỏ truy vấn chồng lấn trên cùng kết nối transaction gây cảnh báo pg, giữ nguyên hành vi API và bản sửa P2029.

**Architecture:** Đề xuất bọc adapter tại nơi tạo `PrismaPg`, với hàng đợi riêng cho mỗi transaction. Giữ nguyên các service, transaction nghiệp vụ, tenant extension và khả năng chạy đồng thời giữa các kết nối. Xác nhận stack trace trước khi áp dụng phương án; nếu nguồn khác với ca đã khảo sát, cập nhật kế hoạch thay vì áp dụng wrapper theo phỏng đoán.

**Tech Stack:** NestJS, TypeScript, Prisma/adapter-pg 7.7.0, pg 8.20.0, Jest, PostgreSQL; production image Node 20.

**Spec:** `docs/superpowers/specs/2026-11-19-pg-query-concurrency-design.md`

## Global Constraints

- Chỉ lập kế hoạch ở bước hiện tại; thực thi sau khi người dùng duyệt.
- Không thay frontend, schema, hợp đồng API, tenant isolation hoặc ranh giới transaction.
- Giữ bản sửa P2029 trong `66a4c5a` và các ca lọc nhiều mã SIM.
- Không tắt deprecation, sửa `node_modules`, thêm dependency hoặc nâng/hạ version để che cảnh báo.
- Không dùng hàng đợi toàn cục; chỉ tuần tự hóa trên cùng transaction.
- Không đọc/ghi dữ liệu production để tạo fixture; trace không ghi SQL parameters, token hoặc thông tin khách hàng.

## Review Focus

- Một query reject không làm queue bị kẹt; rollback vẫn chạy và lỗi gốc không bị thay thế.
- Commit/rollback chờ các query đã xếp hàng, giải phóng kết nối đúng một lần.
- Hai transaction khác nhau không chặn nhau hoặc chia sẻ dữ liệu/tenant context.
- Phương thức adapter giữ đúng `this`, tùy chọn transaction và thứ tự savepoint; không xảy ra re-entrant deadlock.
- Kiểm tra warning trong process mới, vì deprecation có thể chỉ in một lần cho mỗi process; không suy luận hết lỗi từ một process đã phát cảnh báo trước đó.

---

### Task 1: Khóa ca tái hiện và nguồn cảnh báo

**Files:**
- Đọc `src/sims/sims.service.ts`, `src/prisma/prisma.service.ts`, `src/prisma/tenant-context.ts`.
- Tạo test fixture trong `src/prisma/serialized-pg-adapter.spec.ts` ở Task 2; giữ script chẩn đoán tạm bên ngoài source ứng dụng.

**Interfaces:**
- Consumes: `PrismaPg`, Prisma Client đang sinh từ schema hiện tại và mẫu `$transaction([sim.findMany(...), sim.count(...)])`.
- Produces: stack trace đã phân loại, ca tái hiện trên kết nối transaction và danh sách phương thức transaction cần được tuần tự hóa.

- [ ] **Step 1:** Ghi phiên bản bằng `npm ls prisma @prisma/client @prisma/adapter-pg pg`; đối chiếu package lock và phiên bản trong image staging. Không thay package.
- [ ] **Step 2:** Khởi động bản staging/reproducer với `NODE_OPTIONS=--trace-deprecation`; gọi danh sách SIM, Drawer mã SIM và một luồng ghi có relation. Mỗi ca quyết định chạy trong process mới. Lưu stack trace, route và phiên bản, không ghi dữ liệu nhạy cảm.
- [ ] **Step 3:** Xác nhận stack đi qua `PgTransaction.performIO/queryRaw` và interpreter relation loading. So sánh ca ba relation trong transaction với ca tuần tự một query và ca ngoài transaction dùng pool. Nếu stack thuộc nguồn khác, dừng nhánh thiết kế adapter và cập nhật nguyên nhân/kế hoạch.
- [ ] **Step 4:** Kiểm tra trạng thái [upstream #30925](https://github.com/prisma/orm/issues/30925). Chỉ thay đề xuất bằng nâng version khi có bản phát hành nêu rõ sửa đúng lỗi và cùng ca tái hiện chạy sạch; không suy luận từ số version mới hơn.

**Expected:** Có bằng chứng tương ứng cảnh báo hiện tại trước khi thay đổi ứng dụng. Khảo sát local đã xác nhận peak 3 lời gọi adapter trên mẫu đọc SIM, nhưng chưa thay thế stack trace staging/database thật.

### Task 2: Kiểm thử trước, sau đó tuần tự hóa tại adapter

**Files:**
- Create: `src/prisma/serialized-pg-adapter.ts`.
- Create: `src/prisma/serialized-pg-adapter.spec.ts`.
- Modify: `src/prisma/prisma.service.ts` — duy nhất phần khởi tạo adapter.

**Interfaces:**
- Consumes: phương thức factory/adapter/transaction của `PrismaPg` đang cài, bao gồm savepoint nếu có.
- Produces: `createSerializedPgAdapter(connectionString: string): PrismaPg` cho `PrismaService`. Không thêm interface riêng chỉ có một implementation; suy ra type từ API đang cài.

- [ ] **Step 1: Viết các test hành vi.** Mock ở biên factory/driver, để client giả lập báo lỗi khi cùng transaction nhận query thứ hai trước khi query thứ nhất hoàn tất. Kiểm tra:
  - Hai lời gọi đồng thời trên cùng transaction trả đúng kết quả theo thứ tự gửi; `peakInFlight === 1`.
  - Hai transaction độc lập có thể cùng bắt đầu trước khi query của bên kia kết thúc; `peakAcrossTransactions === 2`.
  - Query đầu reject với cùng error object; queue không bị kẹt. Rollback vẫn chạy; query tiếp theo giữ đúng lỗi của database khi transaction đã ở trạng thái aborted, không tự biến thành thành công.
  - Commit và rollback theo đúng đường đi chờ query đang chạy; release chỉ một lần, giữ nguyên giá trị trả về/lỗi từ driver.
  - Savepoint → query → rollback-to-savepoint → release-savepoint giữ thứ tự và `this` hợp lệ, không tự chờ chính mình.
  - Hoạt động pool ngoài transaction vẫn giữ hành vi và khả năng chạy đồng thời; factory giữ nguyên provider/options.
- [ ] **Step 2: Chạy RED.** `npm test -- --runInBand serialized-pg-adapter.spec.ts`. Xác nhận ca báo lỗi do chưa có điều phối, không phải do fixture sai. Không sửa production trước khi test có thể phát hiện overlap.
- [ ] **Step 3: Tạo factory wrapper.** Tạo `PrismaPg` như hiện tại; bọc các transaction do `startTransaction()` trả về. Chuỗi promise riêng cho từng transaction điều phối các phương thức đã xác nhận ở Task 1; nhánh phục hồi của queue chỉ phục vụ điều phối, không nuốt lỗi trả về caller. Gọi phương thức gốc với receiver gốc để tránh deadlock do gọi lại wrapper.
- [ ] **Step 4: Tích hợp.** Trong constructor `PrismaService`, dùng factory mới thay `new PrismaPg(...)`. Giữ nguyên proxy, tenant scoping, lifecycle và tất cả lời gọi `$transaction` của service.
- [ ] **Step 5: Chạy GREEN.** Chạy lại test adapter; tất cả ca cùng kết nối, lỗi, lifecycle, savepoint và độc lập kết nối phải qua.
- [ ] **Step 6:** Chạy lại ca Prisma Client thật với ba relation trên adapter mới. Sau đó chạy trên PostgreSQL staging/fixture trong process mới với `--trace-deprecation`; kết quả đúng, `peakInFlight` mỗi transaction bằng 1 và không có warning mục tiêu. Không dùng unit mock làm bằng chứng duy nhất rằng production đã được sửa.

### Task 3: Kiểm chứng hồi quy và chuẩn bị triển khai

**Files:** Các file của Task 2; `src/sims/sims.service.spec.ts`, `src/sims/dto/query-sim.dto.spec.ts`, `src/prisma/tenant-scope.spec.ts` chỉ dùng kiểm chứng trừ khi phát hiện thiếu ca trực tiếp liên quan.

**Interfaces:**
- Consumes: factory đã tích hợp và ca tái hiện từ Task 1.
- Produces: patch chỉ ở backend, log kiểm chứng và hướng rollback.

- [ ] **Step 1:** Chạy `npm test -- --runInBand serialized-pg-adapter.spec.ts sims.service.spec.ts query-sim.dto.spec.ts tenant-scope.spec.ts`. Các test phải qua, gồm 40.000 SIM chống P2029, lọc nhiều mã và tenant isolation.
- [ ] **Step 2:** Chạy `npm run build` và `git diff --check`. Không sửa lỗi lint/format có sẵn ngoài phạm vi.
- [ ] **Step 3:** Trên staging chạy đồng thời danh sách SIM, mở Drawer, cập nhật mã/nhóm và sync với fixture. Kiểm tra dữ liệu đúng, rollback đúng, không có deprecation mục tiêu, không có timeout mới và các request khác nhau không bị khóa toàn cục.
- [ ] **Step 4:** Rà soát diff độc lập, tập trung 5 mục Review Focus. Commit patch sau khi kiểm chứng; push/deploy theo chỉ dẫn tiếp theo của người dùng. Nếu staging lỗi, revert riêng commit adapter, giữ `66a4c5a`; không rollback schema.

**Stop condition:** Cùng ca tái hiện chạy sạch trên adapter mới và database staging, test hồi quy/build qua, không giảm song song giữa các kết nối. Không mở rộng sang tối ưu query hoặc nâng cấp toàn bộ dependency.
