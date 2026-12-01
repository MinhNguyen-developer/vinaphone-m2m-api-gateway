import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { AiImportsService } from './ai-imports.service';
import { AiLimits } from './ai-limits';
import { AiDomainService } from './ai-domain.service';
import { AiActionsService } from './ai-actions.service';
import { AiConversationsService } from './ai-conversations.service';
import { GroupsService } from '../groups/groups.service';
import { SimCodesService } from '../sim-codes/sim-codes.service';
import { SimsService } from '../sims/sims.service';
const integration = process.env.AI_TEST_DATABASE_URL ? describe : describe.skip;
integration('phase 2 with disposable PostgreSQL', () => {
  const account = randomUUID(),
    other = randomUUID(),
    simA = randomUUID(),
    simB = randomUUID();
  let db: PrismaService,
    imports: AiImportsService,
    domain: AiDomainService,
    conversations: AiConversationsService,
    actions: AiActionsService;
  const tenant = <T>(work: () => T) =>
    runWithTenant(account, async () => await work());
  const agent = {
    run: jest.fn().mockResolvedValue({
      content: 'Cần duyệt thao tác',
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  };
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.AI_TEST_DATABASE_URL;
    db = new PrismaService();
    await db.$connect();
    await db.account.createMany({
      data: [
        { id: account, email: `${account}@test.invalid` },
        { id: other, email: `${other}@test.invalid` },
      ],
    });
    await tenant(() =>
      db.sim.createMany({
        data: [
          {
            id: simA,
            phoneNumber: '0912345678',
            imsi: '001234567890123',
            internalImsi: '1234567890',
            productCode: 'TEST',
            createdAt: new Date(),
            status: 2,
          },
          {
            id: simB,
            phoneNumber: '0912345679',
            imsi: '001234567890124',
            internalImsi: '1234567891',
            productCode: 'TEST',
            createdAt: new Date(),
            status: 2,
          },
        ],
      }),
    );
    domain = new AiDomainService(
      db,
      new GroupsService(db),
      new SimCodesService(db),
      new SimsService(db),
    );
    actions = new AiActionsService(db, domain);
    conversations = new AiConversationsService(
      db,
      actions,
      agent as never,
      new AiLimits(),
    );
    imports = new AiImportsService(db, new AiLimits());
  });
  afterAll(async () => {
    if (db) {
      await db.account.deleteMany({ where: { id: { in: [account, other] } } });
      await db.$disconnect();
    }
  });
  function input() {
    return {
      requestId: randomUUID(),
      filename: 'SIM.csv',
      sheet: 'Sheet1',
      mapping: { phone: 0, imsi: 1 },
      rows: [
        { row: 2, phone: '0912345678', imsi: '001234567890123' },
        { row: 3, imsi: '001234567890123' },
      ],
    };
  }
  it('persists only verified immutable rows, deduplicates and retries safely', async () =>
    tenant(async () => {
      const c = await conversations.create(),
        data = input();
      const first = await imports.create(c.id, data);
      expect(first).toMatchObject({
        filename: 'SIM.csv',
        rowCount: 2,
        simCount: 1,
      });
      expect((await imports.create(c.id, data)).id).toBe(first.id);
      await expect(
        imports.create(c.id, { ...data, filename: 'changed.csv' }),
      ).rejects.toMatchObject({ status: 409 });
      const stored = await db.aiImport.findFirstOrThrow({
        where: { id: first.id },
      });
      expect(stored.rows).toEqual([
        { row: 2, phone: '0912345678', imsi: '001234567890123', simId: simA },
        { row: 3, imsi: '001234567890123', simId: simA },
      ]);
      await expect(
        runWithTenant(other, () => imports.list(c.id)),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        domain.prepare({
          operation: 'set_sim_status',
          status: 5,
          selection: { type: 'import', importId: first.id },
        }),
      ).rejects.toMatchObject({ status: 400 });
      const p = await domain.prepare(
        {
          operation: 'set_sim_status',
          status: 5,
          selection: { type: 'import', importId: first.id },
        },
        { conversationId: c.id, importId: first.id },
      );
      expect(p.command.simIds).toEqual([simA]);
      const different = await conversations.create();
      await expect(
        domain.prepare(
          {
            operation: 'set_sim_status',
            status: 5,
            selection: { type: 'import', importId: first.id },
          },
          { conversationId: different.id, importId: first.id },
        ),
      ).rejects.toMatchObject({ status: 400 });
      await conversations.send(
        c.id,
        randomUUID(),
        'Khoá các SIM trong file',
        first.id,
      );
      expect(agent.run.mock.lastCall?.[1]).toMatchObject({
        importId: first.id,
        importName: 'SIM.csv',
        importTotal: 1,
      });
    }));
  it('blocks conflicting/unknown identifiers without persisting a partial import', async () =>
    tenant(async () => {
      const c = await conversations.create();
      await expect(
        imports.create(c.id, {
          ...input(),
          rows: [{ row: 2, phone: '0912345678', imsi: '001234567890124' }],
        }),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        imports.create(c.id, {
          ...input(),
          rows: [{ row: 9, phone: '0999999999' }],
        }),
      ).rejects.toMatchObject({ status: 422 });
      expect(await db.aiImport.count({ where: { conversationId: c.id } })).toBe(
        0,
      );
    }));
  it('archives durably, does not renew activity on GET and cleans only eligible sessions', async () =>
    tenant(async () => {
      const c = await conversations.create(),
        saved = await conversations.create(),
        young = await conversations.create();
      const now = new Date(),
        old = new Date(now.getTime() - 72 * 3600000 - 1);
      await db.aiConversation.updateMany({
        where: { id: { in: [c.id, saved.id] } },
        data: { lastActivityAt: old },
      });
      await conversations.archive(saved.id, true);
      await db.aiConversation.update({
        where: { id: saved.id },
        data: { lastActivityAt: old },
      });
      await conversations.get(c.id);
      expect(
        (await db.aiConversation.findFirstOrThrow({ where: { id: c.id } }))
          .lastActivityAt,
      ).toEqual(old);
      await conversations.cleanupInactive(now);
      expect(
        await db.aiConversation.findFirst({ where: { id: c.id } }),
      ).toBeNull();
      expect(
        await db.aiConversation.count({
          where: { id: { in: [saved.id, young.id] } },
        }),
      ).toBe(2);
      await conversations.archive(saved.id, false);
      expect(
        (
          await db.aiConversation.findFirstOrThrow({ where: { id: saved.id } })
        ).lastActivityAt.getTime(),
      ).toBeGreaterThan(old.getTime());
    }));
  it('rejects deletion while processing, enforces account ownership and cascades only assistant data', async () =>
    tenant(async () => {
      const c = await conversations.create();
      await imports.create(c.id, input());
      await db.aiConversation.update({
        where: { id: c.id },
        data: {
          activeTurnId: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 60000),
        },
      });
      await expect(conversations.remove(c.id)).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        runWithTenant(other, () => conversations.remove(c.id)),
      ).rejects.toMatchObject({ status: 404 });
      await db.aiConversation.update({
        where: { id: c.id },
        data: { leaseExpiresAt: new Date(0) },
      });
      await conversations.remove(c.id);
      expect(await db.aiImport.count({ where: { conversationId: c.id } })).toBe(
        0,
      );
      expect(await db.sim.count({ where: { id: { in: [simA, simB] } } })).toBe(
        2,
      );
    }));
  async function pendingWrite(conversationId: string) {
    const prepared = await domain.prepare({
      operation: 'set_sim_status',
      identifiers: ['0912345678'],
      status: 5,
    });
    return db.$transaction(async (tx) => {
      const message = await tx.aiMessage.create({
        data: {
          accountId: account,
          conversationId,
          requestId: randomUUID(),
          role: 'user',
          content: 'fixture',
        },
      });
      return actions.create(tx, conversationId, message.id, prepared);
    });
  }
  it('serializes session deletion against confirmation without writing after deletion', async () =>
    tenant(async () => {
      await db.sim.update({ where: { id: simA }, data: { status: 2 } });
      const c = await conversations.create(),
        action = await pendingWrite(c.id);
      const [removed, confirmed] = await Promise.allSettled([
        conversations.remove(c.id),
        actions.confirm(action.id),
      ]);
      expect(removed.status).toBe('fulfilled');
      const sim = await db.sim.findFirstOrThrow({ where: { id: simA } });
      if (confirmed.status === 'fulfilled') expect(sim.status).toBe(5);
      else {
        expect(confirmed.reason).toMatchObject({ status: 404 });
        expect(sim.status).toBe(2);
      }
      await expect(actions.confirm(action.id)).rejects.toMatchObject({
        status: 404,
      });
    }));
  it('retains archived sessions when archive races the cleanup tick and skips live leases', async () =>
    tenant(async () => {
      const c = await conversations.create(),
        live = await conversations.create(),
        expired = await conversations.create();
      const now = new Date(),
        old = new Date(now.getTime() - 73 * 3600000);
      await db.aiConversation.updateMany({
        where: { id: { in: [c.id, live.id, expired.id] } },
        data: { lastActivityAt: old },
      });
      await db.aiConversation.update({
        where: { id: live.id },
        data: {
          activeTurnId: randomUUID(),
          leaseExpiresAt: new Date(now.getTime() + 60000),
        },
      });
      await db.aiConversation.update({
        where: { id: expired.id },
        data: { activeTurnId: randomUUID(), leaseExpiresAt: new Date(0) },
      });
      const [archived] = await Promise.allSettled([
        conversations.archive(c.id, true),
        conversations.cleanupInactive(now),
      ]);
      const row = await db.aiConversation.findFirst({ where: { id: c.id } });
      if (archived.status === 'fulfilled')
        expect(row?.archivedAt).not.toBeNull();
      else {
        expect(archived.reason).toMatchObject({ status: 404 });
        expect(row).toBeNull();
      }
      expect(
        await db.aiConversation.findFirst({ where: { id: live.id } }),
      ).not.toBeNull();
      expect(
        await db.aiConversation.findFirst({ where: { id: expired.id } }),
      ).toBeNull();
      await db.aiConversation.update({
        where: { id: live.id },
        data: { activeTurnId: null, leaseExpiresAt: null },
      });
    }));
  it('returns actions belonging to older message pages beyond the previous 20-action window', async () =>
    tenant(async () => {
      const c = await conversations.create();
      let firstId = '';
      for (let i = 0; i < 26; i++) {
        const action = await pendingWrite(c.id);
        if (i === 0) firstId = action.id;
        const source = await db.aiMessage.findFirstOrThrow({
          where: { id: action.sourceMessageId },
        });
        await db.aiMessage.create({
          data: {
            accountId: account,
            conversationId: c.id,
            requestId: source.requestId,
            role: 'assistant',
            content: 'Đề xuất',
            payload: { actionId: action.id },
          },
        });
      }
      const oldPage = await conversations.get(c.id, 2, 50);
      expect(
        oldPage.messages.some((message) => message.actionId === firstId),
      ).toBe(true);
      expect(oldPage.actions.some((action) => action.id === firstId)).toBe(
        true,
      );
    }));
});
