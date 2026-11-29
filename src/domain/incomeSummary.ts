import type { LocalDate } from './dates';
import type { IncomeRecord } from './income';

/** One row of "Income by source": everything received from one payer in a period. */
export interface IncomeSource {
  /** Grouping key: the payer name ignoring case and extra spaces. */
  readonly key: string;
  /** The name as written on the most recent payment. */
  readonly payer: string;
  readonly totalMinor: number;
  readonly latestDate: LocalDate;
}

const tidy = (name: string) => name.trim().replace(/\s+/g, ' ');

/** "ATO", "Ato" and " ATO " are one payer; different spellings stay separate. */
export function payerKey(name: string): string {
  return tidy(name).toLowerCase();
}

/**
 * Groups income by "Who paid" for display only (stored rows are untouched).
 * Totals are exact integer sums, so the rows always add up to the period's
 * total. Payers are ordered by their latest payment in the period, newest
 * first; equal dates go alphabetically.
 */
export function incomeBySource(items: readonly IncomeRecord[]): IncomeSource[] {
  const groups = new Map<string, { payer: string; totalMinor: number; latestDate: LocalDate }>();
  for (const item of items) {
    const key = payerKey(item.payer);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { payer: tidy(item.payer), totalMinor: item.amountMinor, latestDate: item.receivedDate });
      continue;
    }
    group.totalMinor += item.amountMinor;
    if (item.receivedDate > group.latestDate) {
      group.latestDate = item.receivedDate;
      group.payer = tidy(item.payer);
    }
  }
  return [...groups.entries()]
    .map(([key, group]) => ({ key, ...group }))
    .sort((a, b) => (a.latestDate !== b.latestDate ? (a.latestDate < b.latestDate ? 1 : -1) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
