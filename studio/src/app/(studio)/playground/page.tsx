import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/playground"
      contents={[
        'Run setup: POS customer, AI mode (Strict, Open, Training), Train Mode, model overrides',
        'Conversation with versions, edit, regenerate, full feedback and promote to example',
        'Pipeline tab: the 7 loop stages, routing reason, retrieval, tools and guards',
        'Logs tab: the raw loop record and model calls per turn',
        'Session context tab: intents, slots, pending action and the POS customer snapshot'
      ]}
    />
  );
}
