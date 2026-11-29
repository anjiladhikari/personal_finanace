import { FakeAuthorizer, FakeGoogle } from '../../test/fakeGoogle';
import { openTestDatabase, type TestDatabase } from '../../test/sqliteTestDatabase';

import { analyzeIncome, listPendingIncome } from '@/db/income';
import { migrateDatabase } from '@/db/migrations';
import { parseLocalDate, type LocalDate } from '@/domain/dates';
import type { DataScope } from '@/domain/expense';
import type { IncomePayload } from '@/domain/income';
import { INCOME_COLUMNS } from '@/domain/sheetContract';

import { connectGoogle } from './connection';
import { SubmissionEngine, type SubmissionDeps } from './submissions';

const ALICE = 'sub-alice';
const d = (value: string) => parseLocalDate(value) as LocalDate;

let google: FakeGoogle;
let authorizer: FakeAuthorizer;
let phone: TestDatabase;
let scope: DataScope;
let online: boolean;
let clock: number;
let ids: number;

function deps(): SubmissionDeps {
  return { db: phone.db, authorizer, fetch: google.fetch, isOnline: async () => online, newId: () => `inc-${(ids += 1)}`, now: () => clock };
}

const income = (date: string, payer: string, description: string, amountMinor: number): IncomePayload => ({
  receivedDate: d(date),
  payer,
  description,
  amountMinor,
});

const incomeRows = (year: string) => google.yearRows(scope.spreadsheetId, `Income ${year}`);
const tabOf = (title: string) => google.files.get(scope.spreadsheetId)?.tabs.find((t) => t.title === title);

beforeEach(async () => {
  google = new FakeGoogle();
  google.addAccount(ALICE, 'alice@example.com');
  authorizer = new FakeAuthorizer(google, [ALICE]);
  phone = openTestDatabase();
  await migrateDatabase(phone.db);
  const state = await connectGoogle({ db: phone.db, authorizer, fetch: google.fetch }, { interactive: true });
  if (state.kind !== 'ready') throw new Error('setup failed');
  scope = { accountId: ALICE, spreadsheetId: state.spreadsheetId };
  online = true;
  clock = Date.parse('2026-11-26T03:00:00Z');
  ids = 0;
  google.log.length = 0;
});

afterEach(() => {
  phone.close();
});

describe('saving income', () => {
  test('goes into the yearly income tab of its date, with its own header; expense tabs are untouched', async () => {
    const engine = new SubmissionEngine(deps());

    expect(await engine.submitIncome(income('2026-11-25', 'Employer', 'Salary', 250_000))).toEqual({ kind: 'sent', incomeId: 'inc-1' });
    expect(await engine.submitIncome(income('2025-12-31', 'Alex', 'Shared dinner', 4_500))).toEqual({ kind: 'sent', incomeId: 'inc-2' });

    expect(tabOf('Income 2026')?.rows[0]).toEqual([...INCOME_COLUMNS]);
    expect(incomeRows('2026')).toEqual([['2026-11-25', 'Employer', 'Salary', 2500, 'inc-1']]);
    expect(incomeRows('2025')).toEqual([['2025-12-31', 'Alex', 'Shared dinner', 45, 'inc-2']]);
    expect(google.tabTitles(scope.spreadsheetId)).not.toContain('2026');
    expect(google.dataRows(scope.spreadsheetId, 0)).toEqual([]);
    expect(await listPendingIncome(phone.db, scope)).toEqual([]);
  });

  test('offline: saved on the phone, then sent later into the year of its date', async () => {
    online = false;
    clock = Date.parse('2026-12-31T10:00:00Z');
    const engine = new SubmissionEngine(deps());
    expect(await engine.submitIncome(income('2026-12-31', 'Employer', 'Bonus', 10_000))).toEqual({ kind: 'saved_on_phone', incomeId: 'inc-1' });
    expect(google.log).toEqual([]);

    online = true;
    clock = Date.parse('2027-01-02T10:00:00Z');
    await engine.processQueue('connectivity');

    expect(incomeRows('2026')).toEqual([['2026-12-31', 'Employer', 'Bonus', 100, 'inc-1']]);
    expect(google.tabTitles(scope.spreadsheetId)).not.toContain('Income 2027');
    expect(await listPendingIncome(phone.db, scope)).toEqual([]);
  });

  test('each income tab is sorted newest first, whole rows together', async () => {
    const engine = new SubmissionEngine(deps());
    await engine.submitIncome(income('2026-03-01', 'A', 'March', 100));
    await engine.submitIncome(income('2026-11-01', 'B', 'November', 200));
    await engine.submitIncome(income('2026-06-01', 'C', 'June', 300));

    expect(incomeRows('2026')).toEqual([
      ['2026-11-01', 'B', 'November', 2, 'inc-2'],
      ['2026-06-01', 'C', 'June', 3, 'inc-3'],
      ['2026-03-01', 'A', 'March', 1, 'inc-1'],
    ]);
  });

  test('a lost response is looked up by Income ID: never a second row', async () => {
    google.failNext({ method: 'POST', pathIncludes: ':append', response: 'network_after_commit' });
    const engine = new SubmissionEngine(deps());

    expect(await engine.submitIncome(income('2026-11-20', 'Employer', 'Salary', 1_000))).toEqual({ kind: 'saved_on_phone', incomeId: 'inc-1' });
    expect(await listPendingIncome(phone.db, scope)).toEqual([expect.objectContaining({ state: 'uncertain' })]);

    await engine.processQueue('foreground');
    await engine.processQueue('foreground');

    expect(incomeRows('2026')).toHaveLength(1);
    expect(google.requests('POST', ':append')).toHaveLength(1);
    expect(await listPendingIncome(phone.db, scope)).toEqual([]);
  });
});

describe('dashboard data', () => {
  test('refresh reloads income from every income tab (not the expense tabs); totals follow the period', async () => {
    google.seedExpenseRows(scope.spreadsheetId, [['2026-11-02', 'Shopping', 30, 'Groceries', 'e1']]);
    google.userEditYear(scope.spreadsheetId, 'Income 2026', (rows) => {
      rows[0] = [...INCOME_COLUMNS];
      rows.push(['2026-11-01', 'Employer', 'Salary', 2500, 'i1'], ['2026-10-15', 'Alex', 'Refund', 20, 'i2']);
    });
    google.userEditYear(scope.spreadsheetId, 'Income 2025', (rows) => {
      rows[0] = [...INCOME_COLUMNS];
      rows.push(['2025-12-24', 'Gran', 'Gift', 50, 'i3']);
    });

    expect(await new SubmissionEngine(deps()).refresh()).toMatchObject({ kind: 'refreshed', expenseCount: 1 });

    const total = async (period: Parameters<typeof analyzeIncome>[2]) => (await analyzeIncome(phone.db, scope, period)).totalMinor;
    expect(await total({ kind: 'month', year: 2026, month: 11 })).toBe(250_000);
    expect(await total({ kind: 'year', year: 2026 })).toBe(252_000);
    expect(await total({ kind: 'day', date: d('2025-12-24') })).toBe(5_000);
    const all = await analyzeIncome(phone.db, scope, { kind: 'all' });
    expect(all.totalMinor).toBe(257_000);
    expect(all.items.map((item) => item.incomeId)).toEqual(['i1', 'i2', 'i3']); // newest first
  });
});
