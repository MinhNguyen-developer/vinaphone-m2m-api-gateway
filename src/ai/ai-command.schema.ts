import { z } from 'zod';
import { AI_EXPORT_COLUMNS } from './ai.types';

const text = z.string().trim().min(1).max(200);
const target = text;
const description = z.string().max(4000);
const status = z.number().int().min(1).max(8);
const identifiers = z.array(z.string().trim().min(1).max(50)).min(1).max(1000);
const importSelection = z.strictObject({
  type: z.literal('import'),
  importId: z.string().uuid(),
});
const selection = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('group'), target }),
  importSelection,
]);
const exportIdentifiers = z
  .array(z.string().trim().min(1).max(50))
  .min(1)
  .max(10000);
const filterSchema = z
  .strictObject({
    status: status.optional(),
    vinaphoneStatus: z.number().int().min(0).max(100).optional(),
    productCode: text.optional(),
    contractCode: text.optional(),
    ratingPlanId: z.number().int().positive().optional(),
    simType: z.union([z.literal(0), z.literal(1)]).optional(),
    systemStatus: text.optional(),
    sogIsOwner: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Cần ít nhất một bộ lọc');
const scope = z.discriminatedUnion('type', [
  importSelection,
  z.strictObject({ type: z.literal('all') }),
  z.strictObject({ type: z.literal('group'), target }),
  z.strictObject({ type: z.literal('simCode'), target }),
  z.strictObject({
    type: z.literal('identifiers'),
    identifiers: exportIdentifiers,
  }),
  z.strictObject({ type: z.literal('filters'), filters: filterSchema }),
]);
const createGroup = z.strictObject({
  operation: z.literal('create_group'),
  name: z.string().trim().min(1).max(100),
  description: description.optional(),
  identifiers: identifiers.optional(),
  selection: selection.optional(),
});
const createCode = z.strictObject({
  operation: z.literal('create_sim_code'),
  name: z.string().trim().min(1).max(50),
  description: description.optional(),
  identifiers: identifiers.optional(),
  selection: selection.optional(),
});
const updateGroup = z
  .strictObject({
    operation: z.literal('update_group'),
    target,
    name: z.string().trim().min(1).max(100).optional(),
    description: description.optional(),
  })
  .refine(
    (value) => value.name !== undefined || value.description !== undefined,
    'Cần tên hoặc mô tả mới',
  );
const updateCode = z
  .strictObject({
    operation: z.literal('update_sim_code'),
    target,
    name: z.string().trim().min(1).max(50).optional(),
    description: description.optional(),
  })
  .refine(
    (value) => value.name !== undefined || value.description !== undefined,
    'Cần mã hoặc mô tả mới',
  );
export const aiCommandSchema = z
  .discriminatedUnion('operation', [
    createGroup,
    updateGroup,
    z.strictObject({ operation: z.literal('delete_group'), target }),
    z.strictObject({
      operation: z.literal('add_group_sims'),
      target,
      identifiers: identifiers.optional(),
      selection: selection.optional(),
    }),
    z.strictObject({
      operation: z.literal('remove_group_sims'),
      target,
      identifiers: identifiers.optional(),
      selection: selection.optional(),
    }),
    createCode,
    updateCode,
    z.strictObject({ operation: z.literal('delete_sim_code'), target }),
    z.strictObject({
      operation: z.literal('assign_sim_code'),
      target,
      identifiers: identifiers.optional(),
      selection: selection.optional(),
    }),
    z.strictObject({
      operation: z.literal('unassign_sim_code'),
      target,
      identifiers: identifiers.optional(),
      selection: selection.optional(),
    }),
    z.strictObject({
      operation: z.literal('set_sim_status'),
      identifiers: identifiers.optional(),
      selection: selection.optional(),
      status,
    }),
    z.strictObject({
      operation: z.literal('export_sims'),
      scope,
      columns: z
        .array(z.enum(AI_EXPORT_COLUMNS.map((column) => column.key)))
        .min(1)
        .max(AI_EXPORT_COLUMNS.length),
    }),
  ])
  .superRefine((command, ctx) => {
    if (
      'selection' in command &&
      command.selection &&
      'identifiers' in command &&
      command.identifiers
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Chỉ chọn một nguồn danh sách SIM',
      });
    if (
      [
        'add_group_sims',
        'remove_group_sims',
        'assign_sim_code',
        'unassign_sim_code',
        'set_sim_status',
      ].includes(command.operation) &&
      !('identifiers' in command && command.identifiers) &&
      !('selection' in command && command.selection)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Cần định danh hoặc phạm vi SIM',
      });
  });
