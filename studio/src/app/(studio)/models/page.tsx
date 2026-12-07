import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/models"
      contents={[
        'Model registry per role (classify, compose, agent, embed)',
        'POS tools with test runs'
      ]}
    />
  );
}
