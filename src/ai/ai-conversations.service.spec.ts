import { HttpException } from '@nestjs/common';
import { AiConversationsService } from './ai-conversations.service';
import { AiLimits } from './ai-limits';
import { runWithTenant } from '../prisma/tenant-context';
import { conversationStore, deferred } from './ai-conversations.test-utils';

const accountId = '0f6462cc-2e64-4f50-931b-4e379023ad14';
const otherAccountId = '20000000-0000-4000-8000-000000000002';
const requestId = '30000000-0000-4000-8000-000000000003';
const nextRequestId = '40000000-0000-4000-8000-000000000004';
const prepared: any = {
  command: {
    operation: 'set_sim_status',
    simIds: ['sim'],
    inputCount: 1,
    status: 5,
  },
  snapshot: 'before',
  preview: {
    title: 'Khóa SIM',
    description: '',
    columns: [],
    rows: [],
    total: 1,
  },
};
const tenant = <T>(work: () => T) => runWithTenant(accountId, work);

function setup() {
  const store = conversationStore();
  const agent = {
    run: jest.fn().mockResolvedValue({ content: 'Bạn muốn thao tác SIM nào?' }),
  };
  const limits = new AiLimits();
  const actions: any = {
    create: jest.fn(async (tx, conversationId, sourceMessageId, value) =>
      tx.aiAction.create({
        data: {
          accountId,
          conversationId,
          sourceMessageId,
          operation: value.command.operation,
          status: 'pending',
          command: value.command,
          preview: value.preview,
          snapshot: value.snapshot,
          expiresAt: new Date(Date.now() + 900_000),
        },
      }),
    ),
    toView: (row: any, page: number, pageSize: number) => ({
      id: row.id,
      conversationId: row.conversationId,
      operation: row.operation,
      status: row.status,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      preview: {
        ...row.preview,
        rows: row.preview.rows.slice((page - 1) * pageSize, page * pageSize),
      },
      page,
      pageSize,
    }),
  };
  const service = new AiConversationsService(
    store.prisma,
    actions,
    agent as any,
    limits,
  );
  return { ...store, service, agent, actions, limits };
}

describe('durable account-scoped AI conversations', () => {
  afterEach(() => jest.useRealTimers());

  it('streams only a claimed tenant-owned turn, keeps persistence independent of observers and never replays it', async () => {
    const { service, state, agent } = setup();
    const conversation = await tenant(() => service.create());
    const events: any[] = [];
    const send = (observer: (event: unknown) => void) =>
      tenant(() =>
        (service.send as any)(
          conversation.id,
          requestId,
          'Xin chào',
          undefined,
          observer,
        ),
      );
    agent.run.mockImplementation(
      async (
        _history: unknown,
        _context: unknown,
        emit?: (event: unknown) => void,
      ) => {
        expect(state.messages[0].status).toBe('processing');
        emit?.({ type: 'text', text: 'Xin chào' });
        return { content: 'Xin chào' };
      },
    );
    await expect(
      send((event) => {
        events.push(event);
        throw new Error('disconnected');
      }),
    ).resolves.toMatchObject({ status: 'completed' });
    expect(events.map((e) => e.type)).toEqual(['accepted', 'text']);
    expect(state.messages[1].content).toBe('Xin chào');
    const replay: unknown[] = [];
    await send((e) => replay.push(e));
    expect(replay).toEqual([]);
    expect(agent.run).toHaveBeenCalledTimes(1);
    const foreign: unknown[] = [];
    await expect(
      runWithTenant(otherAccountId, () =>
        (service.send as any)(
          conversation.id,
          nextRequestId,
          'Xin chào',
          undefined,
          (e: unknown) => foreign.push(e),
        ),
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(foreign).toEqual([]);
  });

  it('creates a conversation for the current account and scopes listing and detail', async () => {
    const { service, state } = setup();
    const created = await tenant(() => service.create());
    expect(created).toMatchObject({
      title: 'Hội thoại mới',
      updatedAt: expect.any(String),
    });
    expect(state.conversations[0].accountId).toBe(accountId);
    expect(
      (await runWithTenant(otherAccountId, () => service.list())).total,
    ).toBe(0);
    await expect(
      runWithTenant(otherAccountId, () => service.get(created.id)),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runWithTenant(otherAccountId, () =>
        service.send(created.id, requestId, 'Xin chào'),
      ),
    ).rejects.toMatchObject({ status: 404 });
    const detail = await tenant(() => service.get(created.id));
    expect(detail).toMatchObject({
      id: created.id,
      messages: [],
      actions: [],
      total: 0,
      page: 1,
      pageSize: 50,
    });
  });

  it('persists the first title, completed messages and action linked to the source message', async () => {
    const { service, state, agent } = setup();
    const conversation = await tenant(() => service.create());
    agent.run.mockImplementation(async () => {
      expect(state.inTransaction).toBe(false);
      return {
        content: 'Hãy xem đề xuất trước khi xác nhận.',
        prepared,
        exportColumns: [{ key: 'phone', label: 'Số điện thoại' }],
      };
    });
    expect(
      await tenant(() =>
        service.send(conversation.id, requestId, '  Khóa   SIM 0123  '),
      ),
    ).toEqual({
      conversationId: conversation.id,
      requestId,
      status: 'completed',
    });
    const detail = await tenant(() => service.get(conversation.id));
    expect(detail.title).toBe('Khóa SIM 0123');
    expect(
      detail.messages.map((message: any) => [message.role, message.status]),
    ).toEqual([
      ['user', 'completed'],
      ['assistant', 'completed'],
    ]);
    expect(detail.messages[1]).toMatchObject({
      actionId: state.actions[0].id,
      exportColumns: [{ key: 'phone', label: 'Số điện thoại' }],
    });
    expect(state.actions[0].sourceMessageId).toBe(detail.messages[0].id);
    expect(state.conversations[0]).toMatchObject({
      activeTurnId: null,
      leaseExpiresAt: null,
    });
  });

  it('returns the existing request status without replaying the model and rejects changed content', async () => {
    const { service, agent, state } = setup();
    const conversation = await tenant(() => service.create());
    await tenant(() => service.send(conversation.id, requestId, 'Xin chào'));
    expect(
      await tenant(() => service.send(conversation.id, requestId, 'Xin chào')),
    ).toMatchObject({ status: 'completed' });
    await expect(
      tenant(() => service.send(conversation.id, requestId, 'Nội dung khác')),
    ).rejects.toMatchObject({ status: 409 });
    expect(agent.run).toHaveBeenCalledTimes(1);
    expect(state.messages).toHaveLength(2);
  });

  it('enforces one active turn across conversations and permits polling the same request', async () => {
    const { service, agent, tx } = setup();
    const first = await tenant(() => service.create());
    const second = await tenant(() => service.create());
    const result = deferred<any>();
    const started = deferred<void>();
    agent.run.mockImplementation(async () => {
      started.resolve();
      return result.promise;
    });
    const pending = tenant(() =>
      service.send(first.id, requestId, 'Đang xử lý'),
    );
    await started.promise;
    expect(
      await tenant(() => service.send(first.id, requestId, 'Đang xử lý')),
    ).toMatchObject({ status: 'processing' });
    await expect(
      tenant(() => service.send(second.id, nextRequestId, 'Tin mới')),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      tenant(() => service.send(first.id, nextRequestId, 'Tin mới')),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      tx.$queryRaw.mock.calls.some((call: any[]) => call.includes(accountId)),
    ).toBe(true);
    result.resolve({ content: 'Đã nhận yêu cầu' });
    await pending;
    expect(agent.run).toHaveBeenCalledTimes(1);
  });

  it('does not call the provider or persist a user message when the lease claim fails', async () => {
    const { service, agent, tx, state } = setup();
    const conversation = await tenant(() => service.create());
    tx.aiConversation.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      tenant(() => service.send(conversation.id, requestId, 'Xin chào')),
    ).rejects.toMatchObject({ status: 409 });
    expect(state.messages).toHaveLength(0);
    expect(agent.run).not.toHaveBeenCalled();
  });

  it('expires an abandoned turn on read and never automatically replays its request', async () => {
    jest.useFakeTimers();
    const { service, agent, state } = setup();
    const conversation = await tenant(() => service.create());
    const abandoned = deferred<any>();
    const started = deferred<void>();
    agent.run.mockImplementation(async () => {
      started.resolve();
      return abandoned.promise;
    });
    const pending = tenant(() =>
      service.send(conversation.id, requestId, 'Yêu cầu cũ'),
    );
    await started.promise;
    jest.setSystemTime(Date.now() + 60_001);
    const detail = await tenant(() => service.get(conversation.id));
    expect(detail.messages[0].status).toBe('failed');
    expect(state.conversations[0].activeTurnId).toBeNull();
    expect(
      await tenant(() =>
        service.send(conversation.id, requestId, 'Yêu cầu cũ'),
      ),
    ).toMatchObject({ status: 'failed' });
    abandoned.resolve({ content: 'Kết quả đến muộn', prepared });
    expect(await pending).toMatchObject({ status: 'failed' });
    expect(state.actions).toHaveLength(0);
    expect(
      state.messages.filter((message) => message.role === 'assistant'),
    ).toHaveLength(0);
    expect(agent.run).toHaveBeenCalledTimes(1);
  });

  it('discards late model output without clearing or modifying a later turn', async () => {
    jest.useFakeTimers();
    const { service, agent, state, limits } = setup();
    const conversation = await tenant(() => service.create());
    const old = deferred<any>();
    const oldStarted = deferred<void>();
    agent.run.mockImplementationOnce(async () => {
      oldStarted.resolve();
      return old.promise;
    });
    const oldPending = tenant(() =>
      service.send(conversation.id, requestId, 'Lượt cũ'),
    );
    await oldStarted.promise;
    jest.setSystemTime(Date.now() + 60_001);
    // Simulate another gateway process acquiring its own process-local limiter.
    const otherService = new AiConversationsService(
      (service as any).prisma,
      (service as any).actions,
      agent as any,
      new AiLimits(),
    );
    agent.run.mockResolvedValueOnce({ content: 'Lượt mới hoàn tất' });
    await tenant(() =>
      otherService.send(conversation.id, nextRequestId, 'Lượt mới'),
    );
    old.resolve({ content: 'Không được lưu', prepared });
    await oldPending;
    expect(state.actions).toHaveLength(0);
    expect(
      state.messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.content),
    ).toEqual(['Lượt mới hoàn tất']);
    expect(
      state.messages.find((message) => message.requestId === requestId).status,
    ).toBe('failed');
    expect(
      state.messages.find((message) => message.requestId === nextRequestId)
        .status,
    ).toBe('completed');
    expect(() => limits.acquire(accountId)()).not.toThrow();
  });

  it('checks lease expiry at completion even if nobody has read or reclaimed it', async () => {
    jest.useFakeTimers();
    const { service, agent, state } = setup();
    const conversation = await tenant(() => service.create());
    agent.run.mockImplementation(async () => {
      jest.setSystemTime(Date.now() + 60_001);
      return { content: 'Hết hạn', prepared };
    });
    expect(
      await tenant(() => service.send(conversation.id, requestId, 'Khóa SIM')),
    ).toMatchObject({ status: 'failed' });
    expect(state.actions).toHaveLength(0);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].status).toBe('failed');
    expect(state.conversations[0].activeTurnId).toBeNull();
  });

  it('persists a safe failure and releases the lease and process limit after a provider error', async () => {
    const { service, agent, state } = setup();
    const conversation = await tenant(() => service.create());
    agent.run.mockRejectedValueOnce(
      new Error('sk-sensitive-key phone=0123456789'),
    );
    expect(
      await tenant(() => service.send(conversation.id, requestId, 'Xin chào')),
    ).toMatchObject({ status: 'failed' });
    expect(state.messages[0].status).toBe('failed');
    expect(state.messages[1].content).toMatch(/thử lại/i);
    expect(JSON.stringify(state.messages)).not.toContain('sensitive');
    expect(state.conversations[0].activeTurnId).toBeNull();
    await expect(
      tenant(() => service.send(conversation.id, nextRequestId, 'Thử lại')),
    ).resolves.toMatchObject({ status: 'completed' });
  });

  it('clears a claimed lease if rate or configuration checks reject the request', async () => {
    const { service, limits, state, agent } = setup();
    const conversation = await tenant(() => service.create());
    jest.spyOn(limits, 'acquire').mockImplementationOnce(() => {
      throw new HttpException('secret', 429);
    });
    await expect(
      tenant(() => service.send(conversation.id, requestId, 'Xin chào')),
    ).rejects.toMatchObject({ status: 429 });
    expect(state.messages[0].status).toBe('failed');
    expect(state.conversations[0].activeTurnId).toBeNull();
    agent.run.mockRejectedValueOnce(
      new HttpException('server configuration secret', 503),
    );
    await expect(
      tenant(() => service.send(conversation.id, nextRequestId, 'Thử lại')),
    ).rejects.toMatchObject({ status: 503 });
    expect(JSON.stringify(state.messages)).not.toContain('secret');
    expect(state.conversations[0].activeTurnId).toBeNull();
  });

  it('returns the latest message page in chronological order and bounds the action cards', async () => {
    const { service, prisma, state } = setup();
    const conversation = await tenant(() => service.create());
    for (let index = 0; index < 60; index++) {
      await prisma.aiMessage.create({
        data: {
          accountId,
          conversationId: conversation.id,
          requestId: String(index),
          role: 'assistant',
          status: 'completed',
          content: String(index),
          createdAt: new Date(index * 1000),
        },
      });
    }
    const latest = await tenant(() => service.get(conversation.id));
    expect(latest.messages).toHaveLength(50);
    expect(latest.messages[0].content).toBe('10');
    expect(latest.messages[49].content).toBe('59');
    expect(latest.total).toBe(60);
    const earlier = await tenant(() => service.get(conversation.id, 2));
    expect(earlier.messages.map((message: any) => message.content)).toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
    ]);
    expect(state.messages).toHaveLength(60);
  });

  it('paginates conversation summaries and expires abandoned processing messages on listing', async () => {
    jest.useFakeTimers();
    const { service, prisma, state, agent } = setup();
    for (let index = 0; index < 3; index++) {
      await prisma.aiConversation.create({
        data: {
          accountId,
          title: `Hội thoại ${index}`,
          updatedAt: new Date(index * 1000),
        },
      });
    }
    const abandoned = state.conversations[0];
    Object.assign(abandoned, {
      activeTurnId: requestId,
      leaseExpiresAt: new Date(0),
    });
    await prisma.aiMessage.create({
      data: {
        accountId,
        conversationId: abandoned.id,
        requestId,
        role: 'user',
        status: 'processing',
        content: 'Bị gián đoạn',
      },
    });
    const listed = await tenant(() => service.list(2, 2));
    expect(listed).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(listed.data).toHaveLength(1);
    expect(state.messages[0].status).toBe('failed');
    expect(abandoned.activeTurnId).toBeNull();
    expect(agent.run).not.toHaveBeenCalled();
  });

  it('feeds only 24 recent completed user or assistant messages plus the current bounded user input', async () => {
    const { service, prisma, agent } = setup();
    const conversation = await tenant(() => service.create());
    for (let index = 0; index < 30; index++) {
      await prisma.aiMessage.create({
        data: {
          accountId,
          conversationId: conversation.id,
          requestId: String(index),
          role: index % 2 ? 'assistant' : 'user',
          status: 'completed',
          content: `${index}:` + 'a'.repeat(6100),
          createdAt: new Date(index * 1000),
        },
      });
    }
    await prisma.aiMessage.create({
      data: {
        accountId,
        conversationId: conversation.id,
        requestId: 'failed',
        role: 'user',
        status: 'failed',
        content: 'failed-secret',
      },
    });
    await prisma.aiMessage.create({
      data: {
        accountId,
        conversationId: conversation.id,
        requestId: 'tool',
        role: 'tool',
        status: 'completed',
        content: 'tool-secret',
      },
    });
    await tenant(() => service.send(conversation.id, requestId, 'Tin mới'));
    const history = agent.run.mock.calls[0][0];
    expect(history).toHaveLength(24);
    expect(history[0].content.startsWith('7:')).toBe(true);
    expect(history[23]).toEqual({ role: 'user', content: 'Tin mới' });
    expect(
      history.every((message: any) => message.content.length <= 6000),
    ).toBe(true);
    expect(JSON.stringify(history)).not.toContain('secret');
  });
});
