import { aiImportSchema } from './ai-import.schema';
const requestId = '11111111-1111-4111-8111-111111111111';
const input = {
  requestId,
  filename: 'SIM.xlsx',
  sheet: 'Sheet1',
  mapping: { phone: 0 },
  rows: [{ row: 2, phone: '0912345678' }],
};
describe('structured SIM imports', () => {
  it('keeps leading zeroes and original row numbers', () => {
    expect(aiImportSchema.parse(input).rows).toEqual([
      { row: 2, phone: '0912345678' },
    ]);
  });
  it('rejects empty, oversized, ambiguous row metadata and untrusted fields', () => {
    for (const rows of [
      [],
      Array.from({ length: 501 }, (_, i) => ({
        row: i + 2,
        phone: '0912345678',
      })),
      [{ row: 2 }],
      [{ row: 2, phone: 912345678 }],
      [{ row: 2, phone: '9.12E9' }],
      [{ row: 2, phone: '0912345678', accountId: requestId }],
      [
        { row: 2, phone: '0912345678' },
        { row: 2, imsi: '001234567890123' },
      ],
    ]) {
      expect(aiImportSchema.safeParse({ ...input, rows }).success).toBe(false);
    }
  });
});
