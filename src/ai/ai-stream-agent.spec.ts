import { randomUUID } from 'node:crypto';
import { AIMessageChunk } from '@langchain/core/messages';
import { AiAgentService } from './ai-agent.service';
import { deferred } from './ai-conversations.test-utils';

function setup() {
  const id = randomUUID();
  const search = jest.fn().mockResolvedValue({ data: [{ id: 'group' }] });
  const query = {
    execute: jest.fn(async (input, context) => {
      const { data } = await search(input.resource, input.query);
      const initial = {
        id,
        title: 'Groups',
        description: 'TEST',
        readAt: new Date().toISOString(),
        total: data.length,
        notices: [],
        summary: [],
      };
      return {
        stored: { version: 1, id, input, context, initial },
        result: {
          ...initial,
          version: 1,
          columns: [],
          rows: data,
          page: 1,
          pageSize: 20,
        },
      };
    }),
  };
  const domain = {
    search,
    prepare: jest.fn().mockResolvedValue({
      command: { operation: 'remove_group_sims' },
      snapshot: 'snapshot',
      preview: {
        title: 'Gỡ SIM khỏi nhóm',
        total: 2,
        rows: [{ phone: 'private' }],
      },
    }),
  };
  const config = {
    get: (key: string) => ({ 'ai.apiKey': 'key', 'ai.model': 'model' })[key],
  };
  const service = new AiAgentService(
    domain as any,
    config as any,
    query as any,
  );
  const model = {
    invoke: jest.fn().mockResolvedValue({ content: 'buffered' }),
    stream: jest.fn(),
  };
  jest.spyOn(service as any, 'createModel').mockResolvedValue({
    stream: async function* (...args: unknown[]) {
      yield* model.stream(...args);
      yield new AIMessageChunk({
        content: '',
        response_metadata: { status: 'completed' },
      });
    },
  });
  const events: any[] = [];
  const run = () =>
    (service.run as any)(
      [],
      {
        conversationId: randomUUID(),
        userText: 'Gỡ toàn nhóm TEST',
        bindings: [],
      },
      (event: unknown) => events.push(event),
    );
  return { domain, model, events, run };
}

describe('real incremental agent output', () => {
  it('emits public text before the provider finishes, without reasoning', async () => {
    const { model, events, run } = setup();
    const started = deferred<void>(),
      finish = deferred<void>();
    model.stream.mockImplementation(async function* () {
      yield new AIMessageChunk({
        content: [
          { type: 'reasoning', text: 'secret' },
          { type: 'text', text: 'Xin ' },
        ],
      });
      started.resolve();
      await finish.promise;
      yield new AIMessageChunk({ content: [{ type: 'text', text: 'chào' }] });
    });
    const pending = run();
    // Let the old buffered implementation finish too, so this is an assertion failure, not a timeout.
    await Promise.race([started.promise, pending]);
    expect(events.filter((e) => e.type === 'text')).toEqual([
      { type: 'text', text: 'Xin ' },
    ]);
    expect(JSON.stringify(events)).not.toContain('secret');
    finish.resolve();
    expect((await pending).content).toBe('Xin chào');
  });

  it('emits validated search/preview activities and clears tool-round drafts without claiming execution', async () => {
    const { domain, model, events, run } = setup();
    let round = 0;
    model.stream.mockImplementation(async function* () {
      round++;
      if (round === 1) {
        yield new AIMessageChunk({ content: 'Tôi sẽ kiểm tra.' });
        yield new AIMessageChunk({
          content: '',
          tool_calls: [
            {
              id: 'search',
              name: 'search_resources',
              args: { resource: 'groups', query: 'TEST' },
            },
          ],
        });
      } else if (round === 2) {
        yield new AIMessageChunk({
          content: '',
          tool_calls: [
            {
              id: 'prepare',
              name: 'prepare_action',
              args: {
                command: {
                  operation: 'remove_group_sims',
                  target: 'TEST',
                  selection: { type: 'group', target: 'TEST' },
                },
              },
            },
          ],
        });
      } else yield new AIMessageChunk({ content: 'Đã xoá toàn bộ!' });
    });
    const result = await run();
    expect(domain.search).toHaveBeenCalledWith('groups', 'TEST');
    expect(events.some((e) => e.type === 'reset')).toBe(true);
    expect(
      events
        .filter((e) => e.type === 'activity' && e.name !== 'model')
        .map((e) => [e.name, e.phase, e.status, e.count]),
    ).toEqual([
      ['search_resources', 'start', undefined, undefined],
      ['search_resources', 'end', 'succeeded', 1],
      ['prepare_action', 'start', undefined, undefined],
      ['prepare_action', 'end', 'succeeded', 2],
    ]);
    expect(JSON.stringify(events)).not.toContain('private');
    expect(JSON.stringify(events)).not.toContain('Đã xoá');
    expect(result.content).toMatch(/xác nhận/);
    expect(result.prepared).toBeDefined();
  });

  it('does not announce a validated tool start for invalid input or invented tools', async () => {
    const { model, events, run, domain } = setup();
    let round = 0;
    model.stream.mockImplementation(async function* () {
      yield new AIMessageChunk(
        ++round === 1
          ? {
              content: '',
              tool_calls: [
                {
                  id: 'bad',
                  name: 'search_resources',
                  args: { resource: 'accounts', query: 'secret' },
                },
                { id: 'invented', name: 'execute_action', args: {} },
              ],
            }
          : { content: 'Hãy làm rõ yêu cầu.' },
      );
    });
    await run();
    expect(domain.search).not.toHaveBeenCalled();
    expect(
      events.filter(
        (e) =>
          e.type === 'activity' && e.name !== 'model' && e.phase === 'start',
      ),
    ).toEqual([]);
  });
});
