import { fireEvent, renderRouter, screen, waitFor, within } from 'expo-router/testing-library';
import { Dimensions } from 'react-native';

import { FakeAuthorizer, FakeGoogle } from '../test/fakeGoogle';
import { openTestDatabase, type TestDatabase } from '../test/sqliteTestDatabase';

import { insertConfirmedExpense } from '@/db/confirmedExpenses';
import * as incomeDb from '@/db/income';
import { replaceIncomeCache } from '@/db/income';
import { migrateDatabase } from '@/db/migrations';
import type { SqlDatabase } from '@/db/sql';
import { addDays, todayLocalDate } from '@/domain/dates';
import type { DataScope } from '@/domain/expense';
import { INCOME_COLUMNS } from '@/domain/sheetContract';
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

let mockIds = 0;
jest.mock('@/sync/platform', () => ({
  createPlatformServices: () => ({
    isOnline: async () => true,
    onConnectivityRegained: () => () => undefined,
    newId: () => `uuid-${(mockIds += 1)}`,
    now: () => Date.now(),
  }),
}));

const ALICE = 'sub-alice';
const DEFAULT_WINDOW = Dimensions.get('window');
const today = todayLocalDate();
// Always in an earlier year than today.
const lastYear = addDays(today, -400);

let testDb: TestDatabase;
let google: FakeGoogle;
let scope: DataScope;
let n = 0;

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
  mockIds = 0;
  n = 0;
  testDb.raw.prepare("UPDATE app_settings SET last_successful_sync_at = '2026-11-20T09:30:00.000Z' WHERE id = 1").run();
  google.log.length = 0;
});

afterEach(() => {
  testDb.close();
  mockDatabase = null;
  mockServices = null;
  jest.restoreAllMocks();
  Dimensions.set({ window: DEFAULT_WINDOW, screen: DEFAULT_WINDOW });
});

async function expense(date: string, amountMinor: number, category = 'Bills') {
  n += 1;
  await insertConfirmedExpense(testDb.db, scope, { expenseId: `e${n}`, purchaseDate: date as never, description: 'x', amountMinor, category });
}

/** The example: $3,000 income and $1,400 expenses recorded across years; $2,000 and $800 this year. */
async function seedExample() {
  await replaceIncomeCache(testDb.db, scope, [
    { incomeId: 'i1', receivedDate: lastYear, payer: 'Old job', description: 'Salary', amountMinor: 100_000 },
    { incomeId: 'i2', receivedDate: today, payer: 'Pholklore', description: 'Salary', amountMinor: 200_000 },
  ]);
  await expense(lastYear, 60_000);
  await expense(today, 80_000);
}

async function openMySpending() {
  await renderRouter('src/app');
  await fireEvent.press(await screen.findByTestId('tab-my-spending'));
  await screen.findByTestId('spending-results');
  return screen.findByTestId('current-balance');
}

const cards = () => [screen.getByTestId('income-total').props.children, screen.getByTestId('period-total').props.children];
const sources = () =>
  within(screen.getByTestId('income-card'))
    .queryAllByTestId(/^income-source-/)
    .map((row) => String(row.props.testID).slice('income-source-'.length));

describe('Current balance', () => {
  test('the example: cards follow the selected period, Current balance stays $1,600 whatever the filter', async () => {
    await seedExample();
    await openMySpending();

    expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,600.00');
    expect(screen.getByText('Based on recorded income and expenses.')).toBeOnTheScreen();
    expect(cards()).toEqual(['$2,000.00', '$800.00']); // this month

    await fireEvent.press(screen.getByTestId('period-year'));
    await waitFor(() => expect(screen.getByTestId('period-label')).toHaveTextContent(today.slice(0, 4)));
    expect(cards()).toEqual(['$2,000.00', '$800.00']);
    expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,600.00');

    await fireEvent.press(screen.getByTestId('period-all'));
    expect(await screen.findByText('$3,000.00')).toBeOnTheScreen();
    expect(cards()).toEqual(['$3,000.00', '$1,400.00']);
    expect(screen.getByTestId('category-row-Bills')).toHaveTextContent(/\$1,400\.00 · 100\.0%/);
    expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,600.00');

    await fireEvent.press(screen.getByTestId('period-day'));
    await fireEvent.press(screen.getByTestId('period-previous'));
    expect(await screen.findByText('No confirmed expenses in this period.')).toBeOnTheScreen();
    expect(cards()).toEqual(['$0.00', '$0.00']);
    expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,600.00');
  });

  test('a record dated after today is left out until its date arrives', async () => {
    await seedExample();
    await expense(addDays(today, 2), 50_000);
    await openMySpending();
    expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,600.00');
  });

  test('with no records, the balance shows $0.00 once loaded', async () => {
    await openMySpending();
    expect(screen.getByTestId('current-balance')).toHaveTextContent('$0.00');
  });

  test('while loading, no balance figure is shown (never a $0.00 that looks real)', async () => {
    jest.spyOn(incomeDb, 'currentBalance').mockReturnValue(new Promise(() => undefined));
    await seedExample();
    await renderRouter('src/app');
    await fireEvent.press(await screen.findByTestId('tab-my-spending'));

    expect(await screen.findByTestId('current-balance-loading')).toBeOnTheScreen();
    expect(screen.queryByTestId('current-balance')).toBeNull();
  });

  test('large amounts stay on one line on a narrow phone with large text', async () => {
    const narrow = { width: 320, height: 640, scale: 2, fontScale: 2 };
    Dimensions.set({ window: narrow, screen: narrow });
    await replaceIncomeCache(testDb.db, scope, [
      { incomeId: 'big', receivedDate: today, payer: 'Lottery', description: 'Win', amountMinor: 1_234_567_890 },
    ]);
    await openMySpending();

    const balance = screen.getByTestId('current-balance');
    expect(balance).toHaveTextContent('$12,345,678.90');
    expect(balance.props.numberOfLines).toBe(1);
    expect(balance.props.adjustsFontSizeToFit).toBe(true);
    expect(screen.getByTestId('income-total').props.adjustsFontSizeToFit).toBe(true);
  });
});

describe('Income by source', () => {
  test('one row per payer with its total; case and spaces ignored; newest payer first', async () => {
    await replaceIncomeCache(testDb.db, scope, [
      { incomeId: 'a1', receivedDate: addDays(today, -1), payer: 'Pholklore', description: 'Week 1', amountMinor: 150_000 },
      { incomeId: 'a2', receivedDate: today, payer: 'Pholklore', description: 'Week 2', amountMinor: 150_000 },
      { incomeId: 'b1', receivedDate: addDays(today, -2), payer: 'ATO', description: 'Refund', amountMinor: 10_000 },
      { incomeId: 'b2', receivedDate: addDays(today, -3), payer: ' ato ', description: 'Refund', amountMinor: 5_000 },
      { incomeId: 'c1', receivedDate: addDays(today, -2), payer: 'A.T.O.', description: 'Other', amountMinor: 1 },
    ]);
    await openMySpending();
    await fireEvent.press(screen.getByTestId('income-period-all'));

    expect(sources()).toEqual(['pholklore', 'a.t.o.', 'ato']);
    expect(screen.getByTestId('income-source-pholklore')).toHaveTextContent('Pholklore$3,000.00');
    expect(screen.getByTestId('income-source-ato')).toHaveTextContent('ATO$150.00');
    expect(screen.getByTestId('income-source-a.t.o.')).toHaveTextContent('A.T.O.$0.01');
    // No individual payments, dates or descriptions.
    expect(screen.queryByText(/Week 1|Week 2|Refund/)).toBeNull();
  });

  test('Month / Year / All time filters, independent of the report filter', async () => {
    await seedExample();
    await openMySpending();
    expect(screen.queryByTestId('income-period-day')).toBeNull();
    expect(sources()).toEqual(['pholklore']); // this month

    // Changing the report period does not move the income section…
    await fireEvent.press(screen.getByTestId('period-all'));
    await screen.findByText('$3,000.00');
    expect(sources()).toEqual(['pholklore']);

    // …and changing the income section does not move the report cards.
    await fireEvent.press(screen.getByTestId('income-period-all'));
    expect(sources()).toEqual(['pholklore', 'old job']);
    expect(cards()).toEqual(['$3,000.00', '$1,400.00']);

    await fireEvent.press(screen.getByTestId('income-period-year'));
    expect(sources()).toEqual(['pholklore']);
    await fireEvent.press(screen.getByTestId('income-period-previous'));
    expect(sources()).toEqual(['old job']);
    expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,600.00');
  });

  test('a payment from an existing payer adds to its row; a new payer gets a new row', async () => {
    await replaceIncomeCache(testDb.db, scope, [
      { incomeId: 'a1', receivedDate: today, payer: 'Pholklore', description: 'Week 1', amountMinor: 150_000 },
    ]);
    await renderRouter('src/app');

    for (const [payer, amount] of [
      ['pholklore ', '50'],
      ['New Client', '20'],
    ] as const) {
      await fireEvent.press(await screen.findByTestId('tab-add-income'));
      await fireEvent.changeText(await screen.findByLabelText('Income amount in AUD'), amount);
      await fireEvent.changeText(screen.getByLabelText('Who paid'), payer);
      await fireEvent.changeText(screen.getByLabelText('What the income was for'), 'Work');
      await fireEvent.press(screen.getByTestId('save-income'));
      await screen.findByTestId('income-confirmation');
    }
    await fireEvent.press(screen.getByTestId('tab-my-spending'));
    await screen.findByTestId('current-balance');

    expect(sources()).toEqual(['new client', 'pholklore']);
    expect(screen.getByTestId('income-source-pholklore')).toHaveTextContent(/^Pholklore\$1,550\.00$/);
    expect(screen.getByTestId('income-source-new client')).toHaveTextContent('New Client$20.00');
    expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,570.00');
    // Every payment is still its own row in Google Sheets.
    expect(google.yearRows(scope.spreadsheetId, `Income ${today.slice(0, 4)}`)).toHaveLength(2);
  });
});

test('refreshing twice never double-counts income, expenses or the balance', async () => {
  google.seedExpenseRows(scope.spreadsheetId, [[today, 'Rent', 800, 'Bills', 'x1']]);
  google.userEditYear(scope.spreadsheetId, `Income ${today.slice(0, 4)}`, (rows) => {
    rows[0] = [...INCOME_COLUMNS];
    rows.push([today, 'Pholklore', 'Salary', 1500, 'y1'], [today, 'Pholklore', 'Bonus', 500, 'y2']);
  });
  await openMySpending();

  for (let i = 0; i < 2; i += 1) {
    await fireEvent.press(screen.getByTestId('refresh'));
    await screen.findByText(/^Last refreshed /);
  }

  expect(await screen.findByText('$1,200.00')).toBeOnTheScreen();
  expect(screen.getByTestId('current-balance')).toHaveTextContent('$1,200.00');
  expect(cards()).toEqual(['$2,000.00', '$800.00']);
  expect(screen.getByTestId('income-source-pholklore')).toHaveTextContent(/^Pholklore\$2,000\.00$/);
  expect(google.yearRows(scope.spreadsheetId, today.slice(0, 4))).toHaveLength(1);
});
