import { useMemo } from 'react';
import { View } from 'react-native';

import { dataScopeOf } from '@/db/appSettings';
import { useAppSettings } from '@/db/useAppSettings';
import { IncomeForm } from '@/ui/IncomeForm';
import { LoadingScreen } from '@/ui/LoadingScreen';

/** Add income. Renders from local data only, like Add expense. */
export default function AddIncomeScreen() {
  const settings = useAppSettings();
  const ready = settings.status === 'ready' ? settings.settings : null;
  const scope = useMemo(() => (ready === null ? null : dataScopeOf(ready)), [ready]);

  if (ready === null) return <LoadingScreen />;
  return (
    <View style={{ flex: 1 }} testID="add-income-screen">
      <IncomeForm currency={ready.currency} scope={scope} />
    </View>
  );
}
