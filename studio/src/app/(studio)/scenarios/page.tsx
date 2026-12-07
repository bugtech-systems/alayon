import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/scenarios"
      contents={[
        'Scripted end-to-end conversations against the live POS',
        'Pass and fail per turn, with the Markdown report'
      ]}
    />
  );
}
