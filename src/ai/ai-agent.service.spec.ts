import { AiAgentService } from './ai-agent.service';
import { ConfigService } from '@nestjs/config';
import { AIMessageChunk } from '@langchain/core/messages';
const prepared: any = {
  command: { operation: 'set_sim_status' },
  snapshot: 'safe',
  preview: { title: 'Đổi trạng thái', total: 1, rows: [{ imsi: 'private' }] },
};
function setup(configured = true) {
  const domain: any = {
    prepare: jest.fn().mockResolvedValue(prepared),
    search: jest.fn().mockResolvedValue({ data: [] }),
  };
  const config: any = {
    get: (key: string) =>
      configured ? (key === 'ai.apiKey' ? 'key' : 'test-model') : '',
  };
  const service = new AiAgentService(domain, config as ConfigService);
  const model: any = { invoke: jest.fn() };
  model.stream = async function* (messages: unknown, options: unknown) {
    yield new AIMessageChunk({
      ...(await model.invoke(messages, options)),
      response_metadata: { status: 'completed' },
    });
  };
  jest.spyOn(service as any, 'createModel').mockResolvedValue(model);
  return { service, domain, model };
}
describe('AI model is proposal-only', () => {
  it('requires server configuration before any model call', async () => {
    const { service, model } = setup(false);
    await expect(service.run([])).rejects.toMatchObject({ status: 503 });
    expect(model.invoke).not.toHaveBeenCalled();
  });
  it('returns a stored-preview candidate without exposing execution tools', async () => {
    const { service, domain, model } = setup();
    model.invoke
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [
          {
            id: '1',
            name: 'prepare_action',
            args: {
              command: {
                operation: 'set_sim_status',
                identifiers: ['0123'],
                status: 5,
              },
            },
          },
        ],
      })
      .mockResolvedValueOnce({ content: 'Đã sửa!' });
    const result = await service.run(
      [{ role: 'user', content: 'Khóa SIM 0123' }],
      {
        conversationId: '10000000-0000-4000-8000-000000000001',
        userText: 'Khóa SIM 0123',
        bindings: [],
      },
    );
    expect(result.prepared).toEqual(prepared);
    expect(result.content).not.toContain('Đã sửa!');
    expect(domain.prepare).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(model.invoke.mock.calls[1][0])).not.toContain(
      'private',
    );
  });
  it('rejects an invented execute tool and bounds repeated tool calls', async () => {
    const { service, domain, model } = setup();
    model.invoke.mockResolvedValue({
      content: '',
      tool_calls: [{ id: 'x', name: 'execute_action', args: {} }],
    });
    await expect(service.run([])).rejects.toThrow();
    expect(domain.prepare).not.toHaveBeenCalled();
    expect(model.invoke.mock.calls.length).toBeLessThanOrEqual(6);
  });
  it('reads standard LangChain text blocks without exposing reasoning blocks', async () => {
    const { service, model } = setup();
    model.invoke.mockResolvedValue({
      content: [
        { type: 'reasoning', text: 'internal' },
        { type: 'text', text: 'Bạn muốn xuất cột nào?' },
      ],
    });
    const result = await service.run([]);
    expect(result.content).toBe('Bạn muốn xuất cột nào?');
  });
  it('returns column options without implicitly selecting export columns', async () => {
    const { service, model } = setup();
    model.invoke
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [{ id: 'x', name: 'export_columns', args: {} }],
      })
      .mockResolvedValueOnce({ content: 'Bạn muốn xuất các cột nào?' });
    const result = await service.run([]);
    expect(result.exportColumns?.some((c) => c.key === 'phone')).toBe(true);
    expect(result.prepared).toBeUndefined();
  });
});
