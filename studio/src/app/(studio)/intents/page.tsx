import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/intents"
      contents={[
        'Intent catalog with the full intent form',
        'Slots, tools, confirmation, flow and reply settings',
        'Version history and rollback'
      ]}
    />
  );
}
