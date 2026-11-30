/** A numeric endpoint belongs to a filter only when an explicit label owns it. */
function hasNumericFilterOwner(before: string, value: string): boolean {
  const owner =
    /(?:^|[^\p{L}\p{N}_])(trạng thái(?: nội bộ| vinaphone)?|status(?:es)?|số lượng(?: sim| thuê bao)?|số sim|count|top|usedmb|kb|mb|gb|tb)\s*(?:[:=]\s*)?((?:\d+\s*(?:,|và|hoặc|đến|tới|[-–—])\s*)*)$/u.exec(
      before,
    );
  if (!owner) return false;
  if (!/^(?:trạng thái|status)/u.test(owner[1])) return true;
  // An invalid status cannot absorb a bare month from a following month list.
  const values = [...(owner[2].match(/\d+/g) ?? []), value].map(Number);
  const vinaphone = owner[1].includes('vinaphone');
  return values.every(
    (n) => n >= (vinaphone ? 0 : 1) && n <= (vinaphone ? 100 : 8),
  );
}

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
  const spans: { start: number; end: number }[] = [];
  const record = (match: RegExpMatchArray, value: string) => {
    months.add(value);
    spans.push({ start: match.index!, end: match.index! + match[0].length });
  };
  for (const match of text.matchAll(
    /(?<![-\p{L}\p{N}])(?:tháng\s*)?((?!0000)\d{4})-(0[1-9]|1[0-2])(?![-\p{L}\p{N}])/gu,
  ))
    record(match, `${match[1]}-${match[2]}`);
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}/])(0?[1-9]|1[0-2])\/((?!0000)\d{4})(?![\p{L}\p{N}/])/gu,
  ))
    record(match, `${match[2]}-${match[1].padStart(2, '0')}`);
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}])tháng\s+(0?[1-9]|1[0-2])\s*(?:năm\s*|\/\s*)((?!0000)\d{4})(?![\p{L}\p{N}])/gu,
  ))
    record(match, `${match[2]}-${match[1].padStart(2, '0')}`);
  const vietnam = new Date(now.getTime() + 7 * 3600000);
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}])tháng (này|hiện tại|trước|vừa rồi)(?![\p{L}\p{N}])/gu,
  )) {
    const value =
      match[1] === 'này' || match[1] === 'hiện tại'
        ? vietnam.toISOString().slice(0, 7)
        : new Date(
            Date.UTC(vietnam.getUTCFullYear(), vietnam.getUTCMonth() - 1, 1),
          )
            .toISOString()
            .slice(0, 7);
    record(match, value);
  }
  const covered = (start: number, end: number) =>
    spans.some((span) => span.start <= start && span.end >= end);
  // Count unresolved mentions as ambiguity too: a shared/omitted year must not
  // silently turn a range into just its fully parsed endpoint.
  for (const match of text.matchAll(/(?<![\p{L}\p{N}])tháng(?![\p{L}\p{N}])/gu))
    if (!covered(match.index, match.index + match[0].length)) return false;
  // Only a range/list immediately attached to a recognized month can supply
  // an omitted month endpoint. Numbers in resource names or separate filters
  // have no month authority (VN37-8, status 1-2, or 5..10 MB).
  const independentUnit =
    /^(?:[.,]\d+)?\s*(?:(?:đến|tới|[-–—])\s*\d+(?:[.,]\d+)?\s*)?(?:kb|mb|gb|tb|sim|thuê bao|trạng thái|status|%)(?![\p{L}\p{N}_])/u;
  for (const span of spans) {
    const suffix = text.slice(span.end);
    const next =
      /^\s*(?:đến|tới|so với|và|hoặc|[/,–—-])\s*(?:tháng\s*)?(0?[1-9]|1[0-2])(?!\d)/u.exec(
        suffix,
      );
    if (next) {
      const start = span.end + next[0].search(/\d/),
        end = span.end + next[0].length;
      if (
        !covered(start, end) &&
        !independentUnit.test(suffix.slice(next[0].length).trimStart())
      )
        return false;
    }
    const prefix = text.slice(0, span.start);
    const previous =
      /(?<![-./\p{L}\p{N}_])(0?[1-9]|1[0-2])\s*(?:đến|tới|so với|và|hoặc|[/,–—-])\s*(?:tháng\s*)?$/u.exec(
        prefix,
      );
    if (
      previous &&
      !covered(previous.index, previous.index + previous[1].length) &&
      !hasNumericFilterOwner(prefix.slice(0, previous.index), previous[1])
    )
      return false;
  }
  return months.size === 1 && months.has(month);
}

/** A freeform/new request must never inherit an earlier query's evidence. */
export function isMonthOnlyReply(value: string): boolean {
  const text = value
    .normalize('NFC')
    .toLocaleLowerCase('vi')
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[.!?]$/, '');
  return /^(?:(?:tháng\s*)?(?!0000)\d{4}-(?:0[1-9]|1[0-2])|(?:0?[1-9]|1[0-2])\/(?!0000)\d{4}|tháng (?:0?[1-9]|1[0-2])\s*(?:năm\s*|\/\s*)(?!0000)\d{4}|tháng (?:này|hiện tại|trước|vừa rồi))$/u.test(
    text,
  );
}
