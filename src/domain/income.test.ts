import { parseLocalDate, type LocalDate } from './dates';
import { emptyIncomeDraft, parseIncomeRow, toIncomeSheetRow, validateIncomeDraft } from './income';

const today = parseLocalDate('2026-11-26') as LocalDate;
const context = { minorUnits: 2, today };
const valid = { payer: 'Employer', description: 'Salary', amountText: '2500', receivedDate: '2026-11-25' };

test('an empty draft is dated today and needs who paid, what and an amount', () => {
  expect(emptyIncomeDraft(today)).toEqual({ payer: '', description: '', amountText: '', receivedDate: '2026-11-26' });
  expect(validateIncomeDraft(emptyIncomeDraft(today), context)).toEqual({
    ok: false,
    errors: { payer: 'empty', description: 'empty', amount: 'empty' },
  });
});

test('a valid draft is trimmed; the amount becomes exact minor units', () => {
  expect(validateIncomeDraft({ ...valid, payer: '  Employer ', description: ' Salary ', amountText: '2,500.50' }, context)).toEqual({
    ok: true,
    payload: { receivedDate: '2026-11-25', payer: 'Employer', description: 'Salary', amountMinor: 250_050 },
  });
});

test('future dates, long text and bad amounts are refused', () => {
  expect(validateIncomeDraft({ ...valid, receivedDate: '2026-11-27' }, context)).toMatchObject({ ok: false, errors: { receivedDate: 'in_future' } });
  expect(validateIncomeDraft({ ...valid, payer: 'x'.repeat(101) }, context)).toMatchObject({ ok: false, errors: { payer: 'too_long' } });
  expect(validateIncomeDraft({ ...valid, amountText: '0' }, context)).toMatchObject({ ok: false, errors: { amount: 'not_positive' } });
  expect(validateIncomeDraft({ ...valid, amountText: '1.234' }, context)).toMatchObject({ ok: false, errors: { amount: 'too_many_decimals' } });
});

test('sheet rows are Date | Who paid | What | Amount | Income ID, and read back the same', () => {
  const payload = { receivedDate: '2026-11-25' as LocalDate, payer: '=Boss', description: 'Salary', amountMinor: 250_050 };
  const row = toIncomeSheetRow('inc-1', payload, 2);
  expect(row).toEqual(['2026-11-25', '=Boss', 'Salary', 2500.5, 'inc-1']);
  expect(parseIncomeRow(row, 2)).toEqual({ incomeId: 'inc-1', ...payload });
});

test('unusable rows are skipped', () => {
  expect(parseIncomeRow(['2026-11-25', 'Boss', 'Salary', 'abc', 'inc-1'], 2)).toBeNull();
  expect(parseIncomeRow(['2026-11-25', '', 'Salary', 10, 'inc-1'], 2)).toBeNull();
  expect(parseIncomeRow(['2026-11-25', 'Boss', '', 10, 'inc-1'], 2)).toBeNull();
  expect(parseIncomeRow(['2026-11-25', 'Boss', 'Salary', 10, ''], 2)).toBeNull();
  // A date typed in Sheets (a date serial) is read like the app's own text dates.
  expect(parseIncomeRow([46351, 'Boss', 'Salary', 10, 'inc-2'], 2)).toMatchObject({ receivedDate: '2026-11-25' });
});
