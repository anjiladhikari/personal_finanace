import { openTestDatabase, type TestDatabase } from '../../test/sqliteTestDatabase';

import { parseLocalDate, type LocalDate } from '@/domain/dates';
import type { DataScope } from '@/domain/expense';

import { insertConfirmedExpense } from './confirmedExpenses';
import { analyzeIncome, currentBalance, insertPendingIncome, replaceIncomeCache } from './income';
import { migrateDatabase } from './migrations';
import { insertPendingSubmission } from './pendingSubmissions';

const scope: DataScope = { accountId: 'acct', spreadsheetId: 'sheet' };
const other: DataScope = { accountId: 'other', spreadsheetId: 'sheet-2' };
const d = (value: string) => parseLocalDate(value) as LocalDate;
const TODAY = d('2026-11-28');

let t: TestDatabase;
let n = 0;

beforeEach(async () => {
  t = openTestDatabase();
  await migrateDatabase(t.db);
  n = 0;
});

afterEach(() => t.close());

async function expense(date: string, amountMinor: number, where = scope) {
  n += 1;
  await insertConfirmedExpense(t.db, where, { expenseId: `e${n}`, purchaseDate: d(date), description: 'x', amountMinor, category: 'Bills' });
}

/** The example: $3,000 income and $1,400 expenses recorded across years. */
async function seedExample() {
  await replaceIncomeCache(t.db, scope, [
    { incomeId: 'i1', receivedDate: d('2025-06-01'), payer: 'Old job', description: 'Salary', amountMinor: 100_000 },
    { incomeId: 'i2', receivedDate: d('2026-03-01'), payer: 'Pholklore', description: 'Salary', amountMinor: 150_000 },
    { incomeId: 'i3', receivedDate: d('2026-11-01'), payer: 'ATO', description: 'Refund', amountMinor: 50_000 },
  ]);
  await expense('2025-08-01', 60_000);
  await expense('2026-11-02', 80_000);
}

describe('currentBalance', () => {
  test('all recorded income minus all recorded expenses, across every year', async () => {
    await seedExample();
    expect(await currentBalance(t.db, scope, TODAY)).toEqual({ incomeMinor: 300_000, expensesMinor: 140_000, balanceMinor: 160_000 });
    // A report period does not affect it; the year view on its own is different.
    expect((await analyzeIncome(t.db, scope, { kind: 'year', year: 2026 })).totalMinor).toBe(200_000);
  });

  test('records dated after today count once their date arrives', async () => {
    await seedExample();
    await expense('2026-11-29', 10_000);
    await replaceIncomeCache(t.db, scope, [{ incomeId: 'later', receivedDate: d('2026-12-01'), payer: 'X', description: 'y', amountMinor: 5 }]);

    expect((await currentBalance(t.db, scope, TODAY)).expensesMinor).toBe(140_000);
    expect((await currentBalance(t.db, scope, TODAY)).incomeMinor).toBe(0); // the income cache was replaced
    expect((await currentBalance(t.db, scope, d('2026-12-01'))).balanceMinor).toBe(5 - 150_000);
  });

  test('only confirmed records of this account and spreadsheet', async () => {
    await seedExample();
    await expense('2026-11-02', 999_999, other);
    await insertPendingSubmission(t.db, scope, {
      submissionId: 'p1',
      createdAt: '2026-11-20T00:00:00.000Z',
      purchaseDate: d('2026-11-20'),
      description: 'not sent yet',
      amountMinor: 5_000,
      category: 'Bills',
    });
    await insertPendingIncome(t.db, scope, {
      incomeId: 'p2',
      createdAt: '2026-11-20T00:00:00.000Z',
      receivedDate: d('2026-11-20'),
      payer: 'Pending',
      description: 'not sent yet',
      amountMinor: 7_000,
    });
    expect((await currentBalance(t.db, scope, TODAY)).balanceMinor).toBe(160_000);
  });

  test('zero and negative balances; integer sums stay exact', async () => {
    expect(await currentBalance(t.db, scope, TODAY)).toEqual({ incomeMinor: 0, expensesMinor: 0, balanceMinor: 0 });
    for (let i = 0; i < 10; i += 1) await expense('2026-11-01', 10); // 10 × $0.10
    expect((await currentBalance(t.db, scope, TODAY)).balanceMinor).toBe(-100);
  });

  test('replacing the cache again (a second refresh) never double-counts', async () => {
    await seedExample();
    const records = [
      { incomeId: 'i1', receivedDate: d('2025-06-01'), payer: 'Old job', description: 'Salary', amountMinor: 100_000 },
      { incomeId: 'i2', receivedDate: d('2026-03-01'), payer: 'Pholklore', description: 'Salary', amountMinor: 150_000 },
      { incomeId: 'i3', receivedDate: d('2026-11-01'), payer: 'ATO', description: 'Refund', amountMinor: 50_000 },
    ];
    await replaceIncomeCache(t.db, scope, records);
    await replaceIncomeCache(t.db, scope, records);
    expect((await currentBalance(t.db, scope, TODAY)).balanceMinor).toBe(160_000);
  });
});
