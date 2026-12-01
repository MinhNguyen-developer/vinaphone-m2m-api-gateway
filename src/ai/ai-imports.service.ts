import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma, type AiImport } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { getCurrentAccountId } from '../prisma/tenant-context';
import { aiImportSchema } from './ai-import.schema';
import { resolveImportRows } from './ai-import-resolver';
import { lockConversation, assertIdle } from './ai-session-lock';
import { AiLimits } from './ai-limits';

export function importSummary(row: AiImport) {
  return {
    id: row.id,
    filename: row.filename,
    sheet: row.sheet,
    rowCount: row.rowCount,
    simCount: row.simCount,
    createdAt: row.createdAt.toISOString(),
  };
}
@Injectable()
export class AiImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly limits: AiLimits,
  ) {}
  async create(conversationId: string, value: unknown) {
    const parsed = aiImportSchema.safeParse(value);
    if (!parsed.success)
      throw new BadRequestException({
        message: 'Dữ liệu nhập không hợp lệ',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    const input = parsed.data,
      accountId = getCurrentAccountId();
    const payloadHash = createHash('sha256')
      .update(JSON.stringify(input))
      .digest('hex');
    return this.prisma.$transaction(async (tx) => {
      const conversation = await lockConversation(
        tx,
        accountId,
        conversationId,
      );
      const existing = await tx.aiImport.findFirst({
        where: { accountId, conversationId, requestId: input.requestId },
      });
      if (existing) {
        if (existing.payloadHash !== payloadHash)
          throw new ConflictException('Mã nhập đã được dùng cho dữ liệu khác');
        return importSummary(existing);
      }
      assertIdle(conversation);
      const release = this.limits.acquire(accountId);
      try {
        const rows = await resolveImportRows(tx, input.rows);
        const row = await tx.aiImport.create({
          data: {
            accountId,
            conversationId,
            requestId: input.requestId,
            filename: input.filename,
            sheet: input.sheet,
            mapping: input.mapping,
            rows: rows as unknown as Prisma.InputJsonValue,
            payloadHash,
            rowCount: rows.length,
            simCount: new Set(rows.map((entry) => entry.simId)).size,
          },
        });
        await tx.aiConversation.update({
          where: { id: conversationId, accountId },
          data: { lastActivityAt: new Date() },
        });
        return importSummary(row);
      } finally {
        release();
      }
    });
  }
  async list(conversationId: string, page = 1, pageSize = 20) {
    const accountId = getCurrentAccountId();
    return this.prisma.$transaction(async (tx) => {
      // Read, not activity: no row update or retention refresh.
      const conversation = await tx.aiConversation.findFirst({
        where: { id: conversationId, accountId },
      });
      if (!conversation)
        throw new NotFoundException('Không tìm thấy hội thoại');
      const where = { accountId, conversationId };
      const total = await tx.aiImport.count({ where });
      const rows = await tx.aiImport.findMany({
        where,
        select: {
          id: true,
          filename: true,
          sheet: true,
          rowCount: true,
          simCount: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      });
      return {
        data: rows.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        total,
        page,
        pageSize,
      };
    });
  }
}
