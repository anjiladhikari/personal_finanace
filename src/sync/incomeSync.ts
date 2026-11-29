import { dataScopeOf, getAppSettings, isSetupComplete } from '@/db/appSettings';
import {
  clearIncomeSort,
  confirmIncome,
  listIncomeSorts,
  listPendingIncome,
  markIncomeSending,
  markIncomeSortNeeded,
  markInterruptedIncomeAsUncertain,
  replaceIncomeCache,
  setIncomeState,
} from '@/db/income';
import type { SqlDatabase } from '@/db/sql';
import { parseIncomeRow, toIncomeSheetRow, type IncomeRecord } from '@/domain/income';
import { a1Range, HEADER_RANGE_COLUMNS, incomeTabTitle } from '@/domain/sheetContract';
import { ATTEMPT_TIMEOUT_MS, settledAt } from '@/domain/submissionPolicy';
import { AuthorizationError, type GoogleAuthorizer } from '@/google/authorization';
import { GoogleApiError, type FetchLike } from '@/google/http';
import { ReconnectRequiredError } from '@/google/session';
import { appendRow, getTabs, getValues } from '@/google/sheets';

import { accessFailure, openSheetAccess } from './sheetAccess';
import { ensureYearTab, INCOME_TABS, listYearTabs, sortYearTab } from './yearTabs';

export interface IncomeSyncDeps {
  readonly db: SqlDatabase;
  readonly authorizer: GoogleAuthorizer;
  readonly fetch: FetchLike;
  readonly isOnline: () => Promise<boolean>;
  readonly now: () => number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ID_COLUMN = 4;

/** True only when the failure proves the row was not written (so sending again cannot duplicate it). */
function provenNotWritten(error: unknown): boolean {
  if (error instanceof ReconnectRequiredError || error instanceof AuthorizationError) return true;
  return (
    error instanceof GoogleApiError &&
    ['bad_request', 'unauthorized', 'forbidden', 'not_found', 'rate_limited'].includes(error.kind)
  );
}

/**
 * Sends income saved on this phone to the yearly income tab of its received
 * date ("Income 2026"), then sorts that tab newest first. Same safeguards as
 * expenses: an attempt whose outcome is unknown is looked up by Income ID
 * before it is ever sent again, so retries never create a second row.
 * Returns true if something is still waiting and worth retrying soon.
 */
export async function syncIncome(deps: IncomeSyncDeps): Promise<boolean> {
  const { db } = deps;
  const settings = await getAppSettings(db);
  const scope = dataScopeOf(settings);
  if (!isSetupComplete(settings) || scope === null) return false;

  await markInterruptedIncomeAsUncertain(db);
  const items = await listPendingIncome(db, scope);
  const sorts = await listIncomeSorts(db, scope.spreadsheetId);
  if (items.length === 0 && sorts.length === 0) return false;

  if (!(await deps.isOnline())) {
    for (const item of items) if (item.state === 'pending') await setIncomeState(db, item.incomeId, 'pending', 'offline');
    return false; // the connectivity trigger resumes
  }

  const access = await openSheetAccess(deps, settings, scope);
  if (access.kind !== 'ready') {
    for (const item of items) await setIncomeState(db, item.incomeId, item.state, access.error.code);
    return access.kind === 'retry_later';
  }
  const { session } = access;

  // 1. Income whose last send may have reached Google: find it by ID first.
  const uncertain = items.filter((item) => item.state === 'uncertain');
  if (uncertain.length > 0) {
    try {
      const titles = new Set((await getTabs(session, scope.spreadsheetId)).map((t) => t.title));
      const rowsByTab = new Map<string, unknown[][]>();
      for (const title of new Set(uncertain.map((item) => incomeTabTitle(item.receivedDate)))) {
        rowsByTab.set(title, titles.has(title) ? await getValues(session, scope.spreadsheetId, a1Range(title, 'A2:E')) : []);
      }
      for (const item of uncertain) {
        const rows = rowsByTab.get(incomeTabTitle(item.receivedDate)) ?? [];
        const match = rows.find((row) => String(row[ID_COLUMN] ?? '').trim() === item.incomeId);
        if (match !== undefined) {
          await confirmIncome(db, scope, parseIncomeRow(match, settings.currency.minorUnits) ?? item);
        } else if (deps.now() >= settledAt(item.lastAttemptAt)) {
          await setIncomeState(db, item.incomeId, 'pending', null);
        }
      }
    } catch (error) {
      for (const item of uncertain) await setIncomeState(db, item.incomeId, 'uncertain', accessFailure(error).error.code);
      return true;
    }
  }

  // 2. Send what is pending, each into the tab of its own received year.
  for (const item of await listPendingIncome(db, scope)) {
    if (item.state !== 'pending') continue;
    const title = incomeTabTitle(item.receivedDate);
    try {
      await ensureYearTab(session, scope.spreadsheetId, title, INCOME_TABS);
    } catch (error) {
      const failure = accessFailure(error);
      await setIncomeState(db, item.incomeId, 'pending', failure.error.code);
      return failure.kind === 'retry_later';
    }
    await markIncomeSortNeeded(db, scope.spreadsheetId, title);
    await markIncomeSending(db, item.incomeId, iso(deps.now()));
    try {
      await appendRow(
        session,
        scope.spreadsheetId,
        a1Range(title, HEADER_RANGE_COLUMNS),
        toIncomeSheetRow(item.incomeId, item, settings.currency.minorUnits),
        ATTEMPT_TIMEOUT_MS,
      );
    } catch (error) {
      await setIncomeState(db, item.incomeId, provenNotWritten(error) ? 'pending' : 'uncertain', accessFailure(error).error.code);
      return true;
    }
    await confirmIncome(db, scope, item);
  }

  // 3. Sort the tabs written to (and any whose sort failed earlier), newest first.
  for (const title of await listIncomeSorts(db, scope.spreadsheetId)) {
    try {
      await sortYearTab(session, scope.spreadsheetId, title, INCOME_TABS);
      await clearIncomeSort(db, scope.spreadsheetId, title);
    } catch {
      return true;
    }
  }
  return (await listPendingIncome(db, scope)).length > 0;
}

/**
 * Reloads confirmed income from every yearly income tab. Changes nothing
 * locally if any read fails. Returns whether it succeeded.
 */
export async function refreshIncome(deps: IncomeSyncDeps): Promise<boolean> {
  const settings = await getAppSettings(deps.db);
  const scope = dataScopeOf(settings);
  if (!isSetupComplete(settings) || scope === null) return false;
  if (!(await deps.isOnline())) return false;
  const access = await openSheetAccess(deps, settings, scope);
  if (access.kind !== 'ready') return false;
  try {
    const records = new Map<string, IncomeRecord>();
    for (const tab of await listYearTabs(access.session, scope.spreadsheetId, INCOME_TABS)) {
      for (const cells of await getValues(access.session, scope.spreadsheetId, a1Range(tab.title, 'A2:E'))) {
        const record = parseIncomeRow(cells, settings.currency.minorUnits);
        if (record !== null && !records.has(record.incomeId)) records.set(record.incomeId, record);
      }
    }
    await replaceIncomeCache(deps.db, scope, [...records.values()]);
    return true;
  } catch {
    return false;
  }
}
