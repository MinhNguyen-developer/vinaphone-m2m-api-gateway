import type { z } from 'zod';
import type { aiQuerySchema } from './ai-query.schema';
import type { AiCell, AiColumn, AiCommand } from './ai.types';

export type AiQueryInput = z.infer<typeof aiQuerySchema>;
export type AiQueryFilters = NonNullable<AiQueryInput['filters']>;
export type AiNamedResource = 'groups' | 'sim_codes';
export interface AiTargetBinding {
  slot: string;
  resource: AiNamedResource;
  requested: string;
  id: string;
  label: string;
}
/** Constructed only from the current user message and server-verified choices. */
export interface AiLookupContext {
  userText: string;
  bindings: AiTargetBinding[];
}
export interface AiQuerySummary {
  id: string;
  title: string;
  description: string;
  readAt: string;
  total: number;
  notices: string[];
  summary: {
    key: string;
    label: string;
    value: number | null;
    unit?: string;
  }[];
}
export interface AiQueryPage extends AiQuerySummary {
  version: 1;
  columns: AiColumn[];
  rows: Record<string, AiCell>[];
  page: number;
  pageSize: number;
}
export interface AiStoredQuery {
  version: 1;
  id: string;
  input: AiQueryInput;
  context: AiLookupContext;
  initial: AiQuerySummary;
}
export interface AiResolutionView {
  id: string;
  resource: AiNamedResource;
  requested: string;
  slot: string;
  candidates: { id: string; label: string; simCount: number }[];
  notices: string[];
  status: 'pending' | 'selected';
  selectedId?: string;
}
export type AiReadIntent =
  | { type: 'query'; input: AiQueryInput }
  | { type: 'command'; command: AiCommand };
export interface AiStoredResolution extends AiResolutionView {
  version: 1;
  intent: AiReadIntent;
  context: AiLookupContext;
  importId?: string;
  selection?: { candidateId: string; requestId: string };
}
export interface AiResourceSelection {
  sourceMessageId: string;
  resolutionId: string;
  candidateId: string;
}
