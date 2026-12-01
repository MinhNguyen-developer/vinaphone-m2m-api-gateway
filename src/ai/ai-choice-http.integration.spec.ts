import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { AIMessageChunk } from '@langchain/core/messages';
import request from 'supertest';
import { AuthModule } from '../auth/auth.module';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { TenantContextInterceptor } from '../auth/tenant-context.interceptor';
import { Prisma } from '../generated/prisma';
import { AiActionsService } from './ai-actions.service';
import { PrismaService } from '../prisma/prisma.service';
import { runWithTenant } from '../prisma/tenant-context';
import { AiImportsService } from './ai-imports.service';
import { AiLimits } from './ai-limits';
import { AiModule } from './ai.module';
import { AiResourceResolverService } from './ai-resource-resolver.service';
import { AiAgentService } from './ai-agent.service';
import { AiConversationsService } from './ai-conversations.service';
const integration = process.env.AI_TEST_DATABASE_URL ? describe : describe.skip;
integration('durable query and choice HTTP with disposable PostgreSQL', () => {
  const account = randomUUID(),
    other = randomUUID(),
    sim = randomUUID(),
    target = randomUUID(),
    source = randomUUID(),
    codeId = randomUUID();
  let db: PrismaService,
    app: INestApplication,
    conversations: AiConversationsService,
    imports: AiImportsService;
  const invoke = jest.fn();
  const token = (sub = account) =>
    new JwtService({ secret: 'choice-test' }).sign({
      sub,
      email: 'choice@test.invalid',
      exp: Math.floor(Date.now() / 1000) + 600,
    });
  const auth = (sub = account) => `Bearer ${token(sub)}`;
  const tenant = <T>(work: () => T) =>
    runWithTenant(account, async () => await work());
  const post = (id: string, body: any, stream = false) =>
    request(app.getHttpServer())
      .post(`/ai/conversations/${id}/messages${stream ? '/stream' : ''}`)
      .set('Authorization', auth())
      .send(body);
  const get = (id: string, sub = account) =>
    request(app.getHttpServer())
      .get(`/ai/conversations/${id}`)
      .set('Authorization', auth(sub));
  const read = (c: string, m: string, r: string, query = '') =>
    request(app.getHttpServer())
      .get(`/ai/conversations/${c}/messages/${m}/results/${r}${query}`)
      .set('Authorization', auth());
  const tool = (name: string, args: unknown) => ({
    content: '',
    tool_calls: [{ id: randomUUID(), name, args }],
  });
  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.AI_TEST_DATABASE_URL;
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              jwt: { secret: 'choice-test' },
              ai: { apiKey: 'fake', model: 'fake' },
              appEnv: 'staging',
            }),
          ],
        }),
        ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]),
        AuthModule,
        AiModule,
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalGuards(new JwtAuthGuard(module.get(Reflector)));
    app.useGlobalInterceptors(new TenantContextInterceptor());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    db = module.get(PrismaService);
    conversations = module.get(AiConversationsService);
    imports = module.get(AiImportsService);
    await db.account.createMany({
      data: [
        { id: account, email: `${account}@test.invalid` },
        { id: other, email: `${other}@test.invalid` },
      ],
    });
    await tenant(async () => {
      await db.sim.create({
        data: {
          id: sim,
          phoneNumber: '0912345678',
          imsi: '001234567890123',
          internalImsi: '1234567890',
          productCode: 'TEST',
          status: 2,
          createdAt: new Date(),
        },
      });
      await db.group.createMany({
        data: [
          { id: target, name: 'VN38' },
          { id: source, name: 'SRC2' },
        ],
      });
      await db.simGroup.create({ data: { simId: sim, groupId: source } });
      await db.simCode.create({ data: { id: codeId, code: 'CODE38' } });
      await db.sim.update({
        where: { id: sim },
        data: { simCodeLabel: 'CODE38' },
      });
    });
    const agent = module.get(AiAgentService);
    jest.spyOn(agent as any, 'createModel').mockResolvedValue({
      stream: async function* (messages: unknown) {
        yield new AIMessageChunk({
          ...(await invoke(messages)),
          response_metadata: { status: 'completed' },
        });
      },
    });
  });
  afterAll(async () => {
    if (db)
      await db.account.deleteMany({ where: { id: { in: [account, other] } } });
    if (app) await app.close();
  });
  beforeEach(() => {
    invoke.mockReset();
    Object.assign(conversations, { limits: new AiLimits() });
  });
  async function start(input: any, text = 'Tìm VN37', stream = false) {
    const c = await tenant(() => conversations.create());
    invoke
      .mockResolvedValueOnce(tool('search_resources', input))
      .mockResolvedValue({ content: 'Kết quả' });
    await post(c.id, { requestId: randomUUID(), content: text }, stream).expect(
      stream ? 200 : 201,
    );
    const detail = await get(c.id).expect(200);
    const message = detail.body.messages.find((m) => m.role === 'assistant');
    return { c, message };
  }
  it('pages stored results with tenant/message/result ownership and preserves activity', async () => {
    const { c, message } = await start(
      { resource: 'sims', filters: { statuses: [2] } },
      'Tìm SIM trạng thái 2',
    );
    const id = message.queryResults[0].id;
    expect(message.queryResults[0].total).toBe(1);
    expect(message.queries).toBeUndefined();
    const before = await tenant(() =>
      db.aiConversation.findFirstOrThrow({ where: { id: c.id } }),
    );
    expect(
      (await read(c.id, message.id, id, '?page=1&pageSize=20').expect(200)).body
        .rows,
    ).toEqual([expect.objectContaining({ id: sim, phone: '0912345678' })]);
    await read(c.id, message.id, id, '?pageSize=21').expect(400);
    await read(c.id, randomUUID(), id).expect(404);
    await read(c.id, message.id, randomUUID()).expect(404);
    await request(app.getHttpServer())
      .get(`/ai/conversations/${c.id}/messages/${message.id}/results/${id}`)
      .set('Authorization', auth(other))
      .expect(404);
    const after = await tenant(() =>
      db.aiConversation.findFirstOrThrow({ where: { id: c.id } }),
    );
    expect(after.lastActivityAt).toEqual(before.lastActivityAt);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('resumes JSON and lost-response SSE choice with original turn identity, without model', async () => {
    const { c, message } = await start({ resource: 'groups', query: 'VN37' });
    const selection = {
        sourceMessageId: message.id,
        resolutionId: message.resolution.id,
        candidateId: target,
      },
      requestId = randomUUID();
    expect(message.resolution.candidates.some((c) => c.id === target)).toBe(
      true,
    );
    expect(
      (
        await post(c.id, {
          requestId,
          content: 'edited harmless display',
          selection,
        }).expect(201)
      ).body,
    ).toMatchObject({ requestId, status: 'completed' });
    const retryRequestId = randomUUID();
    const retry = await post(
      c.id,
      { requestId: retryRequestId, content: 'retry', selection },
      true,
    ).expect(200);
    const result = retry.text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)))
      .find((e) => e.type === 'result');
    expect(result.requestId).toBe(retryRequestId);
    expect(result.canonicalRequestId).toBe(requestId);
    expect(invoke).toHaveBeenCalledTimes(1);
    const detail = await get(c.id).expect(200);
    expect(detail.body.messages).toHaveLength(4);
    const publicSource = detail.body.messages.find(
      (m) => m.id === message.id,
    ).resolution;
    expect(publicSource).toMatchObject({
      status: 'selected',
      selectedId: target,
    });
    expect(publicSource.context).toBeUndefined();
    expect(publicSource.intent).toBeUndefined();
    expect(publicSource.selection).toBeUndefined();
  });
  it('validates strict nested selection on both transports before claiming a turn', async () => {
    const c = await tenant(() => conversations.create());
    const selection = {
      sourceMessageId: randomUUID(),
      resolutionId: randomUUID(),
      candidateId: target,
    };
    for (const stream of [false, true])
      for (const bad of [
        null,
        {},
        [],
        { ...selection, candidateId: 'bad' },
        { ...selection, intent: { type: 'command' } },
        { ...selection, context: { bindings: [] } },
      ])
        await post(
          c.id,
          { requestId: randomUUID(), content: 'X', selection: bad },
          stream,
        ).expect(400);
    expect((await get(c.id)).body.messages).toHaveLength(0);
    expect(invoke).not.toHaveBeenCalled();
  });
  it('serializes concurrent duplicate selections and conflicts on a different candidate', async () => {
    const { c, message } = await start({ resource: 'groups', query: 'VN37' });
    const selection = {
      sourceMessageId: message.id,
      resolutionId: message.resolution.id,
      candidateId: target,
    };
    const replies = await Promise.all([
      post(c.id, { requestId: randomUUID(), content: 'X', selection }),
      post(c.id, { requestId: randomUUID(), content: 'Y', selection }),
    ]);
    expect(replies.every((r) => r.status === 201)).toBe(true);
    expect(replies[0].body.requestId).toBe(replies[1].body.requestId);
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Y',
      selection: { ...selection, candidateId: source },
    }).expect(409);
    expect((await get(c.id)).body.messages).toHaveLength(4);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('rejects foreign source, failed source, archived source and renamed candidates', async () => {
    const { c, message } = await start({ resource: 'groups', query: 'VN37' });
    const selection = {
      sourceMessageId: message.id,
      resolutionId: message.resolution.id,
      candidateId: target,
    };
    await request(app.getHttpServer())
      .post(`/ai/conversations/${c.id}/messages`)
      .set('Authorization', auth(other))
      .send({ requestId: randomUUID(), content: 'X', selection })
      .expect(404);
    await tenant(() =>
      db.aiMessage.update({
        where: { id: message.id },
        data: { status: 'failed' },
      }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection,
    }).expect(404);
    await tenant(() =>
      db.aiMessage.update({
        where: { id: message.id },
        data: { status: 'completed' },
      }),
    );
    await tenant(() => conversations.archive(c.id, true));
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection,
    }).expect(409);
    await tenant(() => conversations.archive(c.id, false));
    await tenant(() =>
      db.group.update({ where: { id: target }, data: { name: 'RENAMED' } }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection,
    }).expect(409);
    await tenant(() =>
      db.group.update({ where: { id: target }, data: { name: 'VN38' } }),
    );
    expect((await get(c.id)).body.messages).toHaveLength(2);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('resolves two command slots deterministically and keeps the original operation until user confirmation', async () => {
    const c = await tenant(() => conversations.create());
    invoke.mockResolvedValue(
      tool('prepare_action', {
        command: {
          operation: 'add_group_sims',
          target: 'VN37',
          selection: { type: 'group', target: 'SRC1' },
        },
      }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Thêm toàn nhóm SRC1 vào VN37',
    }).expect(201);
    let detail = (await get(c.id)).body;
    let message = detail.messages.find((m) => m.role === 'assistant');
    expect(message.resolution.slot).toBe('target');
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection: {
        sourceMessageId: message.id,
        resolutionId: message.resolution.id,
        candidateId: target,
      },
    }).expect(201);
    detail = (await get(c.id)).body;
    message = detail.messages.filter((m) => m.role === 'assistant').at(-1);
    expect(message.resolution.slot).toBe('selection.target');
    expect(detail.actions).toHaveLength(0);
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Try changing status',
      selection: {
        sourceMessageId: message.id,
        resolutionId: message.resolution.id,
        candidateId: source,
      },
    }).expect(201);
    detail = (await get(c.id)).body;
    expect(detail.actions).toHaveLength(1);
    expect(detail.actions[0]).toMatchObject({
      operation: 'add_group_sims',
      status: 'pending',
      preview: { total: 1 },
    });
    expect(
      await tenant(() => db.simGroup.count({ where: { groupId: target } })),
    ).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    const stored = await tenant(() =>
      db.aiAction.findFirstOrThrow({ where: { id: detail.actions[0].id } }),
    );
    expect(stored.command).toMatchObject({
      operation: 'add_group_sims',
      targetId: target,
      sourceGroupId: source,
      simIds: [sim],
    });
  });
  it('resolves export code scope and shows the selected catalog label in its confirmation preview', async () => {
    const c = await tenant(() => conversations.create());
    invoke.mockResolvedValue(
      tool('prepare_action', {
        command: {
          operation: 'export_sims',
          columns: ['phone', 'imsi'],
          scope: { type: 'simCode', target: 'CODE37' },
        },
      }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Xuất phone và imsi của mã CODE37',
    }).expect(201);
    const message = (await get(c.id)).body.messages.find(
      (m) => m.role === 'assistant',
    );
    expect(message.resolution).toMatchObject({
      slot: 'scope.target',
      resource: 'sim_codes',
    });
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection: {
        sourceMessageId: message.id,
        resolutionId: message.resolution.id,
        candidateId: codeId,
      },
    }).expect(201);
    const detail = (await get(c.id)).body;
    expect(detail.actions[0]).toMatchObject({
      operation: 'export_sims',
      status: 'pending',
      preview: { total: 1, description: 'Mã SIM: CODE38' },
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('preserves explicit SIM identifiers when a group target requires selection', async () => {
    const c = await tenant(() => conversations.create());
    invoke.mockResolvedValue(
      tool('prepare_action', {
        command: {
          operation: 'add_group_sims',
          target: 'VN37',
          identifiers: ['0912345678'],
        },
      }),
    );
    await post(
      c.id,
      { requestId: randomUUID(), content: 'Thêm 0912345678 vào VN37' },
      true,
    ).expect(200);
    const message = (await get(c.id)).body.messages.find(
      (m) => m.role === 'assistant',
    );
    await post(
      c.id,
      {
        requestId: randomUUID(),
        content: 'Thêm 0912345679',
        selection: {
          sourceMessageId: message.id,
          resolutionId: message.resolution.id,
          candidateId: target,
        },
      },
      true,
    ).expect(200);
    const detail = (await get(c.id)).body;
    expect(detail.actions).toHaveLength(1);
    const action = await tenant(() =>
      db.aiAction.findFirstOrThrow({ where: { id: detail.actions[0].id } }),
    );
    expect(action.command).toMatchObject({
      operation: 'add_group_sims',
      targetId: target,
      simIds: [sim],
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('retains the original imported scope and rejects an edited import context', async () => {
    const c = await tenant(() => conversations.create());
    const uploaded = await tenant(() =>
      imports.create(c.id, {
        requestId: randomUUID(),
        filename: 'SIM.csv',
        sheet: 'Sheet1',
        mapping: { phone: 0 },
        rows: [{ row: 2, phone: '0912345678' }],
      }),
    );
    invoke.mockResolvedValue(
      tool('prepare_action', {
        command: {
          operation: 'add_group_sims',
          target: 'VN37',
          selection: { type: 'import', importId: uploaded.id },
        },
      }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Thêm danh sách đã chọn vào VN37',
      importId: uploaded.id,
    }).expect(201);
    const message = (await get(c.id)).body.messages.find(
      (m) => m.role === 'assistant',
    );
    const selection = {
      sourceMessageId: message.id,
      resolutionId: message.resolution.id,
      candidateId: target,
    };
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection,
      importId: randomUUID(),
    }).expect(409);
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection,
    }).expect(201);
    const detail = (await get(c.id)).body;
    const action = await tenant(() =>
      db.aiAction.findFirstOrThrow({ where: { id: detail.actions[0].id } }),
    );
    expect(action.command).toMatchObject({
      sourceImportId: uploaded.id,
      simIds: [sim],
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('preserves frozen filters through multiple query choices and rereads only the chosen resources', async () => {
    const { c, message } = await start(
      {
        resource: 'sims',
        filters: { groups: ['VN37', 'SRC1'], groupMatch: 'any', statuses: [2] },
      },
      'Tìm SIM trạng thái 2 trong VN37 hoặc SRC1',
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection: {
        sourceMessageId: message.id,
        resolutionId: message.resolution.id,
        candidateId: target,
      },
    }).expect(201);
    const second = (await get(c.id)).body.messages
      .filter((m) => m.role === 'assistant')
      .at(-1);
    expect(second.resolution.slot).toBe('filters.groups.1');
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection: {
        sourceMessageId: second.id,
        resolutionId: second.resolution.id,
        candidateId: source,
      },
    }).expect(201);
    const complete = (await get(c.id)).body.messages
      .filter((m) => m.role === 'assistant')
      .at(-1);
    expect(
      (
        await read(c.id, complete.id, complete.queryResults[0].id).expect(200)
      ).body.rows.map((r) => r.id),
    ).toEqual([sim]);
    const stored = await tenant(() =>
      db.aiMessage.findFirstOrThrow({ where: { id: complete.id } }),
    );
    expect((stored.payload as any).queries[0]).toMatchObject({
      input: {
        filters: { groups: ['VN37', 'SRC1'], groupMatch: 'any', statuses: [2] },
      },
      context: {
        userText: 'Tìm SIM trạng thái 2 trong VN37 hoặc SRC1',
        bindings: [
          expect.objectContaining({ slot: 'filters.groups.0', id: target }),
          expect.objectContaining({ slot: 'filters.groups.1', id: source }),
        ],
      },
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('cleanup deletes inactive source references and makes selection unavailable', async () => {
    const { c, message } = await start({ resource: 'groups', query: 'VN37' });
    await tenant(() =>
      db.aiConversation.update({
        where: { id: c.id },
        data: { lastActivityAt: new Date(Date.now() - 73 * 3600000) },
      }),
    );
    await conversations.cleanupInactive();
    await post(c.id, {
      requestId: randomUUID(),
      content: 'X',
      selection: {
        sourceMessageId: message.id,
        resolutionId: message.resolution.id,
        candidateId: target,
      },
    }).expect(404);
  });
  it.each([false, true])(
    'restores owned original query scope when the next user turn answers only the requested month (SSE=%s)',
    async (stream) => {
      const c = await tenant(() => conversations.create());
      invoke.mockResolvedValueOnce(
        tool('query_statistics', {
          resource: 'sims',
          metric: 'monthlyUsage',
          filters: { groups: ['VN38'] },
        }),
      );
      await post(
        c.id,
        { requestId: randomUUID(), content: 'Thống kê dung lượng nhóm VN38' },
        stream,
      ).expect(stream ? 200 : 201);
      const first = (await get(c.id)).body.messages.find(
        (m) => m.role === 'assistant',
      );
      expect(first.content).toContain('tháng');
      invoke
        .mockResolvedValueOnce(
          tool('query_statistics', {
            resource: 'sims',
            metric: 'monthlyUsage',
            month: '2026-11',
            filters: { groups: ['VN38'] },
          }),
        )
        .mockResolvedValue({ content: 'Kết quả' });
      await post(
        c.id,
        { requestId: randomUUID(), content: '2026-11' },
        stream,
      ).expect(stream ? 200 : 201);
      const final = (await get(c.id)).body.messages
        .filter((m) => m.role === 'assistant')
        .at(-1);
      expect(final.queryResults).toHaveLength(1);
      const saved = await tenant(() =>
        db.aiMessage.findFirstOrThrow({ where: { id: final.id } }),
      );
      expect((saved.payload as any).queries[0]).toMatchObject({
        input: { month: '2026-11', filters: { groups: ['VN38'] } },
        context: { userText: 'Thống kê dung lượng nhóm VN38' },
      });
      expect(final.monthClarification).toBeUndefined();
      expect(final.queryUserText).toBeUndefined();
    },
  );
  it('does not inherit a pending month query scope for a freeform new request', async () => {
    const c = await tenant(() => conversations.create());
    invoke.mockResolvedValueOnce(
      tool('query_statistics', {
        resource: 'sims',
        metric: 'monthlyUsage',
        filters: { groups: ['VN38'] },
      }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Thống kê dung lượng nhóm VN38',
    }).expect(201);
    invoke
      .mockResolvedValueOnce(
        tool('query_statistics', {
          resource: 'sims',
          metric: 'monthlyUsage',
          month: '2026-11',
          filters: { groups: ['VN38'] },
        }),
      )
      .mockResolvedValue({ content: 'Hãy nêu rõ nhóm' });
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Tìm nhóm SRC2 tháng 11/2026',
    }).expect(201);
    const final = (await get(c.id)).body.messages
      .filter((m) => m.role === 'assistant')
      .at(-1);
    expect(final.queryResults).toBeUndefined();
  });
  it('never grants write authority from the original request while answering only a month', async () => {
    const c = await tenant(() => conversations.create());
    invoke.mockResolvedValueOnce(
      tool('query_statistics', {
        resource: 'sims',
        metric: 'monthlyUsage',
        filters: { groups: ['VN38'] },
      }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Thống kê dung lượng nhóm VN38',
    }).expect(201);
    invoke
      .mockResolvedValueOnce(
        tool('prepare_action', {
          command: { operation: 'delete_group', target: 'VN38' },
        }),
      )
      .mockResolvedValue({ content: 'Chỉ xem thống kê' });
    await post(c.id, { requestId: randomUUID(), content: '2026-11' }).expect(
      201,
    );
    expect((await get(c.id)).body.actions).toHaveLength(0);
  });
  it('does not restore query authority from an arbitrary no-tool assistant question', async () => {
    const c = await tenant(() => conversations.create());
    invoke.mockResolvedValueOnce({
      content: 'Bạn muốn xem dung lượng tháng nào?',
    });
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Thống kê dung lượng nhóm VN38',
    }).expect(201);
    invoke
      .mockResolvedValueOnce(
        tool('query_statistics', {
          resource: 'sims',
          metric: 'monthlyUsage',
          month: '2026-11',
          filters: { groups: ['VN38'] },
        }),
      )
      .mockResolvedValue({ content: 'Hãy nêu rõ nhóm' });
    await post(c.id, { requestId: randomUUID(), content: '2026-11' }).expect(
      201,
    );
    expect(
      (await get(c.id)).body.messages
        .filter((m) => m.role === 'assistant')
        .at(-1).queryResults,
    ).toBeUndefined();
  });
  it('rejects a pending month reference to another account or conversation', async () => {
    const c = await tenant(() => conversations.create());
    invoke.mockResolvedValueOnce(
      tool('query_statistics', {
        resource: 'sims',
        metric: 'monthlyUsage',
        filters: { groups: ['VN38'] },
      }),
    );
    await post(c.id, {
      requestId: randomUUID(),
      content: 'Thống kê dung lượng nhóm VN38',
    }).expect(201);
    const assistant = (await get(c.id)).body.messages.find(
      (m) => m.role === 'assistant',
    );
    const foreign = await runWithTenant(other, async () => {
      const conversation = await conversations.create();
      return await db.aiMessage.create({
        data: {
          accountId: other,
          conversationId: conversation.id,
          requestId: randomUUID(),
          role: 'user',
          status: 'completed',
          content: 'Thống kê nhóm VN38',
        },
      });
    });
    await tenant(() =>
      db.aiMessage.update({
        where: { id: assistant.id },
        data: {
          payload: {
            monthClarification: { version: 1, sourceMessageId: foreign.id },
          },
        },
      }),
    );
    invoke
      .mockResolvedValueOnce(
        tool('query_statistics', {
          resource: 'sims',
          metric: 'monthlyUsage',
          month: '2026-11',
          filters: { groups: ['VN38'] },
        }),
      )
      .mockResolvedValue({ content: 'Hãy nêu rõ nhóm' });
    await post(c.id, { requestId: randomUUID(), content: '2026-11' }).expect(
      201,
    );
    expect(
      (await get(c.id)).body.messages
        .filter((m) => m.role === 'assistant')
        .at(-1).queryResults,
    ).toBeUndefined();
  });
  it('sets the local read timeout inside the serialized selection claim owner', async () => {
    const { c, message } = await start({ resource: 'groups', query: 'VN37' });
    let claim = true;
    const probe = {
      $transaction: (
        work: (tx: Prisma.TransactionClient) => Promise<unknown>,
      ) =>
        db.$transaction(async (tx) => {
          const result = await work(tx);
          if (claim) {
            expect(
              await tx.$queryRaw`SELECT current_setting('statement_timeout') AS timeout`,
            ).toEqual([{ timeout: '10s' }]);
            claim = false;
          }
          return result;
        }),
    } as unknown as PrismaService;
    const agent = new AiAgentService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(agent, 'resume').mockResolvedValue({
      content: 'Read timeout probe',
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    const service = new AiConversationsService(
      probe,
      {} as AiActionsService,
      agent,
      new AiLimits(),
      undefined,
      new AiResourceResolverService(db),
    );
    const result = await tenant(() =>
      service.send(c.id, randomUUID(), 'X', undefined, undefined, {
        sourceMessageId: message.id,
        resolutionId: message.resolution.id,
        candidateId: target,
      }),
    );
    expect(result.status).toBe('completed');
    expect(claim).toBe(false);
  });
  it('enforces the configured 100-per-minute result read guard', async () => {
    const { c, message } = await start({ resource: 'sims' }, 'Liệt kê SIM');
    const responses: number[] = [];
    for (let i = 0; i < 102; i++)
      responses.push(
        (await read(c.id, message.id, message.queryResults[0].id)).status,
      );
    expect(responses).toContain(200);
    expect(responses.at(-1)).toBe(429);
  });
});
