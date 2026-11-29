import { parseLocalDate, type LocalDate } from './dates';
import type { IncomeRecord } from './income';
import { incomeBySource, payerKey } from './incomeSummary';

const d = (value: string) => parseLocalDate(value) as LocalDate;
let n = 0;
const pay = (payer: string, date: string, amountMinor: number): IncomeRecord => {
  n += 1;
  return { incomeId: `i${n}`, receivedDate: d(date), payer, description: 'x', amountMinor };
};

test('several payments from one payer make one row with their exact sum', () => {
  const rows = incomeBySource([pay('Pholklore', '2026-11-01', 150_000), pay('Pholklore', '2026-11-15', 150_000), pay('Pholklore', '2026-10-31', 2)]);
  expect(rows).toEqual([{ key: 'pholklore', payer: 'Pholklore', totalMinor: 300_002, latestDate: '2026-11-15' }]);
});

test('case and extra spaces are ignored for grouping only; different spellings stay apart', () => {
  const rows = incomeBySource([pay('ATO', '2026-07-01', 100), pay('Ato', '2026-08-01', 200), pay('  ATO  ', '2026-06-01', 300), pay('A.T.O.', '2026-05-01', 7)]);
  expect(rows.map((r) => [r.payer, r.totalMinor])).toEqual([
    ['Ato', 600], // shown as written on its latest payment
    ['A.T.O.', 7],
  ]);
  expect(payerKey('  Big   Company ')).toBe('big company');
});

test('ordered by latest payment, newest first (not by size); equal dates alphabetically', () => {
  const rows = incomeBySource([
    pay('Zeta', '2026-11-20', 1),
    pay('Big Co', '2026-01-01', 1_000_000),
    pay('alpha', '2026-11-20', 5),
    pay('Mid', '2026-06-01', 50),
  ]);
  expect(rows.map((r) => r.payer)).toEqual(['alpha', 'Zeta', 'Mid', 'Big Co']);
});

test('row totals always add up to the period total; nothing in, nothing out', () => {
  const items = [pay('A', '2026-01-01', 1), pay('B', '2026-02-01', 2), pay('a ', '2026-03-01', 3), pay('C', '2026-04-01', 999_999)];
  const rows = incomeBySource(items);
  expect(rows.reduce((sum, r) => sum + r.totalMinor, 0)).toBe(items.reduce((sum, i) => sum + i.amountMinor, 0));
  expect(incomeBySource([])).toEqual([]);
});
