import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma';

export async function lockConversation(
  tx: Prisma.TransactionClient,
  accountId: string,
  id: string,
) {
  await tx.$queryRaw`SELECT id FROM ai_conversations WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid FOR UPDATE`;
  const row = await tx.aiConversation.findFirst({ where: { id, accountId } });
  if (!row) throw new NotFoundException('Không tìm thấy hội thoại');
  return row;
}
export function assertIdle(
  row: { activeTurnId: string | null; leaseExpiresAt: Date | null },
  now = new Date(),
) {
  if (row.activeTurnId && row.leaseExpiresAt && row.leaseExpiresAt > now)
    throw new ConflictException('Hội thoại đang xử lý; vui lòng chờ hoàn tất');
}
