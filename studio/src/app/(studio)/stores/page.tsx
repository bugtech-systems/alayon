import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/stores"
      contents={[
        'Every store of the POS business with its agent status',
        'Start an agent from the template for the store\'s business type',
        'Copy intents and approved memory between stores'
      ]}
    />
  );
}
