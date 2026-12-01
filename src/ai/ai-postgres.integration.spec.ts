import { ThrottlerModule } from '@nestjs/throttler';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { AiModule } from './ai.module';
import { AuthModule } from '../auth/auth.module';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { TenantContextInterceptor } from '../auth/tenant-context.interceptor';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { GroupsService } from '../groups/groups.service';
import { SimCodesService } from '../sim-codes/sim-codes.service';
import { SimsService } from '../sims/sims.service';
import { AiDomainService } from './ai-domain.service';
import { AiActionsService } from './ai-actions.service';
import { AiConversationsService } from './ai-conversations.service';
import { AiLimits } from './ai-limits';
import { AiAgentService } from './ai-agent.service';
import type { AiCommand, PreparedAction } from './ai.types';

// Opt-in only: the runner must point at a disposable DB, never the application DB.
const integration = process.env.AI_TEST_DATABASE_URL ? describe : describe.skip;
integration('AI assistant with real PostgreSQL', () => {
  let db: PrismaService, domain: AiDomainService, actions: AiActionsService;
  const accountA = randomUUID(),
    accountB = randomUUID();
  const simA = randomUUID(),
    simB = randomUUID(),
    simOther = randomUUID();
  const phone = '0912345678';
  const tenant = <T>(work: () => T) =>
    runWithTenant(accountA, async () => await work());
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.AI_TEST_DATABASE_URL;
    db = new PrismaService();
    await db.$connect();
    await db.account.create({
      data: { id: accountA, email: `${accountA}@test.invalid` },
    });
    await db.account.create({
      data: { id: accountB, email: `${accountB}@test.invalid` },
    });
    await tenant(async () => {
      await db.sim.create({
        data: {
          id: simA,
          phoneNumber: phone,
          imsi: '452021234567890',
          internalImsi: '1234567890',
          productCode: 'M2M',
          createdAt: new Date(),
          status: 2,
          usedMB: 123,
          firstUsedAt: new Date('2026-01-02T00:00:00Z'),
        },
      });
      await db.sim.create({
        data: {
          id: simOther,
          phoneNumber: '0987654321',
          imsi: '452029876543210',
          internalImsi: '9876543210',
          productCode: 'M2M',
          createdAt: new Date(),
          status: 2,
        },
      });
    });
    await runWithTenant(
      accountB,
      async () =>
        await db.sim.create({
          data: {
            id: simB,
            phoneNumber: phone,
            imsi: '452021234567890',
            productCode: 'OTHER',
            createdAt: new Date(),
            status: 2,
          },
        }),
    );
    domain = new AiDomainService(
      db,
      new GroupsService(db),
      new SimCodesService(db),
      new SimsService(db),
    );
    actions = new AiActionsService(db, domain);
  }, 30000);
  afterAll(async () => {
    if (db) {
      await db.account.deleteMany({
        where: { id: { in: [accountA, accountB] } },
      });
      await db.$disconnect();
    }
  });
  async function store(input: AiCommand) {
    return tenant(async () => {
      const prepared = await domain.prepare(input);
      return db.$transaction(async (tx) => {
        const conversation = await tx.aiConversation.create({
          data: { accountId: accountA },
        });
        const source = await tx.aiMessage.create({
          data: {
            accountId: accountA,
            conversationId: conversation.id,
            requestId: randomUUID(),
            role: 'user',
            content: 'test',
          },
        });
        return actions.create(tx, conversation.id, source.id, prepared);
      });
    });
  }
  it('wires the HTTP module with JWT isolation, validation and optional AI configuration', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              jwt: { secret: 'ai-test-secret' },
              ai: { apiKey: '', model: '' },
              appEnv: 'staging',
            }),
          ],
        }),
        AuthModule,
        ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]),
        AiModule,
      ],
    }).compile();
    const app = module.createNestApplication();
    app.useGlobalGuards(new JwtAuthGuard(module.get(Reflector)));
    app.useGlobalInterceptors(new TenantContextInterceptor());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    const jwt = new JwtService({ secret: 'ai-test-secret' });
    const token = (sub: string) =>
      jwt.sign({
        sub,
        email: 'test@example.invalid',
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    try {
      await request(app.getHttpServer()).get('/ai/conversations').expect(401);
      const created = await request(app.getHttpServer())
        .post('/ai/conversations')
        .auth(token(accountA), { type: 'bearer' })
        .send({})
        .expect(201);
      const id = created.body.id;
      await request(app.getHttpServer())
        .get(`/ai/conversations/${id}`)
        .auth(token(accountB), { type: 'bearer' })
        .expect(404);
      await request(app.getHttpServer())
        .post(`/ai/conversations/${id}/messages`)
        .auth(token(accountA), { type: 'bearer' })
        .send({ requestId: 'bad', content: 'x' })
        .expect(400);
      await request(app.getHttpServer())
        .post(`/ai/conversations/${id}/messages`)
        .auth(token(accountA), { type: 'bearer' })
        .send({ requestId: randomUUID(), content: 'Tìm SIM' })
        .expect(503);
      const streamPath = `/ai/conversations/${id}/messages/stream`;
      await request(app.getHttpServer()).post(streamPath).send({}).expect(401);
      await request(app.getHttpServer())
        .post(streamPath)
        .auth(token(accountA), { type: 'bearer' })
        .send({ requestId: 'bad', content: 'Chào' })
        .expect(400);
      const streamRequest = randomUUID();
      const spy = jest
        .spyOn(module.get(AiAgentService), 'run')
        .mockImplementationOnce(async (_history, _context, emit) => {
          emit?.({ type: 'text', text: 'Xin ' });
          emit?.({ type: 'text', text: 'chào' });
          return {
            content: 'Xin chào',
            usage: { inputTokens: 1, outputTokens: 2 },
          };
        });
      const streamed = await request(app.getHttpServer())
        .post(streamPath)
        .auth(token(accountA), { type: 'bearer' })
        .send({ requestId: streamRequest, content: 'Chào' })
        .expect(200);
      expect(streamed.headers['content-type']).toContain('text/event-stream');
      expect(streamed.headers['x-accel-buffering']).toBe('no');
      const events = streamed.text
        .split('\n\n')
        .filter((frame) => frame.startsWith('event: turn'))
        .map((frame) => JSON.parse(frame.split('data: ')[1]));
      expect(events.map((event) => event.type)).toEqual([
        'ready',
        'accepted',
        'text',
        'text',
        'result',
      ]);
      expect(events[0].debug).toBe(true);
      expect(events.at(-1).status).toBe('completed');
      const persisted = await request(app.getHttpServer())
        .get(`/ai/conversations/${id}`)
        .auth(token(accountA), { type: 'bearer' })
        .expect(200);
      expect(
        persisted.body.messages.filter(
          (message: { requestId: string; role: string }) =>
            message.requestId === streamRequest && message.role === 'assistant',
        ),
      ).toMatchObject([{ content: 'Xin chào', status: 'completed' }]);
      await request(app.getHttpServer())
        .post(streamPath)
        .auth(token(accountA), { type: 'bearer' })
        .send({ requestId: streamRequest, content: 'Chào' })
        .expect(200);
      expect(spy).toHaveBeenCalledTimes(1);
      const foreign = await request(app.getHttpServer())
        .post(streamPath)
        .auth(token(accountB), { type: 'bearer' })
        .send({ requestId: randomUUID(), content: 'private' })
        .expect(200);
      expect(foreign.text).toContain('"status":404');
      expect(foreign.text).not.toContain('Xin chào');
      spy.mockRestore();
      const imported = await request(app.getHttpServer())
        .post(`/ai/conversations/${id}/imports`)
        .auth(token(accountA), { type: 'bearer' })
        .send({
          requestId: randomUUID(),
          filename: 'fixture.csv',
          sheet: 'Sheet1',
          mapping: { phone: 0 },
          rows: [{ row: 2, phone }],
        })
        .expect(201);
      expect(imported.body).toMatchObject({ rowCount: 1, simCount: 1 });
      await request(app.getHttpServer())
        .get(`/ai/conversations/${id}/imports`)
        .auth(token(accountB), { type: 'bearer' })
        .expect(404);
      await request(app.getHttpServer())
        .get(`/ai/conversations/${id}/imports`)
        .auth(token(accountA), { type: 'bearer' })
        .expect(200)
        .expect((response) =>
          expect(response.body.data[0].id).toBe(imported.body.id),
        );
      await request(app.getHttpServer())
        .patch(`/ai/conversations/${id}`)
        .auth(token(accountA), { type: 'bearer' })
        .send({ archived: 'true' })
        .expect(400);
      await request(app.getHttpServer())
        .patch(`/ai/conversations/${id}`)
        .auth(token(accountA), { type: 'bearer' })
        .send({ archived: true })
        .expect(200);
      await request(app.getHttpServer())
        .get('/ai/conversations?archived=true')
        .auth(token(accountA), { type: 'bearer' })
        .expect(200)
        .expect((response) =>
          expect(
            response.body.data.some((row: { id: string }) => row.id === id),
          ).toBe(true),
        );
      await request(app.getHttpServer())
        .get('/ai/conversations?archived=invalid')
        .auth(token(accountA), { type: 'bearer' })
        .expect(400);
      await request(app.getHttpServer())
        .delete(`/ai/conversations/${id}`)
        .auth(token(accountB), { type: 'bearer' })
        .expect(404);
      await request(app.getHttpServer())
        .delete(`/ai/conversations/${id}`)
        .auth(token(accountA), { type: 'bearer' })
        .expect(200);
      await request(app.getHttpServer())
        .get(`/ai/conversations/${id}`)
        .auth(token(accountA), { type: 'bearer' })
        .expect(404);
    } finally {
      await app.close();
    }
  });
  it('does not write on preview, and concurrent confirms create a group only once', async () => {
    const name = `group-${randomUUID()}`;
    const action = await store({
      operation: 'create_group',
      name,
      identifiers: [phone],
    });
    expect(await tenant(() => db.group.count({ where: { name } }))).toBe(0);
    const result = await tenant(() =>
      Promise.all([actions.confirm(action.id), actions.confirm(action.id)]),
    );
    expect(result.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
    expect(await tenant(() => db.group.count({ where: { name } }))).toBe(1);
    await expect(
      runWithTenant(accountB, () => actions.get(action.id)),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('commits stale outcome if a status changed after preview', async () => {
    const action = await store({
      operation: 'set_sim_status',
      identifiers: [phone],
      status: 5,
    });
    await tenant(() =>
      db.sim.update({ where: { id: simA }, data: { status: 8 } }),
    );
    await expect(
      tenant(() => actions.confirm(action.id)),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (
        await tenant(() =>
          db.aiAction.findFirstOrThrow({ where: { id: action.id } }),
        )
      ).status,
    ).toBe('stale');
    expect(
      (await tenant(() => db.sim.findUniqueOrThrow({ where: { id: simA } })))
        .status,
    ).toBe(8);
  });
  it('assigns NEW without resetting history or source fields and isolates another account', async () => {
    await tenant(() =>
      db.usageHistory.create({
        data: { simId: simA, month: '2026-11', usedMB: 123 },
      }),
    );
    const before = await tenant(() =>
      db.sim.findUniqueOrThrow({ where: { id: simA } }),
    );
    const action = await store({
      operation: 'set_sim_status',
      identifiers: ['1234567890'],
      status: 1,
    });
    await tenant(() => actions.confirm(action.id));
    const after = await tenant(() =>
      db.sim.findUniqueOrThrow({ where: { id: simA } }),
    );
    expect(after).toEqual({ ...before, status: 1 });
    expect(
      await tenant(() => db.usageHistory.count({ where: { simId: simA } })),
    ).toBe(1);
    expect(
      (
        await runWithTenant(
          accountB,
          async () => await db.sim.findUniqueOrThrow({ where: { id: simB } }),
        )
      ).status,
    ).toBe(2);
  });
  it('removes only approved SIM-code membership', async () => {
    const code = await tenant(() =>
      db.simCode.create({ data: { code: `code-${randomUUID()}` } }),
    );
    await tenant(() =>
      db.sim.updateMany({
        where: { id: { in: [simA, simOther] } },
        data: { simCodeLabel: code.code },
      }),
    );
    const action = await store({
      operation: 'unassign_sim_code',
      target: code.code,
      identifiers: [phone],
    });
    await tenant(() => actions.confirm(action.id));
    expect(
      (await tenant(() => db.sim.findUniqueOrThrow({ where: { id: simA } })))
        .simCodeLabel,
    ).toBeNull();
    expect(
      (
        await tenant(() =>
          db.sim.findUniqueOrThrow({ where: { id: simOther } }),
        )
      ).simCodeLabel,
    ).toBe(code.code);
  });
  it('exports only approved columns and tenant rows, including repeat downloads', async () => {
    const action = await store({
      operation: 'export_sims',
      columns: ['phone', 'imsi'],
      scope: { type: 'all' },
    });
    const exported = await tenant(() => actions.export(action.id));
    expect(exported.total).toBe(2);
    expect(exported.columns.map((c) => c.key)).toEqual(['phone', 'imsi']);
    expect(exported.rows.find((r) => r.phone === phone)?.imsi).toBe(
      '452021234567890',
    );
    expect(Object.keys(exported.rows[0]).sort()).toEqual(['imsi', 'phone']);
    expect((await tenant(() => actions.export(action.id))).total).toBe(2);
  });
  it('rolls back business writes and result if execution fails before commit', async () => {
    const name = `rollback-${randomUUID()}`;
    const action = await store({ operation: 'create_group', name });
    const original = domain.execute.bind(domain);
    const spy = jest
      .spyOn(domain, 'execute')
      .mockImplementationOnce(async (command, tx) => {
        await original(command, tx);
        throw new Error('forced rollback');
      });
    await expect(tenant(() => actions.confirm(action.id))).rejects.toThrow(
      'forced rollback',
    );
    spy.mockRestore();
    expect(await tenant(() => db.group.count({ where: { name } }))).toBe(0);
    expect(
      (
        await tenant(() =>
          db.aiAction.findFirstOrThrow({ where: { id: action.id } }),
        )
      ).status,
    ).toBe('pending');
  });
  it('repeated message request IDs invoke the model only once', async () => {
    const provider: any = {
      run: jest.fn().mockResolvedValue({
        content: 'Chưa thay đổi dữ liệu',
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    };
    const service = new AiConversationsService(
      db,
      actions,
      provider,
      new AiLimits(),
    );
    const conversation = await tenant(() => service.create());
    const requestId = randomUUID();
    await tenant(() =>
      Promise.all([
        service.send(conversation.id, requestId, 'Tìm SIM'),
        service.send(conversation.id, requestId, 'Tìm SIM'),
      ]),
    );
    expect(provider.run).toHaveBeenCalledTimes(1);
    const detail = await tenant(() => service.get(conversation.id));
    expect(detail.messages).toHaveLength(2);
  });
  it('a late provider result cannot persist an action after its lease is replaced', async () => {
    let finish!: (result: any) => void;
    let started!: (value: unknown) => void;
    const running = new Promise((resolve) => {
      started = resolve;
    });
    const prepared: PreparedAction = await tenant(() =>
      domain.prepare({
        operation: 'set_sim_status',
        identifiers: [phone],
        status: 5,
      }),
    );
    const provider: any = {
      run: jest.fn().mockImplementation(() => {
        started(null);
        return new Promise((resolve) => {
          finish = resolve;
        });
      }),
    };
    const service = new AiConversationsService(
      db,
      actions,
      provider,
      new AiLimits(),
    );
    const conversation = await tenant(() => service.create());
    const requestId = randomUUID();
    const sending = tenant(() =>
      service.send(conversation.id, requestId, 'Khóa SIM'),
    );
    await running;
    await tenant(() =>
      db.aiConversation.update({
        where: { id: conversation.id },
        data: { activeTurnId: null, leaseExpiresAt: null },
      }),
    );
    finish({
      content: 'preview',
      prepared,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    await sending;
    expect(
      await tenant(() =>
        db.aiAction.count({ where: { conversationId: conversation.id } }),
      ),
    ).toBe(0);
  });
});
