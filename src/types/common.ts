export enum SimStatus {
  NEW = 1,
  ACTIVE = 2,
  CONFIRMED = 3,
  CANCELLED = 4,
  LOCKED = 5,
  PENDING_CANCEL = 6,
  REVOKED = 7,
  PENDING_LOCK = 8,
}

export const SIM_STATUS_LABELS: Readonly<Partial<Record<number, string>>> = {
  [SimStatus.NEW]: 'Mới',
  [SimStatus.ACTIVE]: 'Chờ xác nhận',
  [SimStatus.CONFIRMED]: 'Đang hoạt động',
  [SimStatus.CANCELLED]: 'Đã hủy',
  [SimStatus.LOCKED]: 'Đã khoá',
  [SimStatus.PENDING_CANCEL]: 'Chờ huỷ',
  [SimStatus.REVOKED]: 'Chờ thu hồi',
  [SimStatus.PENDING_LOCK]: 'Chờ khoá',
};

export const SIM_STATUS_DESCRIPTION = Object.entries(SIM_STATUS_LABELS)
  .map(([status, label]) => `${status}=${label}`)
  .join(', ');

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface FindOneResult<T> {
  data: T | null;
}
