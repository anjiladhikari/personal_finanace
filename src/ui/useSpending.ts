import { useEffect, useState, useSyncExternalStore } from 'react';

import { onSubmissionsChanged } from '@/db/changes';
import { useDatabase } from '@/db/DatabaseContext';
import { listSheetIssues, type StoredSheetIssue } from '@/db/ledgerCache';
import { analyzeIncome, currentBalance, listPendingIncome, type CurrentBalance, type IncomeAnalysis, type PendingIncome } from '@/db/income';
import { countPendingSubmissions } from '@/db/pendingSubmissions';
import { analyzeSpending, type SpendingAnalysis } from '@/db/spendingAnalysis';
import { todayLocalDate, type Period } from '@/domain/dates';
import type { DataScope } from '@/domain/expense';
import type { SubmissionEngine, SyncStatus } from '@/sync/submissions';

export type AnalysisState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly analysis: SpendingAnalysis; readonly issues: readonly StoredSheetIssue[] }
  | { readonly status: 'error' };

/**
 * Spending for a period from the local cache only. Re-reads when the period
 * changes or local data changes (save confirmed, refresh committed).
 */
export function useSpendingAnalysis(scope: DataScope, period: Period): AnalysisState {
  const db = useDatabase();
  const [state, setState] = useState<AnalysisState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    const load = () => {
      Promise.all([analyzeSpending(db, scope, period), listSheetIssues(db, scope)]).then(
        ([analysis, issues]) => active && setState({ status: 'ready', analysis, issues }),
        () => active && setState({ status: 'error' }),
      );
    };
    load();
    const unsubscribe = onSubmissionsChanged(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [db, scope, period]);

  return state;
}

export function useSyncStatus(engine: SubmissionEngine): SyncStatus {
  return useSyncExternalStore(
    (onChange) => engine.onSyncStatus(() => onChange()),
    () => engine.getSyncStatus(),
  );
}

/** Expenses saved on this phone that Google has not confirmed yet (null while loading). */
export function usePendingCount(scope: DataScope): number | null {
  const db = useDatabase();
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      countPendingSubmissions(db, scope.accountId).then(
        (n) => active && setCount(n),
        () => undefined,
      );
    };
    load();
    const unsubscribe = onSubmissionsChanged(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [db, scope]);

  return count;
}

/** Confirmed income for a period from the local copy (no network), newest first. */
export function useIncomeAnalysis(scope: DataScope, period: Period): IncomeAnalysis | null {
  const db = useDatabase();
  const [state, setState] = useState<IncomeAnalysis | null>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      analyzeIncome(db, scope, period).then(
        (analysis) => active && setState(analysis),
        () => undefined,
      );
    };
    load();
    const unsubscribe = onSubmissionsChanged(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [db, scope, period]);

  return state;
}

/** Income saved on this phone that Google has not confirmed yet. */
export function usePendingIncome(scope: DataScope | null): readonly PendingIncome[] {
  const db = useDatabase();
  const [items, setItems] = useState<readonly PendingIncome[]>([]);

  useEffect(() => {
    if (scope === null) return undefined;
    let active = true;
    const load = () => {
      listPendingIncome(db, scope).then(
        (rows) => active && setItems(rows),
        () => undefined,
      );
    };
    load();
    const unsubscribe = onSubmissionsChanged(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [db, scope]);

  return scope === null ? [] : items;
}

export type BalanceState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly balance: CurrentBalance }
  | { readonly status: 'error' };

/**
 * Current balance from the local records (no network), independent of any
 * report filter. Re-read when local records change (save confirmed, refresh).
 */
export function useCurrentBalance(scope: DataScope): BalanceState {
  const db = useDatabase();
  const [state, setState] = useState<BalanceState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    const load = () => {
      currentBalance(db, scope, todayLocalDate()).then(
        (balance) => active && setState({ status: 'ready', balance }),
        () => active && setState({ status: 'error' }),
      );
    };
    load();
    const unsubscribe = onSubmissionsChanged(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [db, scope]);

  return state;
}
