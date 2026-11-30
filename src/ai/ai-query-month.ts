/** Resolve only explicit supported month references, once at the original turn. */
export function verifiedQueryMonth(
  userText: string,
  month: unknown,
  now: Date,
): boolean {
  if (typeof month !== 'string') return false;
  const text = userText
    .normalize('NFC')
    .toLocaleLowerCase('vi')
    .replace(/\s+/gu, ' ');
  const months = new Set<string>();
  for (const match of text.matchAll(
    /(?<![-\p{L}\p{N}])((?!0000)\d{4})-(0[1-9]|1[0-2])(?![-\p{L}\p{N}])/gu,
  ))
    months.add(`${match[1]}-${match[2]}`);
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}/])(0?[1-9]|1[0-2])\/((?!0000)\d{4})(?![\p{L}\p{N}/])/gu,
  ))
    months.add(`${match[2]}-${match[1].padStart(2, '0')}`);
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}])tháng\s+(0?[1-9]|1[0-2])\s*(?:năm\s*|\/\s*)((?!0000)\d{4})(?![\p{L}\p{N}])/gu,
  ))
    months.add(`${match[2]}-${match[1].padStart(2, '0')}`);
  const vietnam = new Date(now.getTime() + 7 * 3600000);
  if (/(?<![\p{L}\p{N}])tháng (?:này|hiện tại)(?![\p{L}\p{N}])/u.test(text))
    months.add(vietnam.toISOString().slice(0, 7));
  if (/(?<![\p{L}\p{N}])tháng (?:trước|vừa rồi)(?![\p{L}\p{N}])/u.test(text))
    months.add(
      new Date(Date.UTC(vietnam.getUTCFullYear(), vietnam.getUTCMonth() - 1, 1))
        .toISOString()
        .slice(0, 7),
    );
  return months.size === 1 && months.has(month);
}
