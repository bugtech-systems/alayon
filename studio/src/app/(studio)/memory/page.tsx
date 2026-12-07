import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/memory"
      contents={[
        'Procedures: step-by-step instructions with tools for each intent',
        'Knowledge: verified facts and policies (live prices and balances come from the POS)',
        'Examples: real replies used as tone, style and template references'
      ]}
    />
  );
}
