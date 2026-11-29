import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma';
import type { AiConversation, AiMessage } from '../generated/prisma';
import { getCurrentAccountId, runWithTenant } from '../prisma/tenant-context';
import { lockConversation, assertIdle } from './ai-session-lock';
import { AiActionsService, asJson } from './ai-actions.service';
import { AiAgentService } from './ai-agent.service';
import type { AiAgentResult } from './ai-agent.service';
import { AiLimits } from './ai-limits';
import type { AiColumn, AiMessageView } from './ai.types';
import { safeObserver } from './ai-stream.types';
import type { AiObserver } from './ai-stream.types';

type TurnStatus = 'processing' | 'completed' | 'failed';
type TurnResult = {
  conversationId: string;
  requestId: string;
  status: TurnStatus;
};
const expiredLease = (now: Date): Prisma.AiConversationWhereInput => ({
  activeTurnId: { not: null },
  OR: [{ leaseExpiresAt: { lte: now } }, { leaseExpiresAt: null }],
});
const SAFE_FAILURE =
  'Trợ lý hiện chưa thể xử lý yêu cầu. Vui lòng thử lại sau.';

@Injectable()
export class AiConversationsService {
  private readonly logger = new Logger(AiConversationsService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly actions: AiActionsService,
    private readonly agent: AiAgentService,
    private readonly limits: AiLimits,
  ) {}

  async create() {
    const accountId = getCurrentAccountId();
    const row = await this.prisma.aiConversation.create({
      data: { accountId },
    });
    return this.summary(row);
  }

  async list(page = 1, pageSize = 20, archived = false) {
    const accountId = getCurrentAccountId();
    return this.prisma.$transaction(async (tx) => {
      await this.expireAbandoned(tx, accountId, new Date());
      const where = { accountId, archivedAt: archived ? { not: null } : null };
      const total = await tx.aiConversation.count({ where });
      const rows = await tx.aiConversation.findMany({
        where,
        orderBy: [{ lastActivityAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      });
      return {
        data: rows.map((row) => this.summary(row)),
        total,
        page,
        pageSize,
      };
    });
  }

  async get(id: string, page = 1, pageSize = 50) {
    const accountId = getCurrentAccountId();
    return this.prisma.$transaction(async (tx) => {
      const conversation = await tx.aiConversation.findFirst({
        where: { id, accountId },
      });
      if (!conversation)
        throw new NotFoundException('Không tìm thấy hội thoại');
      await this.expireAbandoned(tx, accountId, new Date(), id);
      const where = {
        accountId,
        conversationId: id,
        role: { in: ['user', 'assistant'] },
      };
      const total = await tx.aiMessage.count({ where });
      const rows = await tx.aiMessage.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      });
      const actions = await tx.aiAction.findMany({
        where: {
          accountId,
          conversationId: id,
          id: {
            in: rows.flatMap((row) => {
              const payload = row.payload as { actionId?: unknown } | null;
              return typeof payload?.actionId === 'string'
                ? [payload.actionId]
                : [];
            }),
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: pageSize,
      });
      return {
        id,
        title: conversation.title,
        archivedAt: conversation.archivedAt?.toISOString() ?? null,
        total,
        page,
        pageSize,
        messages: rows.reverse().map((row) => this.messageView(row)),
        actions: actions.map((row) => this.actions.toView(row, 1, 50)),
      };
    });
  }

  async send(
    id: string,
    requestId: string,
    content: string,
    importId?: string,
    observer?: AiObserver,
  ): Promise<TurnResult> {
    const accountId = getCurrentAccountId();
    // Account row locking serializes claims across all conversations and gateway processes.
    // It is released before acquiring a process slot or contacting the provider.
    const claim = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${accountId}::uuid FOR UPDATE`;
      await lockConversation(tx, accountId, id);
      const now = new Date();
      await this.expireAbandoned(tx, accountId, now);
      const existing = await tx.aiMessage.findFirst({
        where: { accountId, conversationId: id, requestId, role: 'user' },
      });
      if (existing) {
        if (
          existing.content !== content ||
          ((existing.payload as { importId?: string } | null)?.importId ??
            undefined) !== importId
        )
          throw new ConflictException(
            'Mã yêu cầu đã được dùng cho nội dung khác',
          );
        return { existing: this.turnResult(id, requestId, existing.status) };
      }
      const active = await tx.aiConversation.findFirst({
        where: {
          accountId,
          activeTurnId: { not: null },
          leaseExpiresAt: { gt: now },
        },
      });
      if (active)
        throw new ConflictException(
          'Tài khoản đang có yêu cầu được xử lý. Vui lòng chờ hoàn tất.',
        );
      const selectedImport = importId
        ? await tx.aiImport.findFirst({
            where: { id: importId, accountId, conversationId: id },
          })
        : null;
      if (importId && !selectedImport)
        throw new NotFoundException('Danh sách nhập không thuộc hội thoại');
      const firstMessage = await tx.aiMessage.findFirst({
        where: { accountId, conversationId: id, role: 'user' },
      });
      const claimed = await tx.aiConversation.updateMany({
        where: { id, accountId, activeTurnId: null },
        data: {
          activeTurnId: requestId,
          leaseExpiresAt: new Date(now.getTime() + 60_000),
          lastActivityAt: now,
          ...(!firstMessage
            ? { title: content.trim().replace(/\s+/g, ' ').slice(0, 100) }
            : {}),
        },
      });
      if (!claimed.count)
        throw new ConflictException(
          'Hội thoại đang xử lý yêu cầu khác. Vui lòng thử lại sau.',
        );
      const message = await tx.aiMessage.create({
        data: {
          accountId,
          conversationId: id,
          requestId,
          role: 'user',
          status: 'processing',
          content,
          ...(selectedImport
            ? {
                payload: asJson({
                  importId: selectedImport.id,
                  importName: selectedImport.filename,
                  importTotal: selectedImport.simCount,
                }),
              }
            : {}),
        },
      });
      const history = await tx.aiMessage.findMany({
        where: {
          accountId,
          conversationId: id,
          status: 'completed',
          role: { in: ['user', 'assistant'] },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 23,
        select: { role: true, content: true },
      });
      return {
        messageId: message.id,
        context: {
          conversationId: id,
          ...(selectedImport
            ? {
                importId: selectedImport.id,
                importName: selectedImport.filename,
                importTotal: selectedImport.simCount,
              }
            : {}),
        },
        history: [
          ...history.reverse().map((row) => ({
            role: row.role as 'user' | 'assistant',
            content: row.content.slice(0, 6000),
          })),
          { role: 'user' as const, content: content.slice(0, 6000) },
        ],
      };
    });
    if (claim.existing) return claim.existing;
    const emit = safeObserver(observer);
    emit({ type: 'accepted' });

    let release: (() => void) | undefined;
    const startedAt = Date.now();
    try {
      release = this.limits.acquire(accountId);
      const result = await this.agent.run(claim.history!, claim.context, emit);
      const outcome = await this.finish(
        accountId,
        id,
        requestId,
        claim.messageId!,
        result,
      );
      this.logger.log(
        JSON.stringify({
          event: 'ai_turn_completed',
          accountId,
          conversationId: id,
          requestId,
          status: outcome.status,
          elapsedMs: Date.now() - startedAt,
          ...result.usage,
        }),
      );
      return outcome;
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: 'ai_turn_failed',
          accountId,
          conversationId: id,
          requestId,
          elapsedMs: Date.now() - startedAt,
          status: error instanceof HttpException ? error.getStatus() : 500,
        }),
      );
      await this.fail(accountId, id, requestId);
      const status =
        error instanceof HttpException ? error.getStatus() : undefined;
      if (status === 429 || status === 503)
        throw new HttpException(SAFE_FAILURE, status);
      return this.turnResult(id, requestId, 'failed');
    } finally {
      release?.();
    }
  }

  async archive(id: string, archived: boolean) {
    const accountId = getCurrentAccountId();
    return this.prisma.$transaction(async (tx) => {
      const row = await lockConversation(tx, accountId, id);
      assertIdle(row);
      if (!!row.archivedAt === archived) return this.summary(row);
      const now = new Date();
      return this.summary(
        await tx.aiConversation.update({
          where: { id, accountId },
          data: { archivedAt: archived ? now : null, lastActivityAt: now },
        }),
      );
    });
  }

  async remove(id: string) {
    const accountId = getCurrentAccountId();
    return this.prisma.$transaction(async (tx) => {
      assertIdle(await lockConversation(tx, accountId, id));
      await tx.aiConversation.delete({ where: { id, accountId } });
      return { id, deleted: true };
    });
  }

  async cleanupInactive(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - 72 * 3600000);
    let cursor: string | undefined,
      deleted = 0;
    for (;;) {
      const accounts = await this.prisma.account.findMany({
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      for (const account of accounts) {
        try {
          await runWithTenant(account.id, async () => {
            for (;;) {
              const count = await this.prisma.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${account.id}::uuid FOR UPDATE`;
                await this.expireAbandoned(tx, account.id, now);
                const where: Prisma.AiConversationWhereInput = {
                  accountId: account.id,
                  archivedAt: null,
                  lastActivityAt: { lte: cutoff },
                  activeTurnId: null,
                };
                const rows = await tx.aiConversation.findMany({
                  where,
                  select: { id: true },
                  orderBy: { id: 'asc' },
                  take: 100,
                });
                let removed = 0;
                for (const candidate of rows) {
                  await lockConversation(tx, account.id, candidate.id);
                  removed += (
                    await tx.aiConversation.deleteMany({
                      where: { ...where, id: candidate.id },
                    })
                  ).count;
                }
                return removed;
              });
              deleted += count;
              if (count < 100) break;
            }
          });
        } catch {
          this.logger.error(
            'Failed to clean an AI conversation batch; will retry on next tick',
          );
        }
      }
      if (accounts.length < 100) break;
      cursor = accounts[accounts.length - 1].id;
    }
    return deleted;
  }

  private summary(row: AiConversation) {
    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updatedAt.toISOString(),
      archivedAt: row.archivedAt?.toISOString() ?? null,
      lastActivityAt:
        row.lastActivityAt?.toISOString() ?? row.updatedAt.toISOString(),
    };
  }

  private messageView(row: AiMessage): AiMessageView {
    const payload = row.payload as {
      actionId?: string;
      exportColumns?: AiColumn[];
      importId?: string;
      importName?: string;
      importTotal?: number;
    } | null;
    return {
      id: row.id,
      requestId: row.requestId,
      role: row.role as AiMessageView['role'],
      content: row.content,
      status: row.status as TurnStatus,
      createdAt: row.createdAt.toISOString(),
      ...(typeof payload?.importId === 'string'
        ? {
            importId: payload.importId,
            importName: payload.importName,
            importTotal: payload.importTotal,
          }
        : {}),
      ...(typeof payload?.actionId === 'string'
        ? { actionId: payload.actionId }
        : {}),
      ...(Array.isArray(payload?.exportColumns)
        ? { exportColumns: payload.exportColumns }
        : {}),
    };
  }

  private turnResult(
    conversationId: string,
    requestId: string,
    status: string,
  ): TurnResult {
    return { conversationId, requestId, status: status as TurnStatus };
  }

  private async expireAbandoned(
    tx: Prisma.TransactionClient,
    accountId: string,
    now: Date,
    id?: string,
  ) {
    // The account has at most one legitimate active turn. Cap recovery queries as well.
    const expired = await tx.aiConversation.findMany({
      where: { accountId, ...(id ? { id } : {}), ...expiredLease(now) },
      take: 100,
      orderBy: { id: 'asc' },
      select: { id: true, activeTurnId: true },
    });
    for (const conversation of expired) {
      const cleared = await tx.aiConversation.updateMany({
        where: {
          id: conversation.id,
          accountId,
          ...expiredLease(now),
          activeTurnId: conversation.activeTurnId,
        },
        data: { activeTurnId: null, leaseExpiresAt: null },
      });
      if (cleared.count)
        await tx.aiMessage.updateMany({
          where: {
            accountId,
            conversationId: conversation.id,
            requestId: conversation.activeTurnId!,
            role: 'user',
            status: 'processing',
          },
          data: { status: 'failed' },
        });
    }
  }

  private async finish(
    accountId: string,
    id: string,
    requestId: string,
    sourceMessageId: string,
    result: AiAgentResult,
  ): Promise<TurnResult> {
    return this.prisma.$transaction(async (tx) => {
      // CAS both ownership and expiry before saving any assistant content or proposal.
      const owned = await tx.aiConversation.updateMany({
        where: {
          id,
          accountId,
          activeTurnId: requestId,
          leaseExpiresAt: { gt: new Date() },
        },
        data: {
          activeTurnId: null,
          leaseExpiresAt: null,
          lastActivityAt: new Date(),
        },
      });
      if (!owned.count) {
        await this.expireAbandoned(tx, accountId, new Date(), id);
        return this.turnResult(id, requestId, 'failed');
      }
      const action = result.prepared
        ? await this.actions.create(tx, id, sourceMessageId, result.prepared)
        : undefined;
      await tx.aiMessage.updateMany({
        where: {
          id: sourceMessageId,
          accountId,
          conversationId: id,
          requestId,
          role: 'user',
          status: 'processing',
        },
        data: { status: 'completed' },
      });
      await tx.aiMessage.create({
        data: {
          accountId,
          conversationId: id,
          requestId,
          role: 'assistant',
          status: 'completed',
          content: result.content.slice(0, 6000),
          payload: asJson({
            ...(action ? { actionId: action.id } : {}),
            ...(result.exportColumns
              ? { exportColumns: result.exportColumns }
              : {}),
          }),
        },
      });
      return this.turnResult(id, requestId, 'completed');
    });
  }

  private async fail(accountId: string, id: string, requestId: string) {
    await this.prisma.$transaction(async (tx) => {
      const owned = await tx.aiConversation.updateMany({
        where: {
          id,
          accountId,
          activeTurnId: requestId,
          leaseExpiresAt: { gt: new Date() },
        },
        data: {
          activeTurnId: null,
          leaseExpiresAt: null,
          lastActivityAt: new Date(),
        },
      });
      if (!owned.count) {
        await this.expireAbandoned(tx, accountId, new Date(), id);
        return;
      }
      await tx.aiMessage.updateMany({
        where: {
          accountId,
          conversationId: id,
          requestId,
          role: 'user',
          status: 'processing',
        },
        data: { status: 'failed' },
      });
      await tx.aiMessage.create({
        data: {
          accountId,
          conversationId: id,
          requestId,
          role: 'assistant',
          status: 'failed',
          content: SAFE_FAILURE,
        },
      });
    });
  }
}
