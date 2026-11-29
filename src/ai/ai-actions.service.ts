import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma';
import { getCurrentAccountId } from '../prisma/tenant-context';
import { AiDomainService } from './ai-domain.service';
import { lockConversation } from './ai-session-lock';
import type {
  AiActionView,
  AiPreview,
  PreparedAction,
  ResolvedAiCommand,
} from './ai.types';

export const asJson = (value: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(value));
@Injectable()
export class AiActionsService {
  private readonly logger = new Logger(AiActionsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly domain: AiDomainService,
  ) {}

  toView(row: any, page = 1, pageSize = 50): AiActionView {
    const preview = row.preview as AiPreview;
    return {
      id: row.id,
      conversationId: row.conversationId,
      operation: row.operation,
      status:
        row.status === 'pending' && row.expiresAt.getTime() <= Date.now()
          ? 'expired'
          : row.status,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      preview: {
        ...preview,
        rows: preview.rows.slice((page - 1) * pageSize, page * pageSize),
      },
      ...(row.result ? { result: row.result as AiActionView['result'] } : {}),
      page,
      pageSize,
    };
  }

  async get(id: string, page = 1, pageSize = 50) {
    const row = await this.prisma.aiAction.findFirst({
      where: { id, accountId: getCurrentAccountId() },
    });
    if (!row) throw new NotFoundException('Không tìm thấy đề xuất');
    return this.toView(row, page, pageSize);
  }

  async create(
    tx: Prisma.TransactionClient,
    conversationId: string,
    sourceMessageId: string,
    prepared: PreparedAction,
  ) {
    await tx.aiAction.updateMany({
      where: { conversationId, status: 'pending' },
      data: { status: 'cancelled' },
    });
    return tx.aiAction.create({
      data: {
        accountId: getCurrentAccountId(),
        conversationId,
        sourceMessageId,
        operation: prepared.command.operation,
        command: asJson(prepared.command),
        preview: asJson(prepared.preview),
        snapshot: prepared.snapshot,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
  }

  private async locked<T>(
    id: string,
    work: (tx: Prisma.TransactionClient, row: any) => Promise<T>,
  ): Promise<T> {
    const accountId = getCurrentAccountId();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx) => {
            const parent = await tx.aiAction.findFirst({
              where: { id, accountId },
              select: { conversationId: true },
            });
            if (!parent) throw new NotFoundException('Không tìm thấy đề xuất');
            await lockConversation(tx, accountId, parent.conversationId);
            await tx.$queryRaw`SELECT id FROM ai_actions WHERE id = ${id}::uuid AND account_id = ${accountId}::uuid FOR UPDATE`;
            const row = await tx.aiAction.findFirst({
              where: { id, accountId },
            });
            if (!row) throw new NotFoundException('Không tìm thấy đề xuất');
            return work(tx, row);
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            timeout: 20_000,
          },
        );
      } catch (error) {
        const failure = error as {
          code?: string;
          meta?: {
            code?: string;
            driverAdapterError?: { cause?: { originalCode?: string } };
          };
        };
        const sqlStates = [
          failure.meta?.code,
          failure.meta?.driverAdapterError?.cause?.originalCode,
        ];
        const serialization =
          failure.code === 'P2034' ||
          (failure.code === 'P2010' &&
            sqlStates.some((state) => state === '40001' || state === '40P01'));
        if (serialization && attempt < 2) continue;
        throw error;
      }
    }
  }

  private async unusable(
    tx: Prisma.TransactionClient,
    row: any,
  ): Promise<boolean> {
    if (row.status === 'pending' && row.expiresAt.getTime() <= Date.now()) {
      Object.assign(
        row,
        await tx.aiAction.update({
          where: { id: row.id },
          data: { status: 'expired' },
        }),
      );
    }
    return row.status !== 'pending';
  }

  private checkedResult(row: any) {
    if (row.status !== 'succeeded') {
      throw new ConflictException({
        message:
          'Đề xuất đã hết hạn, bị hủy hoặc dữ liệu đã thay đổi. Hãy chuẩn bị đề xuất mới.',
        actionId: row.id,
        status: row.status,
      });
    }
    return this.toView(row);
  }

  async confirm(id: string): Promise<AiActionView> {
    const row = await this.locked(id, async (tx, action) => {
      if (action.operation === 'export_sims')
        throw new BadRequestException('Hãy dùng nút Xuất Excel');
      if (await this.unusable(tx, action)) return action;
      let current: PreparedAction;
      try {
        current = await this.domain.review(
          action.command as unknown as ResolvedAiCommand,
          tx,
        );
      } catch (error) {
        if (
          !(error instanceof HttpException) ||
          ![400, 404, 409].includes(error.getStatus())
        )
          throw error;
        return tx.aiAction.update({
          where: { id },
          data: {
            status: 'stale',
            result: {
              message: 'Dữ liệu đã thay đổi; hãy chuẩn bị lại đề xuất.',
            },
          },
        });
      }
      if (current.snapshot !== action.snapshot) {
        return tx.aiAction.update({
          where: { id },
          data: {
            status: 'stale',
            result: {
              message: 'Dữ liệu đã thay đổi; hãy chuẩn bị lại đề xuất.',
            },
          },
        });
      }
      const result = await this.domain.execute(
        action.command as unknown as ResolvedAiCommand,
        tx,
      );
      await tx.aiConversation.update({
        where: { id: action.conversationId, accountId: getCurrentAccountId() },
        data: { lastActivityAt: new Date() },
      });
      return tx.aiAction.update({
        where: { id },
        data: { status: 'succeeded', result: asJson(result) },
      });
    });
    this.logger.log(
      JSON.stringify({
        event: 'ai_action_result',
        accountId: getCurrentAccountId(),
        actionId: id,
        operation: row.operation,
        status: row.status,
        affected: (row.result as { affected?: number } | null)?.affected,
      }),
    );
    return this.checkedResult(row);
  }

  async cancel(id: string) {
    const row = await this.locked(id, async (tx, action) => {
      if (await this.unusable(tx, action)) return action;
      await tx.aiConversation.update({
        where: { id: action.conversationId, accountId: getCurrentAccountId() },
        data: { lastActivityAt: new Date() },
      });
      return tx.aiAction.update({
        where: { id },
        data: { status: 'cancelled' },
      });
    });
    return this.toView(row);
  }

  async export(id: string) {
    const outcome = await this.locked(id, async (tx, action) => {
      if (action.operation !== 'export_sims')
        throw new BadRequestException('Đề xuất này không phải export');
      if (await this.unusable(tx, action)) return { row: action };
      try {
        const current = await this.domain.review(
          action.command as unknown as ResolvedAiCommand,
          tx,
        );
        if (current.snapshot !== action.snapshot) throw new ConflictException();
      } catch (error) {
        if (
          !(error instanceof HttpException) ||
          ![400, 404, 409].includes(error.getStatus())
        )
          throw error;
        return {
          row: await tx.aiAction.update({
            where: { id },
            data: { status: 'stale' },
          }),
        };
      }
      const data = await this.domain.exportRows(
        action.command as unknown as ResolvedAiCommand,
        tx,
      );
      await tx.aiConversation.update({
        where: { id: action.conversationId, accountId: getCurrentAccountId() },
        data: { lastActivityAt: new Date() },
      });
      await tx.aiAction.update({
        where: { id },
        data: {
          result: {
            message: 'Đã chuẩn bị dữ liệu export',
            affected: data.total,
            exportedAt: data.exportedAt,
          },
        },
      });
      return { row: action, data };
    });
    if (!outcome.data)
      throw new ConflictException({
        message: 'Đề xuất export không còn hợp lệ; hãy chuẩn bị lại.',
        status: outcome.row.status,
      });
    return outcome.data;
  }
}
