import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/reports"
      contents={[
        'Agent loop: turns, latency, fallbacks, confirmations, stage times, guards',
        'Training coverage and quality per intent',
        'Feedback from Client Chat and the Playground'
      ]}
    />
  );
}
