import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/review"
      contents={[
        'Proposals that open as a fully drafted intent form',
        'Replies held in guided Train Mode',
        'Turns rated thumbs down in Client Chat'
      ]}
    />
  );
}
