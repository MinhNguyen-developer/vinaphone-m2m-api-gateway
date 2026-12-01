import { EventEmitter } from 'node:events';
import { BadGatewayException, ConflictException } from '@nestjs/common';
import { streamAiTurn, isAiDebugEnvironment } from './ai-stream';
import type { Response } from 'express';
import { deferred } from './ai-conversations.test-utils';

class Client extends EventEmitter {
  frames: string[] = [];
  headers: Record<string, string> = {};
  writableLength = 0;
  destroyed = false;
  writableEnded = false;
  setHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  flushHeaders() {}
  write(frame: string) {
    this.frames.push(frame);
    return true;
  }
  end() {
    this.writableEnded = true;
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  response() {
    return this as unknown as Response;
  }
  events() {
    return this.frames
      .filter((f) => f.startsWith('event: turn'))
      .map((f) => JSON.parse(f.split('data: ')[1]));
  }
}
const id = '10000000-0000-4000-8000-000000000001',
  requestId = '20000000-0000-4000-8000-000000000002';
describe('bounded authenticated-turn SSE transport', () => {
  it.each([
    ['development', true],
    ['local', true],
    ['staging', true],
    ['production', false],
    ['preview', false],
    ['', false],
  ])('gates trace for %s', (env, allowed) => {
    expect(isAiDebugEnvironment(env as string)).toBe(allowed);
  });
  it('filters production activities, keeps public text and sends terminal only after durable completion', async () => {
    const client = new Client(),
      finish = deferred<void>(),
      started = deferred<void>();
    const pending = streamAiTurn(
      client.response(),
      id,
      requestId,
      false,
      async (emit) => {
        emit({ type: 'accepted' });
        emit({
          type: 'activity',
          id: 'tool',
          name: 'search_resources',
          phase: 'start',
          label: 'private',
        });
        emit({ type: 'text', text: 'Chào' });
        started.resolve();
        await finish.promise;
        return { status: 'completed' };
      },
    );
    await started.promise;
    expect(client.events().map((e) => e.type)).toEqual([
      'ready',
      'accepted',
      'text',
    ]);
    expect(JSON.stringify(client.frames)).not.toContain('private');
    expect(client.headers['X-Accel-Buffering']).toBe('no');
    finish.resolve();
    await pending;
    expect(client.events().at(-1)).toMatchObject({
      type: 'result',
      status: 'completed',
      conversationId: id,
      requestId,
    });
    expect(client.writableEnded).toBe(true);
    expect(client.listenerCount('close')).toBe(0);
  });
  it('disconnect and backpressure detach output without cancelling the durable work', async () => {
    for (const disconnect of ['close', 'slow']) {
      const client = new Client();
      let saved = false;
      await streamAiTurn(
        client.response(),
        id,
        requestId,
        true,
        async (emit) => {
          emit({ type: 'accepted' });
          if (disconnect === 'close') client.destroy();
          else client.writableLength = 65536;
          emit({ type: 'text', text: 'never buffered' });
          saved = true;
          return { status: 'completed' };
        },
      );
      expect(saved).toBe(true);
      expect(JSON.stringify(client.frames)).not.toContain('never buffered');
      expect(client.listenerCount('close')).toBe(0);
      expect(client.destroyed).toBe(true);
    }
  });
  it('sends real activity on staging but sanitizes infrastructure failures', async () => {
    const client = new Client();
    await streamAiTurn(client.response(), id, requestId, true, async (emit) => {
      emit({
        type: 'activity',
        id: 'tool',
        name: 'prepare_action',
        phase: 'start',
        label: 'Chuẩn bị đề xuất',
      });
      throw new BadGatewayException('sk-secret');
    });
    expect(client.events().some((e) => e.type === 'activity')).toBe(true);
    expect(client.events().at(-1)).toMatchObject({
      type: 'error',
      status: 502,
    });
    expect(JSON.stringify(client.frames)).not.toContain('sk-secret');
    const conflict = new Client();
    await streamAiTurn(conflict.response(), id, requestId, false, async () => {
      throw new ConflictException('Đang xử lý');
    });
    expect(conflict.events().at(-1)).toMatchObject({
      type: 'error',
      status: 409,
      message: 'Đang xử lý',
    });
  });
});
