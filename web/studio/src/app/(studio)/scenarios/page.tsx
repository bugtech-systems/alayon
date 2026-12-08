import { ScenarioRuns } from './ScenarioRuns';

export const dynamic = 'force-dynamic';

export default async function ScenariosPage({ searchParams }: { searchParams: Promise<{ run?: string | string[] }> }) {
  const { run } = await searchParams;
  return <ScenarioRuns initialRunId={typeof run === 'string' ? run : ''} />;
}
