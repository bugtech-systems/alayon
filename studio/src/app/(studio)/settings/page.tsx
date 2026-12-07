import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/settings"
      contents={[
        'Agent settings for this store',
        'Train Mode (off, guided, free)'
      ]}
    />
  );
}
