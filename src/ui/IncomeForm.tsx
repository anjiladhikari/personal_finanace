import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { EARLIEST_PURCHASE_DATE, localDateParts, todayLocalDate, type LocalDate } from '@/domain/dates';
import type { DataScope } from '@/domain/expense';
import { emptyIncomeDraft, INCOME_TEXT_MAX, validateIncomeDraft, type IncomeDraft, type IncomeDraftErrors } from '@/domain/income';
import { formatMoney, type CurrencyConfig } from '@/domain/money';
import { useSubmissionEngine } from '@/sync/SubmissionEngineContext';

import { Button } from './Button';
import { CONFIRMATION_MS } from './ExpenseForm';
import { Icon } from './Icon';
import { purchaseDateLabel, spokenPurchaseDate } from './spendingFormat';
import { radii, spacing, TOUCH_TARGET, typography, useTheme, useThemedStyles, type Theme } from './theme';
import { usePendingIncome } from './useSpending';

type Notice = 'sent' | 'saved_on_phone' | 'storage_failed' | 'not_set_up' | null;

const NOTICES: Record<Exclude<Notice, null>, string> = {
  sent: 'Saved to Google Sheets.',
  saved_on_phone: 'Saved on this phone. It will be sent to Google Sheets automatically.',
  storage_failed: 'Couldn’t save on this phone. Your entry is still here. Try again.',
  not_set_up: 'Connect Google before saving income.',
};

function amountMessage(error: NonNullable<IncomeDraftErrors['amount']>, minorUnits: number): string {
  switch (error) {
    case 'empty':
      return 'Enter an amount.';
    case 'invalid_format':
      return 'Enter a number, for example 12.50.';
    case 'too_many_decimals':
      return minorUnits === 0 ? 'Use a whole amount.' : `Use at most ${minorUnits} decimal places.`;
    case 'not_positive':
      return 'The amount must be more than 0.';
    case 'too_large':
      return 'That amount is too large.';
  }
}

function dateMessage(error: NonNullable<IncomeDraftErrors['receivedDate']>): string {
  switch (error) {
    case 'invalid_date':
      return 'Choose a valid date.';
    case 'in_future':
      return 'The date can’t be in the future.';
    case 'before_earliest':
      return 'Choose a date from 2000 onwards.';
  }
}

function textMessage(error: 'empty' | 'too_long', emptyText: string): string {
  return error === 'empty' ? emptyText : `Use ${INCOME_TEXT_MAX} characters or fewer.`;
}

function toPickerDate(date: LocalDate): Date {
  const { year, month, day } = localDateParts(date);
  return new Date(year, month - 1, day);
}

function Field({ label, nativeID, error, children }: { readonly label: string; readonly nativeID: string; readonly error: string | undefined; readonly children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  return (
    <View style={styles.field}>
      <Text style={styles.label} nativeID={nativeID}>
        {label}
      </Text>
      {children}
      {error === undefined ? null : (
        <View style={styles.errorRow}>
          <Icon name="alert" color={colors.danger} size={16} />
          <Text style={styles.error} accessibilityLiveRegion="polite" testID={`${nativeID}-error`}>
            {error}
          </Text>
        </View>
      )}
    </View>
  );
}

/**
 * Income: how much, who paid, what for, and when. Saved on the phone first,
 * then sent to the yearly income tab of its date. The form clears after
 * every save; anything not yet in Google Sheets is listed below.
 */
export function IncomeForm({ currency, scope }: { readonly currency: CurrencyConfig; readonly scope: DataScope | null }) {
  const engine = useSubmissionEngine();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  const today = todayLocalDate();
  const [draft, setDraft] = useState<IncomeDraft>(() => emptyIncomeDraft(today));
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [pickingDate, setPickingDate] = useState(false);
  const busy = useRef(false);
  const pending = usePendingIncome(scope);

  const validation = validateIncomeDraft(draft, { minorUnits: currency.minorUnits, today });
  const errors: IncomeDraftErrors = showErrors && !validation.ok ? validation.errors : {};
  const update = (patch: Partial<IncomeDraft>) => {
    setNotice(null);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const clearNotice = useCallback(() => setNotice(null), []);
  useEffect(() => {
    if (notice !== 'sent' && notice !== 'saved_on_phone') return undefined;
    const timer = setTimeout(clearNotice, CONFIRMATION_MS);
    return () => clearTimeout(timer);
  }, [notice, clearNotice]);

  const save = async () => {
    if (busy.current) return; // double tap
    if (!validation.ok) {
      setShowErrors(true);
      return;
    }
    busy.current = true;
    setSaving(true);
    setNotice(null);
    try {
      const outcome = await engine.submitIncome(validation.payload);
      if (outcome.kind === 'not_saved') {
        setNotice(outcome.reason);
      } else {
        setDraft(emptyIncomeDraft(todayLocalDate()));
        setShowErrors(false);
        setNotice(outcome.kind);
      }
    } catch {
      setNotice('storage_failed');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  const onDatePicked = (event: DateTimePickerEvent, picked?: Date) => {
    setPickingDate(false);
    if (event.type === 'set' && picked !== undefined) update({ receivedDate: todayLocalDate(picked) });
  };
  const receivedDate = draft.receivedDate as LocalDate;
  const confirmation = notice === 'sent' || notice === 'saved_on_phone';

  return (
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={headerHeight} style={styles.root} testID="income-form">
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        <Field label="Amount" nativeID="income-amount" error={errors.amount && amountMessage(errors.amount, currency.minorUnits)}>
          <View style={[styles.amountBox, errors.amount !== undefined && styles.boxError]}>
            <View style={styles.currencyBadge} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <Text style={styles.currencyText}>{currency.code}</Text>
            </View>
            <TextInput
              style={styles.amountInput}
              value={draft.amountText}
              onChangeText={(amountText) => update({ amountText })}
              keyboardType="decimal-pad"
              inputMode="decimal"
              placeholder="0.00"
              placeholderTextColor={colors.outline}
              maxFontSizeMultiplier={1.5}
              accessibilityLabel={`Income amount in ${currency.code}`}
              testID="income-amount-input"
            />
          </View>
        </Field>

        <Field label="Who paid" nativeID="income-payer" error={errors.payer && textMessage(errors.payer, 'Enter who paid.')}>
          <TextInput
            style={[styles.input, errors.payer !== undefined && styles.boxError]}
            value={draft.payer}
            onChangeText={(payer) => update({ payer })}
            placeholder="For example, employer or a friend"
            placeholderTextColor={colors.textMuted}
            accessibilityLabel="Who paid"
            testID="income-payer-input"
          />
        </Field>

        <Field label="What" nativeID="income-description" error={errors.description && textMessage(errors.description, 'Enter what it was for.')}>
          <TextInput
            style={[styles.input, errors.description !== undefined && styles.boxError]}
            value={draft.description}
            onChangeText={(description) => update({ description })}
            placeholder="For example, salary or a refund"
            placeholderTextColor={colors.textMuted}
            returnKeyType="done"
            accessibilityLabel="What the income was for"
            testID="income-description-input"
          />
        </Field>

        <Field label="Date received" nativeID="income-date" error={errors.receivedDate && dateMessage(errors.receivedDate)}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Date received, ${spokenPurchaseDate(receivedDate, today)}. Change date`}
            onPress={() => setPickingDate(true)}
            style={({ pressed }) => [styles.input, styles.dateRow, pressed && styles.pressed]}
            testID="income-date-button"
          >
            <Icon name="calendar" color={colors.accent} size={20} />
            <Text style={styles.dateText}>{purchaseDateLabel(receivedDate, today)}</Text>
            <Icon name="chevron-down" color={colors.textMuted} size={20} />
          </Pressable>
          {pickingDate ? (
            <DateTimePicker
              value={toPickerDate(receivedDate)}
              mode="date"
              maximumDate={toPickerDate(today)}
              minimumDate={toPickerDate(EARLIEST_PURCHASE_DATE)}
              onChange={onDatePicked}
            />
          ) : null}
        </Field>

        {pending.length === 0 ? null : (
          <View style={styles.pendingSection} testID="pending-income">
            <View style={styles.pendingHeading}>
              <Icon name="clock" color={colors.textMuted} size={20} />
              <Text style={styles.pendingTitle} accessibilityRole="header">
                Not yet in Google Sheets ({pending.length})
              </Text>
            </View>
            {pending.map((item) => (
              <View key={item.incomeId} style={styles.pendingRow} testID={`pending-income-${item.incomeId}`}>
                <Text style={styles.pendingText}>
                  {item.payer} · {item.description} · {formatMoney(item.amountMinor, currency)} · {item.receivedDate}
                </Text>
                <Text style={styles.pendingStatus}>
                  {item.lastErrorCode === 'offline' ? 'Waiting for an internet connection.' : 'Will be sent automatically.'}
                </Text>
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      <View style={styles.footer} testID="income-footer">
        {confirmation ? (
          <View style={styles.confirmation} accessibilityLiveRegion="polite" testID="income-confirmation">
            <Icon name="check-circle" color={colors.onInverse} size={20} />
            <Text style={styles.confirmationText} testID="income-notice">
              {NOTICES[notice]}
            </Text>
          </View>
        ) : null}
        {notice === 'storage_failed' || notice === 'not_set_up' ? (
          <View style={styles.failure} accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Icon name="alert" color={colors.danger} size={20} />
            <Text style={styles.failureText} testID="income-notice">
              {NOTICES[notice]}
            </Text>
          </View>
        ) : null}
        <Button label={saving ? 'Saving…' : 'Save income'} onPress={() => void save()} disabled={saving} busy={saving} testID="save-income" />
      </View>
    </KeyboardAvoidingView>
  );
}

function makeStyles({ colors }: Theme) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.lg, gap: spacing.xl, paddingBottom: spacing.xl },
    field: { gap: spacing.sm },
    label: { ...typography.label, color: colors.textMuted },
    amountBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      minHeight: 72,
      paddingHorizontal: spacing.lg,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.outline,
      backgroundColor: colors.surface,
    },
    currencyBadge: { paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, borderRadius: radii.sm, backgroundColor: colors.accentSoft },
    currencyText: { ...typography.label, fontWeight: '700', color: colors.accent, letterSpacing: 0.5 },
    amountInput: { flex: 1, ...typography.display, color: colors.text, paddingVertical: spacing.sm, fontVariant: ['tabular-nums'] },
    input: {
      minHeight: TOUCH_TARGET + 4,
      borderWidth: 1,
      borderColor: colors.outline,
      borderRadius: radii.md,
      paddingHorizontal: spacing.lg,
      backgroundColor: colors.surface,
      ...typography.body,
      fontSize: 17,
      color: colors.text,
      justifyContent: 'center',
    },
    boxError: { borderColor: colors.danger, borderWidth: 2 },
    pressed: { opacity: 0.8 },
    errorRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    error: { ...typography.caption, color: colors.danger, flexShrink: 1 },
    dateRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.sm },
    dateText: { ...typography.body, fontSize: 17, color: colors.text, flex: 1 },
    pendingSection: { gap: spacing.sm },
    pendingHeading: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    pendingTitle: { ...typography.bodyStrong, color: colors.text, flexShrink: 1 },
    pendingRow: {
      backgroundColor: colors.surface,
      borderRadius: radii.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.lg,
      gap: spacing.xs,
    },
    pendingText: { ...typography.body, fontSize: 15, color: colors.text },
    pendingStatus: { ...typography.caption, color: colors.textMuted },
    footer: {
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      backgroundColor: colors.surface,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    confirmation: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.lg,
      borderRadius: radii.md,
      backgroundColor: colors.inverseSurface,
    },
    confirmationText: { ...typography.label, color: colors.onInverse, flexShrink: 1 },
    failure: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.dangerSoft },
    failureText: { ...typography.label, color: colors.danger, flexShrink: 1 },
  });
}
