import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { aiCommandSchema } from './ai-command.schema';
import {
  aiLookupContextSchema,
  aiQuerySchema,
  aiResolutionViewSchema,
  aiStoredQuerySchema,
} from './ai-query.schema';
import type { AiResolutionView, AiStoredResolution } from './ai-query.types';
export const aiMonthClarificationSchema = z.strictObject({
  version: z.literal(1),
  sourceMessageId: z.string().uuid(),
});
const resolutionSchema = aiResolutionViewSchema
  .safeExtend({
    version: z.literal(1),
    intent: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('query'), input: aiQuerySchema }),
      z.strictObject({ type: z.literal('command'), command: aiCommandSchema }),
    ]),
    context: aiLookupContextSchema,
    importId: z.string().uuid().optional(),
    selection: z
      .strictObject({
        candidateId: z.string().uuid(),
        requestId: z.string().uuid(),
      })
      .optional(),
  })
  .superRefine((r, ctx) => {
    if (
      r.status === 'selected'
        ? !r.selection ||
          r.selectedId !== r.selection.candidateId ||
          !r.candidates.some((c) => c.id === r.selectedId)
        : r.selection !== undefined || r.selectedId !== undefined
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid selection state' });
  });
const schema = z
  .strictObject({
    queries: z.array(aiStoredQuerySchema).max(8).optional(),
    resolution: resolutionSchema.optional(),
  })
  .superRefine((p, ctx) => {
    if (
      p.queries &&
      new Set(p.queries.map((q) => q.id)).size !== p.queries.length
    )
      ctx.addIssue({ code: 'custom', message: 'Duplicate result IDs' });
  });
/** Validate the whole bounded read/choice envelope before persisting or trusting it. */
export function readQueryPayload(value: unknown) {
  const p =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  const envelope = {
    ...(p.queries !== undefined ? { queries: p.queries } : {}),
    ...(p.resolution !== undefined ? { resolution: p.resolution } : {}),
  };
  try {
    if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > 65536)
      throw new Error('budget');
    return schema.parse(envelope);
  } catch {
    throw new BadRequestException(
      'Kết quả truy vấn không hợp lệ hoặc vượt giới hạn 8 truy vấn / 64 KiB',
    );
  }
}
export function publicResolution(r: AiStoredResolution): AiResolutionView {
  return {
    id: r.id,
    resource: r.resource,
    requested: r.requested,
    slot: r.slot,
    candidates: r.candidates.map((c) => ({ ...c })),
    notices: [...r.notices],
    status: r.status,
    ...(r.selectedId ? { selectedId: r.selectedId } : {}),
  };
}
