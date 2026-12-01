import { isMonthOnlyReply } from './ai-query-month';
import { deferred } from './ai-conversations.test-utils';
import { randomUUID } from 'node:crypto';
import { AIMessageChunk } from '@langchain/core/messages';
import { AiAgentService } from './ai-agent.service';
import {
  AiResolutionRequired,
  AiResourceResolverService,
} from './ai-resource-resolver.service';
import { AiDomainService } from './ai-domain.service';
import { runWithTenant } from '../prisma/tenant-context';
function setup() {
  const id = randomUUID();
  const stored = {
    version: 1,
    id,
    input: { kind: 'search', resource: 'sims' },
    context: { userText: 'SIM', bindings: [] },
    initial: {
      id,
      title: 'SIM',
      description: 'All',
      readAt: new Date().toISOString(),
      total: 40,
      notices: ['authoritative'],
      summary: [{ key: 'matched', label: 'SIM', value: 40 }],
    },
  };
  const query = {
    execute: jest.fn().mockResolvedValue({
      stored,
      result: {
        ...stored.initial,
        version: 1,
        columns: [],
        page: 1,
        pageSize: 20,
        rows: Array.from({ length: 20 }, (_, n) => ({
          id: String(n),
          phone: `private-${n}`,
        })),
      },
    }),
  };
  const domain = {
    prepare: jest.fn().mockResolvedValue({
      command: { operation: 'delete_group' },
      preview: { total: 1, title: 'Delete' },
      snapshot: 'x',
    }),
  };
  const service = new (AiAgentService as any)(
    domain,
    { get: () => 'test' },
    query,
  );
  const invoke = jest.fn();
  const model = {
    stream: async function* (messages: unknown) {
      yield new AIMessageChunk({
        ...(await invoke(messages)),
        response_metadata: { status: 'completed' },
      });
    },
  };
  jest.spyOn(service, 'createModel').mockResolvedValue(model);
  return { service, query, domain, invoke, stored };
}
const context = {
  conversationId: randomUUID(),
  userText: 'Tìm SIM',
  bindings: [],
};
const tool = (name: string, args: unknown) => ({
  content: '',
  tool_calls: [{ id: 't', name, args }],
});
describe('query tools and terminal clarification', () => {
  it('cannot prepare actions without server-owned user text even if model history contains the name', async () => {
    const f = setup();
    f.invoke
      .mockResolvedValueOnce(
        tool('prepare_action', {
          command: { operation: 'delete_group', target: 'VN38' },
        }),
      )
      .mockResolvedValue({ content: 'Hãy nêu lại tên nhóm' });
    const result = await f.service.run([{ role: 'user', content: 'Xóa VN38' }]);
    expect(result.prepared).toBeUndefined();
    expect(f.domain.prepare).not.toHaveBeenCalled();
  });
  it('does not let one independent query pollute a later query target slot', async () => {
    const f = setup();
    Object.assign(f.service, {
      resolver: {
        resolve: jest.fn(async (resource, target, slot, context) => {
          const previous = context.bindings.find((b) => b.slot === slot);
          if (previous && previous.requested !== target)
            throw new Error('previous query leaked');
          return {
            resource,
            requested: target,
            slot,
            id: randomUUID(),
            label: target,
          };
        }),
      },
    });
    f.query.execute.mockImplementation(async (input, context) => {
      const id = randomUUID();
      return {
        stored: {
          ...f.stored,
          id,
          input,
          context,
          initial: { ...f.stored.initial, id },
        },
        result: { ...f.stored.initial, id, rows: [] },
      } as any;
    });
    f.invoke
      .mockResolvedValueOnce(
        tool('search_resources', {
          resource: 'sims',
          filters: { groups: ['A'] },
        }),
      )
      .mockResolvedValueOnce(
        tool('search_resources', {
          resource: 'sims',
          filters: { groups: ['B'] },
        }),
      )
      .mockResolvedValue({ content: 'Kết quả' });
    expect(
      (
        await f.service.run([], {
          ...context,
          userText: 'SIM nhóm A và SIM nhóm B',
          bindings: [],
        })
      ).queries,
    ).toHaveLength(2);
  });
  it('keeps authoritative totals but exposes at most five sample rows to model', async () => {
    const f = setup();
    f.invoke
      .mockResolvedValueOnce(
        tool('search_resources', {
          resource: 'sims',
          filters: { statuses: [2] },
          page: 2,
          pageSize: 50,
        }),
      )
      .mockResolvedValue({ content: '40 SIM' });
    const result = await f.service.run([], context);
    expect(result.queries).toHaveLength(1);
    const transcript = JSON.stringify(f.invoke.mock.calls[1][0]);
    expect(transcript).toContain('private-4');
    expect(transcript).not.toContain('private-5');
    expect(transcript).toContain('authoritative');
    expect(f.query.execute).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'search', filters: { statuses: [2] } }),
      { userText: 'Tìm SIM', bindings: [] },
      2,
      50,
    );
  });
  it('asks for an explicit month without running a monthly query', async () => {
    const f = setup();
    f.invoke
      .mockResolvedValueOnce(
        tool('query_statistics', { resource: 'sims', metric: 'monthlyUsage' }),
      )
      .mockResolvedValue({ content: 'Bạn chọn tháng nào?' });
    const result = await f.service.run([], context);
    expect(result.content).toMatch(/tháng/);
    expect(f.query.execute).not.toHaveBeenCalled();
    expect(result.queries).toBeUndefined();
  });
  it.each([
    ['Thống kê dung lượng', '2026-11'],
    ['Dung lượng từ tháng 10 đến tháng 11 năm 2026', '2026-11'],
    ['Dung lượng tháng 11/2026 và tháng 12', '2026-11'],
    ['Dung lượng tháng 11/2026 đến 12', '2026-11'],
    ['Dung lượng 2026-11/12', '2026-11'],
    ['Dung lượng 11,12/2026', '2026-12'],
    ['Dung lượng trạng thái 2; 11,12/2026', '2026-12'],
    ['Dung lượng trạng thái 2, 11,12/2026', '2026-12'],
    ['Dung lượng trạng thái 2, từ tháng 10 đến tháng 11 năm 2026', '2026-11'],
    ['Dung lượng tháng 11 năm 2026', '2026-12'],
    ['Dung lượng tháng 11', '2026-11'],
    ['Dung lượng 2026-11 và 2026-12', '2026-11'],
    ['Dung lượng tháng này', '2026-11'],
    ['Dung lượng tháng trước', '2026-12'],
  ])(
    'does not run model-invented or mismatched month for %s',
    async (userText, month) => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-11-30T17:00:00Z'));
      try {
        const f = setup();
        f.invoke
          .mockResolvedValueOnce(
            tool('query_statistics', {
              resource: 'sims',
              metric: 'monthlyUsage',
              month,
            }),
          )
          .mockResolvedValue({ content: 'Chọn tháng' });
        const result = await f.service.run([], { ...context, userText });
        expect(result.content).toMatch(/tháng/);
        expect(result.queries).toBeUndefined();
        expect(f.query.execute).not.toHaveBeenCalled();
        expect(f.invoke).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    },
  );
  it.each([
    ['Dung lượng 2026-11', '2026-11'],
    ['Dung lượng 11/2026', '2026-11'],
    ['Dung lượng tháng 11 năm 2026', '2026-11'],
    ['Thống kê dung lượng trạng thái 2, 2026-11', '2026-11'],
    ['Thống kê dung lượng status 2, 2026-11', '2026-11'],
    ['Thống kê dung lượng trạng thái 2, tháng 2026-11', '2026-11'],
    ['Thống kê dung lượng trạng thái 2 và 3, 2026-11', '2026-11'],
    ['Thống kê dung lượng số lượng 2, 2026-11', '2026-11'],
    ['Thống kê dung lượng số SIM 8, tháng 2026-11', '2026-11'],
    ['Thống kê dung lượng MB 5, 2026-11', '2026-11'],
    ['Thống kê dung lượng usedMB 5, 2026-11', '2026-11'],
    ['Thống kê dung lượng top 5, tháng 2026-11', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 nhóm VN37-8', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 từ 5 đến 10 MB', '2026-11'],
    ['Dung lượng tháng 2026-11 nhóm VN38', '2026-11'],
    ['Dung lượng tháng2026-11 nhóm VN38', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 và 5 MB', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 và 5 đến 10 MB', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 trạng thái 1-2', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 SIM 0912345678', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 và 8 SIM', '2026-11'],
    ['Dung lượng tháng 11 năm 2026 ngày 2026-11-01', '2026-11'],
    ['Dung lượng tháng này', '2026-12'],
    ['Dung lượng tháng hiện tại', '2026-12'],
    ['Dung lượng tháng trước', '2026-11'],
    ['Dung lượng tháng vừa rồi', '2026-11'],
  ])(
    'accepts explicit or Vietnam-relative month for %s',
    async (userText, month) => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-11-30T17:00:00Z'));
      try {
        const f = setup();
        f.invoke
          .mockResolvedValueOnce(
            tool('query_statistics', {
              resource: 'sims',
              metric: 'monthlyUsage',
              month,
            }),
          )
          .mockResolvedValue({ content: 'Kết quả' });
        expect(
          (await f.service.run([], { ...context, userText })).queries,
        ).toHaveLength(1);
        expect(f.query.execute.mock.calls[0][0].month).toBe(month);
      } finally {
        jest.useRealTimers();
      }
    },
  );
  it('resumes a verified frozen month after a calendar rollover without reparsing relative text', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    try {
      const f = setup();
      const resolution: any = {
        intent: {
          type: 'query',
          input: {
            kind: 'statistics',
            resource: 'sims',
            metric: 'monthlyUsage',
            month: '2026-12',
          },
        },
        context: { userText: 'Dung lượng tháng này trong VN37', bindings: [] },
      };
      expect(
        (
          await f.service.resume(resolution, {
            ...context,
            ...resolution.context,
          })
        ).queries,
      ).toHaveLength(1);
      expect(f.query.execute.mock.calls[0][0].month).toBe('2026-12');
      expect(f.invoke).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
  it('freezes an unresolved query and immediately stops other tool calls', async () => {
    const f = setup();
    const view = {
      id: randomUUID(),
      resource: 'groups',
      requested: 'VN37',
      slot: 'query',
      status: 'pending',
      candidates: [{ id: randomUUID(), label: 'VN38', simCount: 1 }],
      notices: [],
    };
    f.query.execute.mockRejectedValue(new AiResolutionRequired(view as any));
    f.invoke.mockResolvedValue({
      content: '',
      tool_calls: [
        ...tool('search_resources', { resource: 'groups', query: 'VN37' })
          .tool_calls,
        ...tool('prepare_action', {
          command: { operation: 'delete_group', target: 'VN38' },
        }).tool_calls,
      ],
    });
    const result = await f.service.run([], {
      ...context,
      userText: 'Tìm VN37',
    });
    expect(result.resolution).toMatchObject({
      version: 1,
      intent: {
        type: 'query',
        input: { kind: 'search', resource: 'groups', query: 'VN37' },
      },
      context: { userText: 'Tìm VN37', bindings: [] },
    });
    expect(result.prepared).toBeUndefined();
    expect(f.domain.prepare).not.toHaveBeenCalled();
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });
  it.each(['VN38', '22222222-2222-4222-8222-222222222222'])(
    'rejects model invented target %s when server text names VN37',
    async (target) => {
      const f = setup(),
        db: any = {
          $transaction: async (work) => work(db),
          $executeRaw: jest.fn().mockResolvedValue(0),
          $queryRaw: jest.fn(),
        };
      const resolver = new AiResourceResolverService(db);
      const domain = new (AiDomainService as any)(db, {}, {}, {}, resolver);
      f.service.domain = domain;
      f.invoke
        .mockResolvedValueOnce(
          tool('prepare_action', {
            command: { operation: 'delete_group', target },
          }),
        )
        .mockResolvedValue({ content: 'Hãy chọn nhóm rõ ràng' });
      const result = await runWithTenant(randomUUID(), () =>
        f.service.run([], { ...context, userText: 'Xóa VN37' }),
      );
      expect(result.prepared).toBeUndefined();
      expect(db.$queryRaw).not.toHaveBeenCalled();
    },
  );
});

it.each(['VN37-8', 'VN37.8'])(
  'does not prepare a punctuation-truncated catalog name from %s',
  async (rawName) => {
    const f = setup(),
      db: any = {
        $executeRaw: jest.fn().mockResolvedValue(0),
        $transaction: async (work) => work(db),
        $queryRaw: jest
          .fn()
          .mockResolvedValue([
            { id: randomUUID(), label: 'VN37', simCount: 1 },
          ]),
        group: { findUnique: jest.fn() },
      };
    const resolver = new AiResourceResolverService(db);
    Object.assign(f.service, {
      domain: new AiDomainService(
        db,
        {} as never,
        {} as never,
        {} as never,
        resolver,
      ),
    });
    f.invoke
      .mockResolvedValueOnce(
        tool('prepare_action', {
          command: { operation: 'delete_group', target: 'VN37' },
        }),
      )
      .mockResolvedValue({ content: 'Hãy nhập đúng tên nhóm' });
    const result = await runWithTenant(randomUUID(), () =>
      f.service.run([], { ...context, userText: `Xóa ${rawName}` }),
    );
    expect(result.prepared).toBeUndefined();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  },
);

describe('preflight deadlines', () => {
  it.each(['run', 'resume'])(
    'stops %s after its turn deadline and schedules no more lookups',
    async (mode) => {
      jest.useFakeTimers();
      const f = setup(),
        first = deferred<any>(),
        started = deferred<void>();
      const binding = {
        resource: 'groups',
        requested: 'A',
        slot: 'filters.groups.0',
        id: randomUUID(),
        label: 'A',
      };
      const resolver = {
        resolve: jest.fn(async () => {
          started.resolve();
          return await first.promise;
        }),
      };
      Object.assign(f.service, { resolver });
      const input = {
        kind: 'search',
        resource: 'sims',
        filters: { groups: ['A', 'B'] },
      };
      f.invoke
        .mockResolvedValueOnce(
          tool('search_resources', {
            resource: 'sims',
            filters: { groups: ['A', 'B'] },
          }),
        )
        .mockResolvedValue({ content: 'Kết quả' });
      let failed: unknown;
      const pending = (
        mode === 'run'
          ? f.service.run([], { ...context, userText: 'Nhóm A và B' })
          : f.service.resume(
              {
                intent: { type: 'query', input },
                context: { userText: 'Nhóm A và B', bindings: [] },
              },
              { ...context, userText: 'Nhóm A và B' },
            )
      ).catch((error) => {
        failed = error;
      });
      try {
        await started.promise;
        await jest.advanceTimersByTimeAsync(45000);
        expect(failed).toMatchObject({ status: 502 });
        first.resolve(binding);
        await jest.advanceTimersByTimeAsync(0);
        expect(resolver.resolve).toHaveBeenCalledTimes(1);
        expect(f.query.execute).not.toHaveBeenCalled();
      } finally {
        first.resolve(binding);
        await pending;
        await jest.advanceTimersByTimeAsync(0);
        jest.useRealTimers();
      }
    },
  );
});

it.each(['tháng 2026-11', 'tháng 2026-11.', 'tháng2026-11'])(
  'accepts ISO month-only continuation %s',
  (text) => {
    expect(isMonthOnlyReply(text)).toBe(true);
  },
);
