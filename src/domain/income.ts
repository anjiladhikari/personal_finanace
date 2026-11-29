import { validatePurchaseDate, type LocalDate, type PurchaseDateError } from './dates';
import { parseAmount, type AmountParseError } from './money';
import { inspectSheetRow, toSheetRow } from './sheetRow';

/**
 * Income: who paid, what it was for, how much, and the date it was received.
 * Amounts are integer minor units, like expenses.
 */
export interface IncomePayload {
  readonly receivedDate: LocalDate;
  readonly payer: string;
  readonly description: string;
  readonly amountMinor: number;
}

export interface IncomeRecord extends IncomePayload {
  readonly incomeId: string;
}

/** Longest "who paid" or "what" text accepted. */
export const INCOME_TEXT_MAX = 100;

export interface IncomeDraft {
  readonly payer: string;
  readonly description: string;
  readonly amountText: string;
  readonly receivedDate: string;
}

export interface IncomeDraftErrors {
  readonly payer?: 'empty' | 'too_long';
  readonly description?: 'empty' | 'too_long';
  readonly amount?: AmountParseError;
  readonly receivedDate?: PurchaseDateError;
}

export type IncomeDraftValidation =
  | { readonly ok: true; readonly payload: IncomePayload }
  | { readonly ok: false; readonly errors: IncomeDraftErrors };

export function emptyIncomeDraft(today: LocalDate): IncomeDraft {
  return { payer: '', description: '', amountText: '', receivedDate: today };
}

function textError(value: string): 'empty' | 'too_long' | undefined {
  if (value === '') return 'empty';
  return [...value].length > INCOME_TEXT_MAX ? 'too_long' : undefined;
}

/** All four fields are required; the date may not be in the future (same rule as expenses). */
export function validateIncomeDraft(
  draft: IncomeDraft,
  context: { readonly minorUnits: number; readonly today: LocalDate },
): IncomeDraftValidation {
  const payer = draft.payer.trim();
  const description = draft.description.trim();
  const amount = parseAmount(draft.amountText, context.minorUnits);
  const date = validatePurchaseDate(draft.receivedDate, context.today);

  const errors: {
    payer?: 'empty' | 'too_long';
    description?: 'empty' | 'too_long';
    amount?: AmountParseError;
    receivedDate?: PurchaseDateError;
  } = {};
  const payerError = textError(payer);
  if (payerError !== undefined) errors.payer = payerError;
  const descriptionError = textError(description);
  if (descriptionError !== undefined) errors.description = descriptionError;
  if (!amount.ok) errors.amount = amount.error;
  if (!date.ok) errors.receivedDate = date.error;

  if (!amount.ok || !date.ok || payerError !== undefined || descriptionError !== undefined) return { ok: false, errors };
  return { ok: true, payload: { receivedDate: date.date, payer, description, amountMinor: amount.amountMinor } };
}

export function isValidIncomePayload(payload: IncomePayload): boolean {
  return (
    validatePurchaseDate(payload.receivedDate, '2999-12-31' as LocalDate).ok &&
    payload.payer.trim() !== '' &&
    payload.description.trim() !== '' &&
    Number.isSafeInteger(payload.amountMinor) &&
    payload.amountMinor > 0
  );
}

/**
 * One income row: Date | Who paid | What | Amount | Income ID. Written RAW,
 * like expense rows, so text stays literal and the date stays YYYY-MM-DD.
 */
export function toIncomeSheetRow(incomeId: string, payload: IncomePayload, minorUnits: number): (string | number)[] {
  const [date, description, amount, payer, id] = toSheetRow(
    incomeId,
    { purchaseDate: payload.receivedDate, description: payload.description, amountMinor: payload.amountMinor, category: payload.payer },
    minorUnits,
  );
  return [date, payer, description, amount, id];
}

/** An income row read back from an income tab, or null if it is not a valid record. */
export function parseIncomeRow(cells: readonly unknown[], minorUnits: number): IncomeRecord | null {
  const [date, payer, description, amount, id] = cells;
  // Same cell rules as expense rows (dates, amounts, IDs); "who paid" takes the category's place.
  const inspection = inspectSheetRow([date, description, amount, payer, id], minorUnits);
  if (inspection.kind !== 'valid') return null;
  const { expenseId, purchaseDate, description: what, amountMinor, category } = inspection.expense;
  if (what === '') return null;
  return { incomeId: expenseId, receivedDate: purchaseDate as LocalDate, payer: category, description: what, amountMinor };
}
