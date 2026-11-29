import { DiagnosticError } from '@/diagnostics/log';

import type { SqlDatabase } from './sql';

export interface Migration {
  readonly version: number;
  readonly name: string;
  /** Constant DDL/DML. Each migration runs in one transaction. */
  readonly statements: readonly string[];
}

// Shared CHECK fragments (constant text, no user input).
const LOCAL_DATE_CHECK = (column: string) => `CHECK (date(${column}) IS ${column})`;
const UTC_TIMESTAMP_GLOB =
  "'[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'";

/**
 * Append-only list. Never edit a released migration; add a new version.
 *
 * Credentials (OAuth tokens) are deliberately absent from every table: the
 * Google authorization SDK caches and refreshes them. Only the account's
 * stable identifier is stored here.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    statements: [
      `CREATE TABLE IF NOT EXISTS app_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        schema_version INTEGER NOT NULL CHECK (schema_version >= 0),
        currency_code TEXT NOT NULL CHECK (currency_code GLOB '[A-Z][A-Z][A-Z]'),
        currency_minor_units INTEGER NOT NULL CHECK (currency_minor_units BETWEEN 0 AND 4),
        google_account_id TEXT CHECK (google_account_id IS NULL OR length(google_account_id) > 0),
        spreadsheet_id TEXT CHECK (spreadsheet_id IS NULL OR length(spreadsheet_id) > 0),
        expenses_sheet_id INTEGER CHECK (expenses_sheet_id IS NULL OR expenses_sheet_id >= 0),
        last_successful_sync_at TEXT CHECK (
          last_successful_sync_at IS NULL OR last_successful_sync_at GLOB ${UTC_TIMESTAMP_GLOB}
        ),
        CHECK (spreadsheet_id IS NULL OR google_account_id IS NOT NULL),
        CHECK (expenses_sheet_id IS NULL OR spreadsheet_id IS NOT NULL)
      ) STRICT`,
      // Provisional V1 currency: AUD with 2 minor units.
      `INSERT OR IGNORE INTO app_settings (id, schema_version, currency_code, currency_minor_units)
       VALUES (1, 0, 'AUD', 2)`,

      `CREATE TABLE IF NOT EXISTS confirmed_expenses (
        expense_id TEXT PRIMARY KEY NOT NULL CHECK (length(expense_id) > 0),
        account_id TEXT NOT NULL CHECK (length(account_id) > 0),
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        purchase_date TEXT NOT NULL ${LOCAL_DATE_CHECK('purchase_date')},
        description TEXT NOT NULL,
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        category TEXT NOT NULL CHECK (length(category) > 0)
      ) STRICT`,
      `CREATE INDEX IF NOT EXISTS confirmed_expenses_scope_date
       ON confirmed_expenses (account_id, spreadsheet_id, purchase_date)`,

      `CREATE TABLE IF NOT EXISTS pending_submissions (
        submission_id TEXT PRIMARY KEY NOT NULL CHECK (length(submission_id) > 0),
        account_id TEXT NOT NULL CHECK (length(account_id) > 0),
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        purchase_date TEXT NOT NULL ${LOCAL_DATE_CHECK('purchase_date')},
        description TEXT NOT NULL,
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        category TEXT NOT NULL CHECK (length(category) > 0),
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'sending', 'uncertain', 'blocked')),
        created_at TEXT NOT NULL CHECK (created_at GLOB ${UTC_TIMESTAMP_GLOB}),
        last_attempt_at TEXT CHECK (last_attempt_at IS NULL OR last_attempt_at GLOB ${UTC_TIMESTAMP_GLOB}),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code GLOB '[a-z]*'),
        last_error_http_status INTEGER CHECK (
          last_error_http_status IS NULL OR last_error_http_status BETWEEN 100 AND 599
        )
      ) STRICT`,
      `CREATE INDEX IF NOT EXISTS pending_submissions_scope_date
       ON pending_submissions (account_id, spreadsheet_id, purchase_date)`,
      `CREATE INDEX IF NOT EXISTS pending_submissions_state
       ON pending_submissions (state)`,
      // The payload is what gets appended to Sheets on every retry, so it must
      // never change after the row is created.
      `CREATE TRIGGER IF NOT EXISTS pending_submissions_payload_immutable
       BEFORE UPDATE ON pending_submissions
       FOR EACH ROW
       WHEN NEW.submission_id IS NOT OLD.submission_id
         OR NEW.account_id IS NOT OLD.account_id
         OR NEW.spreadsheet_id IS NOT OLD.spreadsheet_id
         OR NEW.purchase_date IS NOT OLD.purchase_date
         OR NEW.description IS NOT OLD.description
         OR NEW.amount_minor IS NOT OLD.amount_minor
         OR NEW.category IS NOT OLD.category
         OR NEW.created_at IS NOT OLD.created_at
       BEGIN
         SELECT RAISE(ABORT, 'pending submission payload is immutable');
       END`,
    ],
  },
  {
    version: 2,
    name: 'google_account_binding',
    statements: [
      // Email is kept only as the account hint for Google's authorization
      // request and for display. The identity key stays google_account_id.
      `ALTER TABLE app_settings ADD COLUMN google_account_email TEXT
         CHECK (google_account_email IS NULL OR length(google_account_email) > 0)`,
      // Pending rows may move to a replacement spreadsheet (e.g. the old file
      // was deleted), but only within the bound account, and never to
      // another account. Everything else in the payload stays immutable.
      `DROP TRIGGER IF EXISTS pending_submissions_payload_immutable`,
      `CREATE TRIGGER pending_submissions_payload_immutable
       BEFORE UPDATE ON pending_submissions
       FOR EACH ROW
       WHEN NEW.submission_id IS NOT OLD.submission_id
         OR NEW.account_id IS NOT OLD.account_id
         OR NEW.purchase_date IS NOT OLD.purchase_date
         OR NEW.description IS NOT OLD.description
         OR NEW.amount_minor IS NOT OLD.amount_minor
         OR NEW.category IS NOT OLD.category
         OR NEW.created_at IS NOT OLD.created_at
       BEGIN
         SELECT RAISE(ABORT, 'pending submission payload is immutable');
       END`,
      `CREATE TRIGGER pending_submissions_spreadsheet_same_account
       BEFORE UPDATE OF spreadsheet_id ON pending_submissions
       FOR EACH ROW
       WHEN NEW.spreadsheet_id IS NOT OLD.spreadsheet_id
         AND OLD.account_id IS NOT (SELECT google_account_id FROM app_settings WHERE id = 1)
       BEGIN
         SELECT RAISE(ABORT, 'pending submissions can only move within the bound Google account');
       END`,
    ],
  },
  {
    version: 3,
    name: 'sheet_issues',
    statements: [
      // Rows from the last successful refresh that need the user's attention.
      // Only the row number, issue kind and Expense ID are kept, never cell text.
      `CREATE TABLE IF NOT EXISTS sheet_issues (
        account_id TEXT NOT NULL CHECK (length(account_id) > 0),
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        row_number INTEGER NOT NULL CHECK (row_number >= 2),
        kind TEXT NOT NULL CHECK (kind IN (
          'missing_id', 'invalid_date', 'invalid_amount', 'missing_category',
          'conflicting_duplicate', 'duplicate_resolved')),
        expense_id TEXT,
        PRIMARY KEY (account_id, spreadsheet_id, row_number)
      ) STRICT`,
    ],
  },
  {
    version: 4,
    name: 'last_confirmed_save',
    statements: [
      // When Google last confirmed an expense saved from this phone. Kept
      // apart from last_successful_sync_at, which records full-history refreshes.
      `ALTER TABLE app_settings ADD COLUMN last_confirmed_save_at TEXT
       CHECK (last_confirmed_save_at IS NULL OR length(last_confirmed_save_at) > 0)`,
    ],
  },
  {
    version: 5,
    name: 'custom_categories',
    statements: [
      // The user's own categories, per Google account. Expenses keep storing
      // the category name; this adds a stable ID, icon and colour, plus the
      // spreadsheet whose Categories tab is known to hold the definition
      // (NULL until then, so a failed or interrupted backup is retried).
      `CREATE TABLE IF NOT EXISTS categories (
        category_id TEXT PRIMARY KEY NOT NULL CHECK (length(category_id) BETWEEN 1 AND 64),
        account_id TEXT NOT NULL CHECK (length(account_id) > 0),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 30),
        name_key TEXT NOT NULL CHECK (length(name_key) > 0),
        icon TEXT NOT NULL CHECK (length(icon) > 0),
        colour TEXT NOT NULL CHECK (colour IN ('blue', 'orange', 'aqua', 'yellow', 'magenta', 'green', 'violet', 'red')),
        created_at TEXT NOT NULL CHECK (length(created_at) > 0),
        synced_spreadsheet_id TEXT,
        synced_at TEXT,
        UNIQUE (account_id, name_key)
      ) STRICT`,
      // The spreadsheet whose Categories tab was last merged into this phone.
      `ALTER TABLE app_settings ADD COLUMN categories_merged_spreadsheet_id TEXT`,
    ],
  },
  {
    version: 6,
    name: 'yearly_expense_tabs',
    statements: [
      // Expenses now live in one tab per year ("2026"), so a row reference
      // needs its tab. Issues from the original Expenses tab are not kept.
      `DROP TABLE IF EXISTS sheet_issues`,
      `CREATE TABLE sheet_issues (
        account_id TEXT NOT NULL CHECK (length(account_id) > 0),
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        tab_title TEXT NOT NULL CHECK (length(tab_title) > 0),
        row_number INTEGER NOT NULL CHECK (row_number >= 2),
        kind TEXT NOT NULL CHECK (kind IN (
          'missing_id', 'invalid_date', 'invalid_amount', 'missing_category',
          'conflicting_duplicate', 'duplicate_resolved')),
        expense_id TEXT,
        PRIMARY KEY (account_id, spreadsheet_id, tab_title, row_number)
      ) STRICT`,
      // Yearly tabs that need sorting by date after an append. Recorded before
      // the append and cleared once sorted, so a failed sort is retried later
      // without sending the expense again.
      `CREATE TABLE IF NOT EXISTS pending_tab_sorts (
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        tab_title TEXT NOT NULL CHECK (length(tab_title) = 4),
        PRIMARY KEY (spreadsheet_id, tab_title)
      ) STRICT`,
      // The confirmed cache was built from the original Expenses tab, which is
      // no longer read. Clear it (it is only a copy of the sheet) and mark the
      // history as not loaded, so the next visit to My spending loads the
      // yearly tabs. Expenses waiting to be sent and custom categories stay.
      `DELETE FROM confirmed_expenses`,
      `UPDATE app_settings SET last_successful_sync_at = NULL WHERE id = 1`,
    ],
  },
  {
    version: 7,
    name: 'income',
    statements: [
      // Income confirmed in the yearly income tabs ("Income 2026"): a local copy.
      `CREATE TABLE IF NOT EXISTS confirmed_income (
        income_id TEXT PRIMARY KEY NOT NULL CHECK (length(income_id) > 0),
        account_id TEXT NOT NULL CHECK (length(account_id) > 0),
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        received_date TEXT NOT NULL ${LOCAL_DATE_CHECK('received_date')},
        payer TEXT NOT NULL CHECK (length(payer) > 0),
        description TEXT NOT NULL,
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0)
      ) STRICT`,
      `CREATE INDEX IF NOT EXISTS confirmed_income_scope_date
       ON confirmed_income (account_id, spreadsheet_id, received_date)`,
      // Income saved on this phone and not yet confirmed in Google Sheets.
      // Like expenses: 'uncertain' means a send may have reached Google and
      // must be looked up by Income ID before it is ever sent again.
      `CREATE TABLE IF NOT EXISTS pending_income (
        income_id TEXT PRIMARY KEY NOT NULL CHECK (length(income_id) > 0),
        account_id TEXT NOT NULL CHECK (length(account_id) > 0),
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        received_date TEXT NOT NULL ${LOCAL_DATE_CHECK('received_date')},
        payer TEXT NOT NULL CHECK (length(payer) > 0),
        description TEXT NOT NULL CHECK (length(description) > 0),
        amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
        state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'uncertain')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        last_attempt_at TEXT,
        last_error_code TEXT,
        created_at TEXT NOT NULL CHECK (length(created_at) > 0)
      ) STRICT`,
      // Income tabs waiting to be sorted after an append (retried until done).
      `CREATE TABLE IF NOT EXISTS pending_income_sorts (
        spreadsheet_id TEXT NOT NULL CHECK (length(spreadsheet_id) > 0),
        tab_title TEXT NOT NULL CHECK (length(tab_title) > 0),
        PRIMARY KEY (spreadsheet_id, tab_title)
      ) STRICT`,
    ],
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export interface MigrationResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: number;
}

function assertWellFormed(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error('Migrations must be numbered 1..n without gaps');
    }
  });
}

/** PRAGMA values cannot be bound; the version is a validated integer from code. */
function setUserVersionSql(version: number): string {
  if (!Number.isSafeInteger(version) || version < 0) throw new Error('Invalid schema version');
  return `PRAGMA user_version = ${version}`;
}

export async function readSchemaVersion(db: SqlDatabase): Promise<number> {
  const row = await db.getFirst<{ user_version: number }>('PRAGMA user_version');
  return row?.user_version ?? 0;
}

/**
 * Brings the schema to the latest version. Safe to call on every launch:
 * already-applied versions are skipped, and each migration commits together
 * with its PRAGMA user_version bump, so an interrupted run leaves the database
 * at the previous version and is retried next launch.
 */
export async function migrateDatabase(
  db: SqlDatabase,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<MigrationResult> {
  assertWellFormed(migrations);
  const latest = migrations[migrations.length - 1]?.version ?? 0;
  const fromVersion = await readSchemaVersion(db);

  if (fromVersion > latest) {
    throw new DiagnosticError(
      'database_newer_than_app',
      'The local database was created by a newer version of the app',
    );
  }

  let applied = 0;
  for (const migration of migrations) {
    if (migration.version <= fromVersion) continue;
    await db.transaction(async (tx) => {
      for (const statement of migration.statements) {
        await tx.execScript(statement);
      }
      await tx.execScript(setUserVersionSql(migration.version));
      await tx.run('UPDATE app_settings SET schema_version = ? WHERE id = 1', [migration.version]);
    });
    applied += 1;
  }

  return { fromVersion, toVersion: Math.max(fromVersion, latest), applied };
}
