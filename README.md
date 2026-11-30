# Vinaphone M2M API Gateway

Backend API gateway cho hệ thống quản lý SIM M2M Vinaphone.  
Gateway này đứng giữa **React Dashboard** và **API nội bộ của Vinaphone**, có nhiệm vụ xác thực, chuẩn hoá dữ liệu, lưu trạng thái quản lý nội bộ và cung cấp các endpoint cho frontend.

---

## Mục lục

1. [Kiến trúc tổng quan](#kiến-trúc-tổng-quan)
2. [Yêu cầu hệ thống](#yêu-cầu-hệ-thống)
3. [Cài đặt](#cài-đặt)
4. [Biến môi trường](#biến-môi-trường)
5. [Cấu trúc project](#cấu-trúc-project)
6. [Database & Prisma](#database--prisma)
7. [Modules & Endpoints](#modules--endpoints)
8. [Luồng trạng thái SIM](#luồng-trạng-thái-sim)
9. [Authentication](#authentication)
10. [Chạy ứng dụng](#chạy-ứng-dụng)
11. [Docker](#docker)
12. [Lưu ý kỹ thuật](#lưu-ý-kỹ-thuật)

---

## Kiến trúc tổng quan

```
React Dashboard  ►  NestJS API Gateway  ►  Vinaphone Internal API
                        |
                        v
                   PostgreSQL DB  (via Prisma ORM)
              (trạng thái nội bộ, alert config,
               nhóm, lịch sử xác nhận)
```

- **React Dashboard** gọi toàn bộ qua NestJS – không gọi thẳng Vinaphone API.
- NestJS **proxy + cache** dữ liệu SIM từ Vinaphone, đồng thời lưu riêng trạng thái quản lý nội bộ (`Mới / Đã hoạt động / Đã xác nhận`), cấu hình cảnh báo, nhóm sản phẩm.
- Vinaphone API được gọi theo lịch (cron) hoặc on-demand để đồng bộ `usedMB`, `systemStatus`, `firstUsedAt`.

---

## Yêu cầu hệ thống

| Công cụ    | Phiên bản tối thiểu | Ghi chú                          |
| ---------- | ------------------- | -------------------------------- |
| Node.js    | 20.x LTS            | https://nodejs.org               |
| npm        | 10.x                | đi kèm Node.js                   |
| PostgreSQL | 15.x                | Hoặc dùng Docker                 |
| Redis      | 7.x                 | Cache & throttle (khuyến nghị)   |

---

## Cài đặt

```bash
# 1. Cài đặt dependencies (Prisma client sẽ được generate tự động qua postinstall)
npm install

# 2. Tạo file .env từ mẫu
cp .env.example .env
# Chỉnh sửa DATABASE_URL và các biến còn lại trong .env

# 3. Tạo migration và apply vào database
npm run db:migrate
```

---

## Biến môi trường

Tạo file `.env` ở root project (copy từ `.env.example`):

```dotenv
# App
NODE_ENV=development
PORT=3000
API_PREFIX=api/v1
FRONTEND_URL=http://localhost:5173

# Database (PostgreSQL) - Prisma connection URL
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/vinaphone_m2m

# JWT
JWT_SECRET=change_me_to_a_long_random_string

# Encryption key for Vinaphone access tokens stored by the API (32 bytes as hex or base64)
# Generate with: openssl rand -hex 32 (keep it stable across restarts)
VINAPHONE_TOKEN_ENCRYPTION_KEY=

# Vinaphone Upstream API
VINAPHONE_API_BASE_URL=https://api.vinaphone.vn/m2m/v1
VINAPHONE_API_EMAIL=account-a@vinaphone.vn
VINAPHONE_API_TIMEOUT_MS=10000

# Sync Schedule (cron expression - mặc định 10 phút/lần)
SYNC_CRON=*/10 * * * *

# Redis
REDIS_HOST=localhost
REDIS_PORT=6379
```

> ⚠️ **Không commit file `.env`**. Dùng `.env.example` để chia sẻ cấu hình mẫu.

---

## Cấu trúc project

```
src/
├── app.module.ts
├── main.ts
│
├── config/                     # ConfigModule, configuration factory
│   └── configuration.ts
│
├── prisma/                     # Prisma integration
│   ├── prisma.module.ts        # Global PrismaModule
│   └── prisma.service.ts       # PrismaService (extends PrismaClient)
│
├── generated/
│   └── prisma/                 # Auto-generated Prisma client (git-ignored)
│
├── auth/                       # JWT authentication
│   ├── auth.module.ts
│   ├── auth.controller.ts      # POST /auth/login
│   ├── auth.service.ts
│   ├── jwt.strategy.ts
│   ├── jwt-auth.guard.ts
│   ├── public.decorator.ts     # @Public() decorator
│   └── dto/login.dto.ts
│
├── sims/                       # SIM M2M management
│   ├── sims.module.ts
│   ├── sims.controller.ts
│   ├── sims.service.ts
│   └── dto/
│       ├── query-sim.dto.ts
│       ├── update-sim-status.dto.ts
│       └── update-first-used-at.dto.ts
│
├── master-sims/                # SIM chủ
│   ├── master-sims.module.ts
│   ├── master-sims.controller.ts
│   └── master-sims.service.ts
│
├── usage-history/              # Lịch sử sử dụng dung lượng
│   ├── usage-history.module.ts
│   ├── usage-history.controller.ts
│   └── usage-history.service.ts
│
├── groups/                     # Nhóm SIM / sản phẩm
│   ├── groups.module.ts
│   ├── groups.controller.ts
│   └── groups.service.ts
│
├── alerts/                     # Cấu hình & theo dõi cảnh báo
│   ├── alerts.module.ts
│   ├── alerts.controller.ts
│   ├── alerts.service.ts
│   └── dto/update-alert-check.dto.ts
│
└── sync/                       # Cron job đồng bộ từ Vinaphone API
    ├── sync.module.ts
    └── sync.service.ts

prisma/
├── schema.prisma               # Database schema (source of truth)
└── migrations/                 # Prisma migration history

prisma.config.ts                # Prisma 7 datasource config
```

---

## Database & Prisma

Project sử dụng **Prisma 7** với **PostgreSQL** thông qua driver adapter `@prisma/adapter-pg`.

### Schema models

| Model         | Bảng DB         | Mô tả                                      |
| ------------- | --------------- | ------------------------------------------ |
| `Sim`         | `sims`          | Thông tin SIM M2M, trạng thái nội bộ       |
| `UsageHistory`| `usage_history` | Lịch sử dung lượng theo tháng (YYYY-MM)    |
| `MasterSim`   | `master_sims`   | SIM chủ, dung lượng gói / đã dùng          |
| `Group`       | `groups`        | Nhóm SIM                                   |
| `SimGroup`    | `sim_groups`    | Bảng nối nhiều-nhiều Sim ↔ Group           |
| `AlertConfig` | `alert_configs` | Cấu hình cảnh báo ngưỡng dung lượng        |
| `AlertCheck`  | `alert_checks`  | Lịch sử xác nhận cảnh báo                  |

### Lệnh Prisma

```bash
# Tạo migration mới (dev) + apply
npm run db:migrate

# Apply migration vào production (không tạo mới)
npm run db:deploy

# Mở Prisma Studio (GUI quản lý data)
npm run db:studio

# Regenerate Prisma client (chạy tự động sau npm install)
npx prisma generate
```

---

## Modules & Endpoints

Tất cả endpoint đều yêu cầu **Bearer JWT token** trong header (trừ `POST /auth/login`).

```
Authorization: Bearer <token>
```

---

### `POST /auth/login`

Đăng nhập bằng tài khoản Vinaphone. API xác thực với Vinaphone, lưu thông tin xác thực theo account và trả về JWT nội bộ.

**Request body:**
```json
{ "email": "user@vinaphone.vn", "password": "your_password" }
```

**Response:**
```json
{ "access_token": "eyJhbGci...", "expires_in": 3600, "expires_at": "2026-10-21T02:00:00.000Z" }
```

---

### `GET /sims`

Lấy danh sách SIM M2M (merge Vinaphone API + trạng thái nội bộ).

**Query parameters:**

| Tham số         | Kiểu   | Mô tả                                                            |
| --------------- | ------ | ---------------------------------------------------------------- |
| `page`          | number | Trang (mặc định: 1)                                              |
| `pageSize`      | number | Số bản ghi/trang (mặc định: 50, tối đa: 200)                     |
| `productCode`   | string | Lọc theo mã sản phẩm                                             |
| `masterSimCode` | string | Lọc theo SIM chủ                                                 |
| `systemStatus`  | string | `ACTIVE` / `INACTIVE` / `PENDING` / `SUSPENDED`                  |
| `status`        | string | Trạng thái nội bộ: `Mới` / `Đã hoạt động` / `Đã xác nhận`       |
| `search`        | string | Tìm theo SĐT, IMSI, hoặc mã hợp đồng                            |

---

### `PATCH /sims/:id/status`

Cập nhật trạng thái quản lý nội bộ của SIM.

**Request body:** `{ "action": "confirm" }` hoặc `{ "action": "reset" }`

| `action`  | Trạng thái kết quả | Điều kiện                                          |
| --------- | ------------------ | -------------------------------------------------- |
| `confirm` | `Đã xác nhận`      | SIM phải đang ở trạng thái `Đã hoạt động`          |
| `reset`   | `Mới`              | Xoá `firstUsedAt`, `confirmedAt`, `usedMB = 0`    |

---

### `PATCH /sims/:id/first-used-at`

Sửa thủ công thời gian kích hoạt.

**Request body:** `{ "firstUsedAt": "2025-03-01 08:00" }`

---

### `GET /sims/:phoneNumber/usage-history`

Lịch sử dung lượng theo tháng của một SIM.

**Query:** `fromMonth=YYYY-MM` & `toMonth=YYYY-MM`

---

### `GET /master-sims`

Danh sách SIM chủ kèm dung lượng tổng / đã dùng / còn lại.

> `remainingMB` = `packageCapacityMB - usedMB` (tính server-side)

---

### `GET /master-sims/:code/members`

Danh sách SIM thành viên thuộc SIM chủ. Hỗ trợ phân trang (`page`, `pageSize`).

---

### `GET /groups`

Danh sách nhóm SIM kèm số lượng SIM trong nhóm (`simCount`).

---

### `GET /alerts`

Danh sách cấu hình cảnh báo.

---

### `GET /alerts/triggered`

Danh sách SIM đang **vượt ngưỡng** cảnh báo.  
Query: `?productCode=vina1200`

---

### `PATCH /alerts/triggered/:simId/:alertId/check`

Đánh dấu cảnh báo đã được kiểm tra.

**Request body:** `{ "checked": true }`

---

## Luồng trạng thái SIM

```
 ┌──────────────────┐
 │       Mới        │  ◄── SIM mới thêm vào hệ thống (usedMB = 0)
 └────────┬─────────┘
          │  usedMB > 0 lần đầu (phát hiện qua sync cron)
          ▼
 ┌──────────────────┐
 │  Đã hoạt động   │  ◄── firstUsedAt được ghi nhận tự động
 └────────┬─────────┘
          │  Admin xác nhận  PATCH /sims/:id/status { action: "confirm" }
          ▼
 ┌──────────────────┐
 │  Đã xác nhận    │
 └────────┬─────────┘
          │  Admin reset     PATCH /sims/:id/status { action: "reset" }
          ▼
 ┌──────────────────┐
 │       Mới        │  ◄── usedMB = 0, firstUsedAt/confirmedAt bị xoá
 └──────────────────┘
```

Logic auto-transition trong `SyncService`:

```typescript
if (sim.status === 'Mới' && newUsedMB > 0) {
  // Prisma update
  await this.prisma.sim.update({
    where: { id: sim.id },
    data: { status: 'Đã hoạt động', firstUsedAt: now, usedMB: newUsedMB },
  });
}
```

---

## Authentication

- **JWT (HS256)** với `@nestjs/jwt` + `passport-jwt`
- JWT nội bộ có `sub` là UUID account và hết hạn đúng cùng thời điểm với token Vinaphone.
- Token Vinaphone được mã hóa AES-GCM trong database; dashboard chỉ nhận JWT nội bộ.
- `JwtAuthGuard` áp dụng global, trừ các route được đánh dấu `@Public()`

---

## Chạy ứng dụng

```bash
# Development (hot reload)
npm run start:dev

# Production build + start
npm run build && npm run start:prod
```

Swagger UI (chỉ khi `NODE_ENV != production`):  
`http://localhost:3000/api/docs`

---

## Docker

```bash
# Build và chạy toàn bộ stack
docker compose up --build

# Chỉ chạy DB + Redis (dev API chạy local)
docker compose up postgres redis
```

`docker-compose.yml` bao gồm PostgreSQL 15, Redis 7, và service API với healthcheck.  
Khi workflow deploy thay API container, `CMD` trong Dockerfile chạy `prisma migrate deploy`
trước khi khởi động API. API có thể tạm gián đoạn trong lúc container mới chạy migration.
Nếu migration lỗi, xem log container API; không reset database.
Đăng nhập account B sau khi workflow deploy hoàn tất.

Trước khi account B ghi dữ liệu, có thể rollback về API cũ vì các migration không xóa
dữ liệu. Sau khi B đã ghi dữ liệu, không dùng lại API cũ vì phiên bản đó không lọc theo
tài khoản.

Đặt `VINAPHONE_TOKEN_ENCRYPTION_KEY` ổn định trong secret của EC2 trước lần đăng nhập
đầu tiên. Migration gán dữ liệu hiện có cho account A; đăng nhập thành công bằng email
trong `VINAPHONE_API_EMAIL` sẽ gắn email đó vào UUID đã dành sẵn.

---

## Lưu ý kỹ thuật

| # | Lưu ý |
|---|-------|
| 1 | **ORM:** Sử dụng **Prisma 7** với `@prisma/adapter-pg`. Schema tại `prisma/schema.prisma` là nguồn sự thật cho database. |
| 2 | **Timezone:** Lưu DB theo UTC, trả về API format `YYYY-MM-DD HH:mm` theo `UTC+7`. Set `TZ=Asia/Ho_Chi_Minh` trong production. |
| 3 | **Encoding:** PostgreSQL dùng `ENCODING = 'UTF8'`. Response `Content-Type: application/json; charset=utf-8`. |
| 4 | **Pagination:** Luôn phân trang. Tối đa `pageSize = 200`. |
| 5 | **Dung lượng đã dùng:** MB hệ 1024, làm tròn tối đa 2 chữ số thập phân. Các cột `usedMB`/`dataUsedMB` dùng `Float` / PostgreSQL `double precision`; API vẫn trả JSON number. |
| 6 | **Sync cron:** Migration này không bật scheduler tự động. Endpoint cron có `CRON_SECRET` chạy tuần tự các job cho account còn token hợp lệ. |
| 7 | **master_sims.usedMB:** Tính lại mỗi lần sync = `SUM(sims.usedMB WHERE masterSimCode = code)` qua `prisma.sim.aggregate`. |
| 8 | **Rate limiting:** `@nestjs/throttler` (100 req / 60s mặc định). |
| 9 | **Prisma client:** Auto-generated vào `src/generated/prisma/` (git-ignored). Chạy lại bằng `npx prisma generate` hoặc tự động qua `postinstall`. |
| 10 | **Auth:** Vinaphone xác thực email/password; mật khẩu được hash bằng scrypt và token upstream được mã hóa AES-GCM trong DB. JWT nội bộ mang UUID account và hết hạn theo token upstream. |

`syncSims` ưu tiên `quickSearch.usagedData` (byte). Ví dụ `18673973 / 1024²`
được làm tròn thành `17.81 MB`. Chỉ các SIM thiếu giá trị hợp lệ mới gọi
`get-data-used`; cả hai nguồn dùng cùng công thức. Nếu vẫn không lấy được dung
lượng, giữ giá trị cũ và không ghi đè lịch sử bằng 0. `detail-plan.dataUseInMonth`
cũng dùng công thức này; quota và dữ liệu đã là MB không chia lại.

Triển khai migration `20261130090000_preserve_fractional_usage_mb` bằng
`npm run db:deploy`, sau đó chạy `npx prisma generate` và build/restart API.
Dockerfile hiện tại tự chạy migration trước khi khởi động, không cần đổi workflow.
Migration giữ nguyên số liệu cũ; phần thập phân đã mất chỉ có thể lấy lại bằng
sync mới. Dừng sync khi triển khai. Không hạ kiểu cột/client về `Int` sau khi đã
ghi số thập phân vì có thể làm mất độ chính xác; giữ backup trước migration.

Test PostgreSQL cho độ chính xác chạy với `USAGE_TEST_DATABASE_URL` trỏ tới DB tạm.
Không trỏ biến test này vào DB ứng dụng.

### Đồng bộ chung và lịch sử

- Nút **Đồng bộ** trên topnav mặc định chạy tất cả; menu tùy chọn chọn job và tối đa 100 định danh SĐT/IMSI. Danh mục gói cước/nhóm là toàn tài khoản; phạm vi SIM chỉ áp dụng dữ liệu thuê bao. SIM chủ liên quan được thêm để lấy đúng sản lượng gói.
- Thứ tự: gói cước → nhóm thuê bao → SIM → thành viên nhóm → dung lượng SIM chủ → dung lượng tháng SIM thường → cảnh báo/tổng hợp. Ghi từng trang/lô thành công trước khi lấy trang tiếp, không chờ tải hết tài khoản mới ghi.
- `POST /api/v1/sync/runs` tạo lượt, trả HTTP 202 `{runId, run}`. `GET /api/v1/sync/runs/events` truyền SSE `sync-run`/`sync-issue`; log backend dùng cùng runId/step/issueId. Lỗi được phát trước khi đợi retry hoặc persist DB.
- `GET /api/v1/sync/runs`, `GET /:id`, `GET /:id/issues` là API lịch sử/chi tiết/lỗi phân trang theo account JWT. `POST /:id/retry` tạo lượt mới liên kết lượt gốc; UI hiển thị retryPlan trước khi chạy. Không replay payload cũ hoặc ghi tháng hiện tại vào lịch sử tháng đã qua.
- Màn `/sync-runs` giữ lịch sử từng lượt trong `sync_runs`, lỗi/target đầy đủ trong `sync_run_issues`; snapshot SSE chỉ kèm preview tối đa 100 lỗi. Retry từ lịch sử xử lý cả các target vượt quá 100 bằng phân trang server. Lịch sử bắt đầu từ feature này, các snapshot cũ vẫn giữ nguyên.
- Mỗi tài khoản chỉ có một lượt chạy trong API instance, kể cả các endpoint legacy/cron. Request chồng trả 409. Restart đánh dấu lượt dở dang `interrupted`; retry cần người dùng khởi tạo qua lịch sử.
- Tối đa 3 attempt cho lỗi mạng/timeout/429/5xx hoặc lỗi DB tạm thời; backoff khoảng 2s/4s và jitter. Tôn trọng Retry-After/cooldown; tối đa 60s chờ backoff mỗi đơn vị ngoài timeout HTTP. Lỗi input/constraint/data missing không retry mù quáng.
- Lỗi một phần giữ bản ghi cũ của đơn vị đó và tiếp tục phần độc lập. Không ghi đè bằng 0/null. `partial` khác `completed`; thời điểm thành công chỉ đổi khi job tương ứng hoàn tất đầy đủ. Thiếu usage/quota tháng thì UI hiển thị `—`.
- Dung lượng SIM chủ lấy cặp `searchSanLuongThueBao.dataUsed/totalData` (MB), riêng usage SIM lấy quickSearch byte → MB. Không thay dung lượng tháng bằng usage riêng khi chưa có dữ liệu tháng hợp lệ.
- Đồng bộ tháng SIM thường có thể cần một request/thuê bao; nên thu hẹp scope hoặc bỏ chọn phần này khi không cần. Comment quota/ngày trong code cũ chưa phải hợp đồng rate limit đã xác minh.
- Migration additive `20261130100000_add_sync_runs` thêm hai bảng lịch sử; chạy `npm run db:deploy`, generate/build/restart như quy trình hiện có. Không thay workflow deploy hoặc bật lịch cron. Cron giữ các job danh mục/SIM hiện có, chưa tự chạy dung lượng tháng.

Integration test: dùng `SYNC_TEST_DATABASE_URL` trỏ **DB PostgreSQL tạm**, chạy `npm test -- --runInBand`; có thể đặt cùng `USAGE_TEST_DATABASE_URL` để kiểm tra cả độ chính xác MB. Không trỏ các biến test vào DB ứng dụng.

Một số DB cũ vẫn có `sync_job_states.last_synced_at NOT NULL` dù Prisma
đã khai báo nullable. Migration `20261130150000_repair_sync_job_state_nullable_timestamp`
gỡ ràng buộc cũ để job chưa thành công lần nào có thể lưu trạng thái running/failed
với lastSyncedAt=null. Chạy `npm run db:deploy` như quy trình hiện có; không gán
thời điểm thành công giả và không đổi timestamp đã lưu. Khi rollback code, giữ
constraint nullable vì tương thích với các writer cũ; không khôi phục NOT NULL
khi còn job chưa có lần thành công.

Màn SIM chủ hỗ trợ sort toàn cục bằng `sort=currentUsedMB:asc|desc`
(dung lượng đã dùng trong tháng) và `sort=remainingMB:asc|desc` (hạn mức trừ
dung lượng tháng đã dùng). `month=YYYY-MM` mặc định tháng hiện tại GMT+7.
Sort/lọc/cách ly account được áp dụng trong DB trước LIMIT/OFFSET; dữ liệu
thiếu hoặc cặp dung lượng/hạn mức không hợp lệ luôn nằm cuối ở cả hai chiều.
Các khóa phụ SĐT/UUID giữ thứ tự ổn định giữa các trang. Không có migration mới.
