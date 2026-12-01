import { randomUUID } from 'node:crypto';
import { AiConversationsService } from './ai-conversations.service';
import { AiLimits } from './ai-limits';
import { conversationStore } from './ai-conversations.test-utils';
import { runWithTenant } from '../prisma/tenant-context';
const account = randomUUID(),
  other = randomUUID();
const tenant = <T>(work: () => T) =>
  runWithTenant(account, async () => await work());
function descriptor() {
  const id = randomUUID();
  return {
    version: 1,
    id,
    input: { kind: 'search', resource: 'sims' },
    context: { userText: 'Liệt kê SIM', bindings: [] },
    initial: {
      id,
      title: 'SIM',
      description: 'Tất cả',
      readAt: new Date().toISOString(),
      total: 31,
      notices: [],
      summary: [],
    },
  };
}
function setup() {
  const store = conversationStore();
  const agent = {
    run: jest.fn().mockResolvedValue({
      content: 'Kết quả',
      queries: [descriptor()],
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
    resume: jest.fn(),
  };
  const query = {
    read: jest.fn(async (stored, page, pageSize) => ({
      ...stored.initial,
      version: 1,
      page,
      pageSize,
      rows: [{ id: 'row', phone: '0912345678' }],
      columns: [],
    })),
  };
  const resolver = {
    verifyChoice: jest.fn(async (view, candidateId) => ({
      slot: view.slot,
      resource: view.resource,
      requested: view.requested,
      id: candidateId,
      label: view.candidates.find((c) => c.id === candidateId).label,
    })),
  };
  const service = new (AiConversationsService as any)(
    store.prisma,
    { toView: jest.fn(), create: jest.fn() },
    agent,
    new AiLimits(),
    query,
    resolver,
  );
  return { ...store, agent, query, resolver, service };
}
describe('durable AI reads and explicit selection', () => {
  it('persists descriptors, exposes summaries only, and pages after retry without model/activity changes', async () => {
    const f = setup(),
      c = await tenant(() => f.service.create()),
      requestId = randomUUID();
    await tenant(() => f.service.send(c.id, requestId, 'Liệt kê SIM'));
    await tenant(() => f.service.send(c.id, requestId, 'Liệt kê SIM'));
    const detail: any = await tenant(() => f.service.get(c.id));
    const assistant = detail.messages.find((m) => m.role === 'assistant');
    expect(assistant.queryResults).toEqual([
      expect.objectContaining({ total: 31 }),
    ]);
    expect(JSON.stringify(assistant)).not.toContain('userText');
    const activity = f.state.conversations[0].lastActivityAt;
    const result = await tenant(() =>
      f.service.readResult(
        c.id,
        assistant.id,
        assistant.queryResults[0].id,
        2,
        20,
      ),
    );
    expect(result).toMatchObject({
      page: 2,
      total: 31,
      rows: [{ id: 'row', phone: '0912345678' }],
    });
    expect(f.state.conversations[0].lastActivityAt).toEqual(activity);
    expect(f.agent.run).toHaveBeenCalledTimes(1);
    await expect(
      runWithTenant(other, () =>
        f.service.readResult(c.id, assistant.id, assistant.queryResults[0].id),
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      tenant(() =>
        f.service.readResult(c.id, randomUUID(), assistant.queryResults[0].id),
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      tenant(() => f.service.readResult(c.id, assistant.id, randomUUID())),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.agent.run.mock.calls[0][1]).toMatchObject({
      userText: 'Liệt kê SIM',
      bindings: [],
    });
  });
  it.each(['count', 'bytes'])(
    'refuses over-budget %s payload and saves no result',
    async (kind) => {
      const f = setup(),
        c = await tenant(() => f.service.create());
      const d = descriptor();
      f.agent.run.mockResolvedValue({
        content: 'bad',
        queries:
          kind === 'count'
            ? Array.from({ length: 9 }, descriptor)
            : Array.from({ length: 7 }, () => ({
                ...d,
                context: { userText: 'x'.repeat(12000), bindings: [] },
              })),
        usage: { inputTokens: 0, outputTokens: 0 },
      });
      expect(
        await tenant(() => f.service.send(c.id, randomUUID(), 'X')),
      ).toMatchObject({ status: 'failed' });
      expect(
        f.state.messages
          .filter((m) => m.role === 'assistant')
          .every((m) => !m.payload?.queries),
      ).toBe(true);
    },
  );
  it('consumes a choice once, canonicalizes content, recovers concurrent/lost-response retries with new IDs', async () => {
    const f = setup(),
      c = await tenant(() => f.service.create()),
      candidateId = randomUUID();
    const resolution = {
      version: 1,
      id: randomUUID(),
      resource: 'groups',
      requested: 'VN37',
      slot: 'query',
      candidates: [
        { id: candidateId, label: 'VN38', simCount: 1 },
        { id: randomUUID(), label: 'VN39', simCount: 2 },
      ],
      notices: [],
      status: 'pending',
      intent: {
        type: 'query',
        input: { kind: 'search', resource: 'groups', query: 'VN37' },
      },
      context: { userText: 'Tìm VN37', bindings: [] },
    };
    f.agent.run.mockResolvedValue({
      content: 'Chọn nhóm',
      resolution,
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    await tenant(() => f.service.send(c.id, randomUUID(), 'Tìm VN37'));
    const source = f.state.messages.find((m) => m.role === 'assistant');
    const selection = {
      sourceMessageId: source.id,
      resolutionId: resolution.id,
      candidateId,
    };
    f.agent.resume.mockResolvedValue({
      content: 'Tiếp tục',
      queries: [descriptor()],
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    const requestId = randomUUID();
    const results = await Promise.all([
      tenant(() =>
        f.service.send(
          c.id,
          requestId,
          'arbitrary',
          undefined,
          undefined,
          selection,
        ),
      ),
      tenant(() =>
        f.service.send(
          c.id,
          randomUUID(),
          'different',
          undefined,
          undefined,
          selection,
        ),
      ),
    ]);
    expect(results.every((r) => r.requestId === requestId)).toBe(true);
    expect(f.agent.run).toHaveBeenCalledTimes(1);
    expect(f.agent.resume).toHaveBeenCalledTimes(1);
    const saved = f.state.messages.find(
      (m) => m.role === 'user' && m.requestId === requestId,
    );
    expect(saved.content).toContain('VN38');
    expect(saved.content).not.toContain('arbitrary');
    await expect(
      tenant(() =>
        f.service.send(c.id, randomUUID(), 'X', undefined, undefined, {
          ...selection,
          candidateId: resolution.candidates[1].id,
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    const view: any = await tenant(() => f.service.get(c.id));
    const publicResolution = view.messages.find(
      (m) => m.id === source.id,
    ).resolution;
    expect(publicResolution).toMatchObject({
      status: 'selected',
      selectedId: candidateId,
    });
    expect(publicResolution.intent).toBeUndefined();
    expect(publicResolution.selection).toBeUndefined();
    expect(publicResolution.context).toBeUndefined();
  });
});

describe('read payload validation and expired finishes', () => {
  afterEach(() => jest.useRealTimers());
  it.each([2, 'invalid-input', 'unknown-field'])(
    'rejects invalid saved descriptor %s and keeps the turn failed',
    async (kind) => {
      const f = setup(),
        c = await tenant(() => f.service.create()),
        d: any = descriptor();
      if (kind === 2) d.version = 2;
      else if (kind === 'invalid-input')
        d.input = { kind: 'search', resource: 'accounts' };
      else
        d.context.bindings = [
          {
            slot: 'query',
            resource: 'groups',
            requested: 'A',
            id: randomUUID(),
            label: 'A',
            forged: true,
          },
        ];
      f.agent.run.mockResolvedValue({
        content: 'X',
        queries: [d],
        usage: { inputTokens: 0, outputTokens: 0 },
      });
      expect(
        await tenant(() => f.service.send(c.id, randomUUID(), 'X')),
      ).toMatchObject({ status: 'failed' });
      expect(
        (await tenant(() => f.service.get(c.id))).messages.every(
          (m) => !m.queryResults,
        ),
      ).toBe(true);
    },
  );
  it('discards query descriptors when the original lease expired before finish', async () => {
    jest.useFakeTimers();
    const f = setup(),
      c = await tenant(() => f.service.create());
    f.agent.run.mockImplementation(async () => {
      jest.setSystemTime(Date.now() + 60001);
      return {
        content: 'late',
        queries: [descriptor()],
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    });
    expect(
      await tenant(() => f.service.send(c.id, randomUUID(), 'X')),
    ).toMatchObject({ status: 'failed' });
    expect(f.state.messages).toHaveLength(1);
    expect(f.state.messages[0].status).toBe('failed');
  });
});
