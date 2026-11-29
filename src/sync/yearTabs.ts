import {
  a1Range,
  EXPENSE_COLUMNS,
  EXPENSE_SORT_COLUMNS,
  HEADER_RANGE_COLUMNS,
  INCOME_COLUMNS,
  inspectExpensesTab,
  inspectTabHeader,
  isIncomeTabTitle,
  isYearTabTitle,
  PROBE_RANGE_COLUMNS,
  type TabInspection,
} from '@/domain/sheetContract';
import { GoogleApiError } from '@/google/http';
import type { GoogleSession } from '@/google/session';
import { batchUpdate, getTabs, getValues, updateValues, type TabWithSize } from '@/google/sheets';

/** A yearly tab whose header has been checked (or just written). */
export interface YearTab {
  readonly sheetId: number;
  readonly title: string;
  /** Rows in the grid (upper bound for reading), when known. */
  readonly rowCount: number | null;
}

/** A tab named after the year whose row 1 is not the expense header: never written to or read. */
export class YearTabChangedError extends Error {
  constructor(readonly title: string) {
    super('A yearly tab has an unexpected header');
    this.name = 'YearTabChangedError';
  }
}

/** A kind of yearly tab: which titles it uses and which header row it has. */
export interface YearTabKind {
  readonly isTitle: (title: string) => boolean;
  readonly columns: readonly string[];
  readonly inspect: (probe: readonly (readonly unknown[])[]) => TabInspection;
}

/** Expense tabs: "2026", "2025", … */
export const EXPENSE_TABS: YearTabKind = { isTitle: isYearTabTitle, columns: EXPENSE_COLUMNS, inspect: inspectExpensesTab };

/** Income tabs: "Income 2026", "Income 2025", … */
export const INCOME_TABS: YearTabKind = {
  isTitle: isIncomeTabTitle,
  columns: INCOME_COLUMNS,
  inspect: (probe) => inspectTabHeader(INCOME_COLUMNS, probe),
};

async function inspect(session: GoogleSession, spreadsheetId: string, title: string, kind: YearTabKind) {
  return kind.inspect(await getValues(session, spreadsheetId, a1Range(title, PROBE_RANGE_COLUMNS)));
}

async function writeHeader(session: GoogleSession, spreadsheetId: string, title: string, kind: YearTabKind): Promise<void> {
  await updateValues(session, spreadsheetId, a1Range(title, HEADER_RANGE_COLUMNS), [[...kind.columns]]);
}

const toYearTab = (tab: TabWithSize): YearTab => ({ sheetId: tab.sheetId, title: tab.title, rowCount: tab.rowCount });

/**
 * The tab for `title` (a year such as "2026"), ready to append to. An
 * existing tab is reused if its header is right (an empty one gets the
 * header); a missing one is created with the header and a frozen first row.
 * If another write created it in the meantime, that tab is used rather than
 * a second one. A tab with any other header is refused (YearTabChangedError).
 */
export async function ensureYearTab(
  session: GoogleSession,
  spreadsheetId: string,
  title: string,
  kind: YearTabKind = EXPENSE_TABS,
): Promise<YearTab> {
  if (!kind.isTitle(title)) throw new Error('Not a yearly tab title');
  const existing = (await getTabs(session, spreadsheetId)).find((t) => t.title === title);
  if (existing !== undefined) {
    const state = await inspect(session, spreadsheetId, title, kind);
    if (state.kind === 'invalid') throw new YearTabChangedError(title);
    if (state.kind === 'empty') await writeHeader(session, spreadsheetId, title, kind);
    return toYearTab(existing);
  }

  let sheetId: number | undefined;
  try {
    const reply = await batchUpdate(session, spreadsheetId, [
      { addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } },
    ]);
    const id = reply.replies?.[0]?.addSheet?.properties?.sheetId;
    sheetId = typeof id === 'number' ? id : undefined;
  } catch (error) {
    // Sheets refuses a duplicate title: someone else created it just now. Use theirs.
    if (!(error instanceof GoogleApiError && error.kind === 'bad_request')) throw error;
    const raced = (await getTabs(session, spreadsheetId)).find((t) => t.title === title);
    if (raced === undefined) throw error;
    return ensureYearTab(session, spreadsheetId, title, kind);
  }
  if (sheetId === undefined) throw new Error('Sheets did not return the new tab');
  await writeHeader(session, spreadsheetId, title, kind);
  return { sheetId, title, rowCount: null };
}

/**
 * Every yearly tab to read, oldest year first: titled as a year, with the
 * expense header (or still completely empty). The original "Expenses" tab
 * and any other tab are not included. A year tab whose header was changed
 * stops the read (YearTabChangedError) rather than being skipped, so a
 * refresh never silently drops that year's expenses from the totals.
 */
export async function listYearTabs(
  session: GoogleSession,
  spreadsheetId: string,
  kind: YearTabKind = EXPENSE_TABS,
): Promise<YearTab[]> {
  const candidates = (await getTabs(session, spreadsheetId))
    .filter((t) => kind.isTitle(t.title))
    .sort((a, b) => (a.title < b.title ? -1 : 1));
  for (const tab of candidates) {
    if ((await inspect(session, spreadsheetId, tab.title, kind)).kind === 'invalid') throw new YearTabChangedError(tab.title);
  }
  return candidates.map(toYearTab);
}

export type SortOutcome = 'sorted' | 'missing' | 'changed';

/**
 * Sorts a yearly tab's expense rows by Date, newest first. Row 1 (the
 * header) stays put, and columns A–E move together, so every field of an
 * expense — its Expense ID included — stays on one row. Dates are written as
 * YYYY-MM-DD text, so text order is date order.
 */
export async function sortYearTab(
  session: GoogleSession,
  spreadsheetId: string,
  title: string,
  kind: YearTabKind = EXPENSE_TABS,
): Promise<SortOutcome> {
  const tab = (await getTabs(session, spreadsheetId)).find((t) => t.title === title);
  if (tab === undefined) return 'missing';
  if ((await inspect(session, spreadsheetId, title, kind)).kind === 'invalid') return 'changed';
  await batchUpdate(session, spreadsheetId, [
    {
      sortRange: {
        range: { sheetId: tab.sheetId, startRowIndex: 1, ...EXPENSE_SORT_COLUMNS },
        sortSpecs: [{ dimensionIndex: 0, sortOrder: 'DESCENDING' }],
      },
    },
  ]);
  return 'sorted';
}
