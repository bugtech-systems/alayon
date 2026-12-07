import { PlannedScreen } from '@/components/layout/PlannedScreen';

export default function Page() {
  return (
    <PlannedScreen
      href="/client-chat"
      contents={[
        'Chat with this store\'s agent as a customer would, in Open mode with train mode off',
        'Thumbs up or thumbs down on each reply, nothing else',
        'A thumbs down sends the turn to the review queue for a trainer'
      ]}
    />
  );
}
