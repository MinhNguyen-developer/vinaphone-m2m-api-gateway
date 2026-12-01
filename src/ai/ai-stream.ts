import { HttpException } from '@nestjs/common';
import type { Response } from 'express';
import type { AiObserver, AiStreamEvent } from './ai-stream.types';

export const isAiDebugEnvironment = (environment: string): boolean =>
  ['development', 'local', 'staging'].includes(environment);

/** A disconnected stream is only a detached observer; the claimed turn keeps its lease. */
export async function streamAiTurn(
  response: Response,
  conversationId: string,
  requestId: string,
  debug: boolean,
  run: (emit: AiObserver) => Promise<{
    status: 'processing' | 'completed' | 'failed';
    requestId?: string;
  }>,
): Promise<void> {
  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  response.setHeader('Cache-Control', 'no-cache, no-transform');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();
  let connected = true;
  const detach = () => {
    connected = false;
    clearInterval(heartbeat);
  };
  const write = (frame: string) => {
    if (!connected || response.destroyed || response.writableEnded) return;
    if (response.writableLength + Buffer.byteLength(frame) > 65536) {
      detach();
      response.destroy();
      return;
    }
    try {
      response.write(frame);
    } catch {
      detach();
    }
  };
  const emit = (event: AiStreamEvent) => {
    if (event.type === 'activity' && !debug) return;
    write(
      `event: turn\ndata: ${JSON.stringify({ conversationId, requestId, ...event })}\n\n`,
    );
  };
  const heartbeat = setInterval(() => write(': ping\n\n'), 10_000);
  heartbeat.unref();
  response.once('close', detach);
  response.once('error', detach);
  try {
    emit({ type: 'ready', debug });
    const result = await run(emit);
    emit({
      type: 'result',
      status: result.status,
      ...(result.requestId && result.requestId !== requestId
        ? { canonicalRequestId: result.requestId }
        : {}),
    });
  } catch (error) {
    const status = error instanceof HttpException ? error.getStatus() : 500;
    emit({
      type: 'error',
      status,
      message:
        status < 500 && error instanceof HttpException
          ? error.message
          : 'Trợ lý hiện chưa thể xử lý yêu cầu. Vui lòng thử lại sau.',
    });
  } finally {
    clearInterval(heartbeat);
    response.off('close', detach);
    response.off('error', detach);
    if (connected && !response.destroyed && !response.writableEnded)
      response.end();
  }
}
