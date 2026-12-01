import { z } from 'zod';

const identifier = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s().-]/g, ''));
export const aiImportRowSchema = z
  .strictObject({
    row: z.number().int().min(1).max(1048576),
    phone: identifier.pipe(z.string().regex(/^\+?\d{9,15}$/)).optional(),
    imsi: identifier.pipe(z.string().regex(/^\d{15}$/)).optional(),
    internalImsi: identifier.pipe(z.string().regex(/^\d{10}$/)).optional(),
  })
  .refine(
    (row) => !!(row.phone || row.imsi || row.internalImsi),
    'Dòng cần ít nhất một định danh',
  );
export const aiImportSchema = z.strictObject({
  requestId: z.string().uuid(),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/\.(xlsx|xls|csv)$/i)
    .refine((value) =>
      [...value].every((character) => character.charCodeAt(0) >= 32),
    ),
  sheet: z.string().trim().min(1).max(100),
  mapping: z
    .strictObject({
      phone: z.number().int().min(0).max(16383).optional(),
      imsi: z.number().int().min(0).max(16383).optional(),
      internalImsi: z.number().int().min(0).max(16383).optional(),
    })
    .refine(
      (value) =>
        Object.keys(value).length > 0 &&
        new Set(Object.values(value)).size === Object.keys(value).length,
      'Cần chọn các cột định danh khác nhau',
    ),
  rows: z
    .array(aiImportRowSchema)
    .min(1)
    .max(500)
    .refine(
      (rows) => new Set(rows.map((row) => row.row)).size === rows.length,
      'Số dòng bị trùng',
    ),
});
export type AiImportInput = z.infer<typeof aiImportSchema>;
export type AiImportRow = z.infer<typeof aiImportRowSchema>;
export type ResolvedImportRow = AiImportRow & { simId: string };
