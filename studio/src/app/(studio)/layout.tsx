import { AuthGate } from '@/components/layout/AuthGate';
import { Shell } from '@/components/layout/Shell';

export default function StudioLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthGate>
      <Shell>{children}</Shell>
    </AuthGate>
  );
}
