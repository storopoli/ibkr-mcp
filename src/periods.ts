import { FlexError, type Range } from "./schema.ts";

const DAY = 86400000;
export function shift(date: string, days: number) {
  return new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
}
export function today(now: number) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(now);
}
export function span({ from, to }: Range) {
  return 1 + (Date.parse(to) - Date.parse(from)) / DAY;
}
export interface Period extends Range {
  partial: boolean;
}
export function period(
  args: { from?: string; to?: string; month?: string; year?: number },
  now: number,
): Period {
  const cutoff = shift(today(now), -1);
  let { from, to } = args;
  const { month, year } = args;
  const invalid = new FlexError(
    "INVALID_RANGE",
    "Supply a completed month or an inclusive range of 1–365 completed days, or a valid tax year.",
  );
  if (month || year) {
    if (from || to) throw invalid;
    from = month ? month + "-01" : year + "-01-01";
    to = month
      ? new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).toISOString().slice(0, 10)
      : year + "-12-31";
    if (from > cutoff) throw invalid;
    return { from, to: to > cutoff ? cutoff : to, partial: to > cutoff };
  }
  if (!from || !to || from > to || to > cutoff || span({ from, to }) > 365) throw invalid;
  return { from, to, partial: false };
}
export function halves(r: Range): [Range, Range] {
  const mid = span(r) === 366 ? r.from.slice(0, 4) + "-06-30" : shift(r.from, Math.floor(span(r) / 2) - 1);
  return [
    { from: r.from, to: mid },
    { from: shift(mid, 1), to: r.to },
  ];
}
