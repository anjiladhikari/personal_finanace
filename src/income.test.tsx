import { fireEvent, renderRouter, screen, within } from 'expo-router/testing-library';

import { FakeAuthorizer, FakeGoogle } from '../test/fakeGoogle';
import { openTestDatabase, type TestDatabase } from '../test/sqliteTestDatabase';

import { insertConfirmedExpense } from '@/db/confirmedExpenses';
import { replaceIncomeCache } from '@/db/income';
import { migrateDatabase } from '@/db/migrations';
import type { SqlDatabase } from '@/db/sql';
import { addDays, todayLocalDate } from '@/domain/dates';
import type { DataScope } from '@/domain/expense';
import type { GoogleServices } from '@/google/services';
import { connectGoogle } from '@/sync/connection';

let mockDatabase: SqlDatabase | null = null;
jest.mock('@/db/DatabaseProvider', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const { DatabaseContext } = jest.requireActual<typeof import('@/db/DatabaseContext')>('@/db/DatabaseContext');
  return {
    DatabaseProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(DatabaseContext.Provider, { value: mockDatabase }, children),
  };
});

let mockServices: GoogleServices | null = null;
jest.mock('@/google/services', () => ({ createDefaultGoogleServices: () => mockServices }));

let mockOnline = true;
let mockIds = 0;
jest.mock('@/sync/platform', () => ({
  createPlatformServices: () => ({
    isOnline: async () => mockOnline,
    onConnectivityRegained: () => () => undefined,
    newId: () => `uuid-${(mockIds += 1)}`,
    now: () => Date.now(),
  }),
}));

const ALICE = 'sub-alice';
const today = todayLocalDate();
const thisYear = today.slice(0, 4);

let testDb: TestDatabase;
let google: FakeGoogle;
let scope: DataScope;

beforeEach(async () => {
  testDb = openTestDatabase();
  await migrateDatabase(testDb.db);
  mockDatabase = testDb.db;
  google = new FakeGoogle();
  google.addAccount(ALICE, 'alice@example.com');
  const authorizer = new FakeAuthorizer(google, [ALICE]);
  mockServices = { authorizer, fetch: google.fetch };
  const state = await connectGoogle({ db: testDb.db, authorizer, fetch: google.fetch }, { interactive: true });
  if (state.kind !== 'ready') throw new Error('setup failed');
  scope = { accountId: ALICE, spreadsheetId: state.spreadsheetId };
  mockOnline = true;
  mockIds = 0;
  testDb.raw.prepare("UPDATE app_settings SET last_successful_sync_at = '2026-11-20T09:30:00.000Z' WHERE id = 1").run();
  google.log.length = 0;
});

afterEach(() => {
  testDb.close();
  mockDatabase = null;
  mockServices = null;
});

async function openAddIncome() {
  await renderRouter('src/app');
  await fireEvent.press(await screen.findByTestId('tab-add-income'));
  return screen.findByTestId('income-form');
}

async function fill(amount = '2500', payer = 'Employer', what = 'Salary') {
  await fireEvent.changeText(screen.getByLabelText('Income amount in AUD'), amount);
  await fireEvent.changeText(screen.getByLabelText('Who paid'), payer);
  await fireEvent.changeText(screen.getByLabelText('What the income was for'), what);
}

describe('Add income', () => {
  test('a new tab with amount, who paid, what and the date (today by default)', async () => {
    await openAddIncome();
    expect(screen.getByLabelText('Income amount in AUD')).toHaveProp('keyboardType', 'decimal-pad');
    expect(screen.getByLabelText('Who paid')).toBeOnTheScreen();
    expect(screen.getByLabelText('What the income was for')).toBeOnTheScreen();
    expect(screen.getByTestId('income-date-button')).toHaveTextContent(/^Today · /);
    // Add expense is unchanged and still the first tab.
    await fireEvent.press(screen.getByTestId('tab-add-expense'));
    expect(await screen.findByTestId('expense-form')).toBeOnTheScreen();
  });

  test('says what is missing and saves nothing until every field is filled', async () => {
    await openAddIncome();
    await fireEvent.press(screen.getByTestId('save-income'));

    expect(screen.getByTestId('income-amount-error')).toHaveTextContent('Enter an amount.');
    expect(screen.getByTestId('income-payer-error')).toHaveTextContent('Enter who paid.');
    expect(screen.getByTestId('income-description-error')).toHaveTextContent('Enter what it was for.');
    expect(google.requests('POST', ':append')).toEqual([]);
  });

  test('saves to this year’s income tab, confirms, and clears the form', async () => {
    await openAddIncome();
    await fill();

    await fireEvent.press(screen.getByTestId('save-income'));

    expect(await screen.findByTestId('income-confirmation')).toHaveTextContent('Saved to Google Sheets.');
    expect(google.yearRows(scope.spreadsheetId, `Income ${thisYear}`)).toEqual([[today, 'Employer', 'Salary', 2500, 'uuid-1']]);
    expect(google.tabTitles(scope.spreadsheetId)).not.toContain(thisYear);
    expect(screen.getByLabelText('Who paid')).toHaveProp('value', '');
  });

  test('offline: kept on the phone and listed until it can be sent', async () => {
    mockOnline = false;
    await openAddIncome();
    await fill('45', 'Alex', 'Shared dinner');

    await fireEvent.press(screen.getByTestId('save-income'));

    expect(await screen.findByTestId('income-confirmation')).toHaveTextContent('Saved on this phone. It will be sent to Google Sheets automatically.');
    expect(within(screen.getByTestId('pending-income')).getByText(/Alex · Shared dinner · \$45\.00/)).toBeOnTheScreen();
    expect(google.log).toEqual([]);
  });
});

describe('My spending', () => {
  async function openMySpending() {
    await renderRouter('src/app');
    await fireEvent.press(await screen.findByTestId('tab-my-spending'));
    return screen.findByTestId('spending-results');
  }

  test('shows the period’s income and expenses, the current balance, and income by source', async () => {
    await insertConfirmedExpense(testDb.db, scope, { expenseId: 'e1', purchaseDate: today, description: 'Rent', amountMinor: 80_000, category: 'Bills' });
    await replaceIncomeCache(testDb.db, scope, [
      { incomeId: 'i1', receivedDate: today, payer: 'Employer', description: 'Salary', amountMinor: 250_000 },
      { incomeId: 'i2', receivedDate: today, payer: 'Alex', description: 'Refund', amountMinor: 5_000 },
    ]);

    await openMySpending();

    expect(await screen.findByTestId('current-balance')).toHaveTextContent('$1,750.00');
    expect(screen.getByTestId('income-total')).toHaveTextContent('$2,550.00');
    expect(screen.getByTestId('period-total')).toHaveTextContent('$800.00');
    expect(screen.getByTestId('income-source-employer')).toHaveTextContent(/Employer\$2,500\.00/);
    expect(screen.getByTestId('income-source-alex')).toHaveTextContent(/Alex\$50\.00/);
    expect(screen.getByTestId('category-row-Bills')).toHaveTextContent(/\$800\.00 · 100\.0%/);
  });

  test('spending with no income this period: a negative balance and an empty income section', async () => {
    await insertConfirmedExpense(testDb.db, scope, { expenseId: 'e1', purchaseDate: today, description: 'Rent', amountMinor: 30_000, category: 'Bills' });
    await replaceIncomeCache(testDb.db, scope, [
      { incomeId: 'old', receivedDate: addDays(today, -400), payer: 'Employer', description: 'Salary', amountMinor: 100 },
    ]);

    await openMySpending();

    expect(screen.getByTestId('income-total')).toHaveTextContent('$0.00');
    expect(await screen.findByTestId('current-balance')).toHaveTextContent('−$299.00');
    expect(screen.getByTestId('income-empty')).toHaveTextContent('No income in this period.');

    await fireEvent.press(screen.getByTestId('income-period-all'));
    expect(await screen.findByTestId('income-source-employer')).toHaveTextContent(/Employer\$1\.00/);
  });
});
