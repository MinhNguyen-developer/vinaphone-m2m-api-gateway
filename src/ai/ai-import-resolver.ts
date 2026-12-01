import { UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma';
import { getCurrentAccountId } from '../prisma/tenant-context';
import type { AiImportRow, ResolvedImportRow } from './ai-import.schema';

export function phoneForms(value: string): string[] {
  if (/^\+?84\d{9,10}$/.test(value))
    return [
      value,
      value.replace(/^\+/, ''),
      '+' + value.replace(/^\+/, ''),
      '0' + value.replace(/^\+?84/, ''),
    ];
  if (/^0\d{9,10}$/.test(value))
    return [value, '84' + value.slice(1), '+84' + value.slice(1)];
  return [value];
}

/** Each column is an exact, typed identifier. All supplied values in a row must agree. */
export async function resolveImportRows(
  db: Prisma.TransactionClient,
  rows: AiImportRow[],
): Promise<ResolvedImportRow[]> {
  const accountId = getCurrentAccountId();
  const matches = await db.sim.findMany({
    where: {
      accountId,
      OR: [
        {
          phoneNumber: {
            in: rows.flatMap((row) => (row.phone ? phoneForms(row.phone) : [])),
          },
        },
        { imsi: { in: rows.flatMap((row) => (row.imsi ? [row.imsi] : [])) } },
        {
          internalImsi: {
            in: rows.flatMap((row) =>
              row.internalImsi ? [row.internalImsi] : [],
            ),
          },
        },
      ],
    },
    select: { id: true, phoneNumber: true, imsi: true, internalImsi: true },
    orderBy: { id: 'asc' },
    take: 1501,
  });
  const issues: { row: number; message: string }[] = [];
  const resolved: ResolvedImportRow[] = [];
  for (const row of rows) {
    const fields = [
      ...(row.phone
        ? [
            matches.filter((sim) =>
              phoneForms(row.phone!).includes(sim.phoneNumber),
            ),
          ]
        : []),
      ...(row.imsi ? [matches.filter((sim) => sim.imsi === row.imsi)] : []),
      ...(row.internalImsi
        ? [matches.filter((sim) => sim.internalImsi === row.internalImsi)]
        : []),
    ];
    if (!fields.length || fields.some((found) => found.length !== 1))
      issues.push({
        row: row.row,
        message: 'Định danh không tìm thấy hoặc khớp nhiều SIM',
      });
    else if (new Set(fields.map((found) => found[0].id)).size !== 1)
      issues.push({
        row: row.row,
        message: 'Các định danh trên cùng dòng không thuộc cùng một SIM',
      });
    else resolved.push({ ...row, simId: fields[0][0].id });
  }
  if (issues.length)
    throw new UnprocessableEntityException({
      message: 'Danh sách có lỗi; chưa nhập dòng nào',
      issues,
    });
  return resolved;
}
