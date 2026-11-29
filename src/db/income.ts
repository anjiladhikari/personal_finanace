import { periodRange, type LocalDate, type Period } from '@/domain/dates';
import type { DataScope } from '@/domain/expense';
import { isValidIncomePayload, type IncomePayload, type IncomeRecord } from '@/domain/income';

import type { SqlDatabase } from './sql';

export type PendingIncomeState = 'pending' | 'sending' | 'uncertain';

export interface PendingIncome extends IncomeRecord {
  readonly state: PendingIncomeState;
  readonly attemptCount: number;
  readonly lastAttemptAt: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
}

interface PendingRow {
  income_id: string;
  received_date: string;
  payer: string;
  description: string;
  amount_minor: number;
  state: PendingIncomeState;
  attempt_count: number;
  last_attempt_at: string | null;
  last_error_code: string | null;
  created_at: string;
}

const toPending = (row: PendingRow): PendingIncome => ({
  incomeId: row.income_id,
  receivedDate: row.received_date as LocalDate,
  payer: row.payer,
  description: row.description,
  amountMinor: row.amount_minor,
  state: row.state,
  attemptCount: row.attempt_count,
  lastAttemptAt: row.last_attempt_at,
  lastErrorCode: row.last_error_code,
  createdAt: row.created_at,
});

/** Saves income on this phone first (works offline); it is sent to Google Sheets afterwards. */
export async function insertPendingIncome(
  db: SqlDatabase,
  scope: DataScope,
  income: IncomePayload & { readonly incomeId: string; readonly createdAt: string },
): Promise<void> {
  if (!isValidIncomePayload(income)) throw new Error('Invalid income');
  await db.run(
    `INSERT INTO pending_income
       (income_id, account_id, spreadsheet_id, received_date, payer, description, amount_minor, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [income.incomeId, scope.accountId, scope.spreadsheetId, income.receivedDate, income.payer, income.description, income.amountMinor, income.createdAt],
  );
}

export async function listPendingIncome(db: SqlDatabase, scope: DataScope): Promise<PendingIncome[]> {
  const rows = await db.getAll<PendingRow>(
    `SELECT income_id, received_date, payer, description, amount_minor, state, attempt_count, last_attempt_at, last_error_code, created_at
     FROM pending_income WHERE account_id = ? AND spreadsheet_id = ? ORDER BY created_at, income_id`,
    [scope.accountId, scope.spreadsheetId],
  );
  return rows.map(toPending);
}

/** Runs are serialized, so a row still 'sending' at the start of a run was interrupted. */
export async function markInterruptedIncomeAsUncertain(db: SqlDatabase): Promise<void> {
  await db.run(`UPDATE pending_income SET state = 'uncertain' WHERE state = 'sending'`);
}

export async function markIncomeSending(db: SqlDatabase, incomeId: string, attemptAt: string): Promise<void> {
  await db.run(
    `UPDATE pending_income SET state = 'sending', attempt_count = attempt_count + 1, last_attempt_at = ?, last_error_code = NULL
     WHERE income_id = ?`,
    [attemptAt, incomeId],
  );
}

export async function setIncomeState(db: SqlDatabase, incomeId: string, state: PendingIncomeState, errorCode: string | null): Promise<void> {
  await db.run('UPDATE pending_income SET state = ?, last_error_code = ? WHERE income_id = ?', [state, errorCode, incomeId]);
}

/** Records income Google confirmed, in one transaction with removing it from the queue. */
export async function confirmIncome(db: SqlDatabase, scope: DataScope, record: IncomeRecord): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO confirmed_income (income_id, account_id, spreadsheet_id, received_date, payer, description, amount_minor)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (income_id) DO NOTHING`,
      [record.incomeId, scope.accountId, scope.spreadsheetId, record.receivedDate, record.payer, record.description, record.amountMinor],
    );
    await tx.run('DELETE FROM pending_income WHERE income_id = ?', [record.incomeId]);
  });
}

/**
 * Replaces this scope's confirmed income with what the income tabs hold, in
 * one transaction, and completes queued income that is already there.
 */
export async function replaceIncomeCache(db: SqlDatabase, scope: DataScope, records: readonly IncomeRecord[]): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM confirmed_income WHERE account_id = ? AND spreadsheet_id = ?', [scope.accountId, scope.spreadsheetId]);
    for (const record of records) {
      await tx.run(
        `INSERT INTO confirmed_income (income_id, account_id, spreadsheet_id, received_date, payer, description, amount_minor)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (income_id) DO NOTHING`,
        [record.incomeId, scope.accountId, scope.spreadsheetId, record.receivedDate, record.payer, record.description, record.amountMinor],
      );
      await tx.run('DELETE FROM pending_income WHERE income_id = ?', [record.incomeId]);
    }
  });
}

export async function markIncomeSortNeeded(db: SqlDatabase, spreadsheetId: string, tabTitle: string): Promise<void> {
  await db.run('INSERT OR IGNORE INTO pending_income_sorts (spreadsheet_id, tab_title) VALUES (?, ?)', [spreadsheetId, tabTitle]);
}

export async function clearIncomeSort(db: SqlDatabase, spreadsheetId: string, tabTitle: string): Promise<void> {
  await db.run('DELETE FROM pending_income_sorts WHERE spreadsheet_id = ? AND tab_title = ?', [spreadsheetId, tabTitle]);
}

export async function listIncomeSorts(db: SqlDatabase, spreadsheetId: string): Promise<string[]> {
  const rows = await db.getAll<{ tab_title: string }>(
    'SELECT tab_title FROM pending_income_sorts WHERE spreadsheet_id = ? ORDER BY tab_title',
    [spreadsheetId],
  );
  return rows.map((row) => row.tab_title);
}

export interface IncomeAnalysis {
  readonly totalMinor: number;
  /** Newest first. */
  readonly items: readonly IncomeRecord[];
}

interface IncomeRow {
  income_id: string;
  received_date: string;
  payer: string;
  description: string;
  amount_minor: number;
}

const INCOME_IN_RANGE = `SELECT income_id, received_date, payer, description, amount_minor FROM confirmed_income
   WHERE account_id = ? AND spreadsheet_id = ? AND received_date >= ? AND received_date < ?
   ORDER BY received_date DESC, income_id`;
const ALL_INCOME = `SELECT income_id, received_date, payer, description, amount_minor FROM confirmed_income
   WHERE account_id = ? AND spreadsheet_id = ?
   ORDER BY received_date DESC, income_id`;

/** Confirmed income in a period (half-open by received date, like expenses), newest first. */
export async function analyzeIncome(db: SqlDatabase, scope: DataScope, period: Period): Promise<IncomeAnalysis> {
  const range = periodRange(period);
  const rows =
    range === null
      ? await db.getAll<IncomeRow>(ALL_INCOME, [scope.accountId, scope.spreadsheetId])
      : await db.getAll<IncomeRow>(INCOME_IN_RANGE, [scope.accountId, scope.spreadsheetId, range.start, range.endExclusive]);
  const items = rows.map(
    (row): IncomeRecord => ({
      incomeId: row.income_id,
      receivedDate: row.received_date as LocalDate,
      payer: row.payer,
      description: row.description,
      amountMinor: row.amount_minor,
    }),
  );
  return { totalMinor: items.reduce((sum, item) => sum + item.amountMinor, 0), items };
}

export interface CurrentBalance {
  readonly incomeMinor: number;
  readonly expensesMinor: number;
  /** Recorded income minus recorded expenses; may be negative. */
  readonly balanceMinor: number;
}

// Integer sums over the confirmed records of one account and spreadsheet
// (the same rows the dashboard uses), dated up to and including today.
const CURRENT_BALANCE = `SELECT
   (SELECT COALESCE(SUM(amount_minor), 0) FROM confirmed_income
     WHERE account_id = ? AND spreadsheet_id = ? AND received_date <= ?) AS income,
   (SELECT COALESCE(SUM(amount_minor), 0) FROM confirmed_expenses
     WHERE account_id = ? AND spreadsheet_id = ? AND purchase_date <= ?) AS expenses`;

/**
 * The balance of the records in the app: all confirmed income minus all
 * confirmed expenses, across every year, regardless of any report filter.
 * Records dated after `today` (local calendar) count once their date arrives.
 */
export async function currentBalance(db: SqlDatabase, scope: DataScope, today: LocalDate): Promise<CurrentBalance> {
  const row = await db.getFirst<{ income: number; expenses: number }>(CURRENT_BALANCE, [
    scope.accountId,
    scope.spreadsheetId,
    today,
    scope.accountId,
    scope.spreadsheetId,
    today,
  ]);
  const incomeMinor = row?.income ?? 0;
  const expensesMinor = row?.expenses ?? 0;
  return { incomeMinor, expensesMinor, balanceMinor: incomeMinor - expensesMinor };
}
