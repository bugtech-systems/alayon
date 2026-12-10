// One procedure step in a line: its type, what it does and where it goes. Used by the
// Procedures list and Review proposals (docs/studio-v2-design.md §6.1).
import type { ProcedureStep, StepAction } from '@/lib/api/memory';
import { Badge } from '@/components/ui/Badge';

export const ACTION_META: Record<StepAction, { label: string; tone: 'blue' | 'green' | 'yellow' | 'slate' | 'red'; help: string }> = {
  ask: { label: 'Ask', tone: 'blue', help: 'Asks the customer for one slot when it is missing; the turn stops here until it is given.' },
  tool: { label: 'Tool', tone: 'green', help: 'Calls a POS tool with arguments from slots, the customer or earlier tool results.' },
  confirm: { label: 'Confirm', tone: 'yellow', help: 'Asks yes or no; later steps run only after the customer says yes.' },
  branch: { label: 'Branch', tone: 'slate', help: 'Goes to another step when its condition holds, else to the next step.' },
  respond: { label: 'Respond', tone: 'slate', help: 'Tells the reply what to say. Nothing runs.' },
};

export function StepSummary({ step }: { step: ProcedureStep }) {
  const meta = step.action ? ACTION_META[step.action] : null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {meta && <Badge tone={meta.tone}>{meta.label}{step.action === 'ask' && step.slot ? ` ${step.slot}` : ''}</Badge>}
      <span>{step.instruction}</span>
      {step.tool && <span className="font-mono text-info">· {step.tool}</span>}
      {step.action === 'branch' && step.when && <span className="font-mono text-muted-2">· if {step.when} → step {step.goto}</span>}
      {step.on_failure && <span className="text-muted-2">· on failure → step {step.on_failure}</span>}
      {step.requires.length > 0 && <span className="text-muted-2">· needs {step.requires.join(', ')}</span>}
    </span>
  );
}
