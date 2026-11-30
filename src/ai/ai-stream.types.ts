export interface AiActivity {
  id: string;
  name:
    | 'model'
    | 'search_resources'
    | 'query_statistics'
    | 'prepare_action'
    | 'export_columns';
  phase: 'start' | 'end';
  label: string;
  status?: 'succeeded' | 'failed';
  elapsedMs?: number;
  count?: number;
}
export type AiAgentEvent =
  | { type: 'text'; text: string }
  | { type: 'reset' }
  | ({ type: 'activity' } & AiActivity);
export type AiStreamEvent =
  | AiAgentEvent
  | { type: 'ready'; debug: boolean }
  | { type: 'accepted' }
  | {
      type: 'result';
      status: 'processing' | 'completed' | 'failed';
      canonicalRequestId?: string;
    }
  | { type: 'error'; status: number; message: string };
export type AiObserver = (event: AiStreamEvent) => void;

/** Observability must never decide whether a durable turn succeeds. */
export function safeObserver(observer?: AiObserver): AiObserver {
  return (event) => {
    try {
      observer?.(event);
    } catch {
      /* disconnected observer */
    }
  };
}
