'use client';
// What the agent is doing while a turn runs, from the turn's live progress (api/src/runtime/progress.js):
// the current step as a plain label with a short description, the steps already done (with
// their time), and each tool call (a write is marked: it waits for the customer's yes).
// Without live progress (an older API) it falls back to a timer.
import { useEffect, useState } from 'react';
import {
  BookOpen, Brain, Check, CircleAlert, ListChecks, Loader2, MessageSquareText, Route, ShieldCheck, Sparkles, Wrench,
} from 'lucide-react';
import type { TurnProgress } from '@/lib/api/turns';
import { cn } from '@/lib/cn';

type Meta = { label: string; doing: string; help: string; icon: typeof Brain };
export const STAGE_META: Record<string, Meta> = {
  context: { label: 'Context', doing: 'Reading the conversation', help: 'Slots, recent intents and earlier tool results', icon: BookOpen },
  understand: { label: 'Understand', doing: 'Understanding the message', help: 'Finding the intent and the details given', icon: Brain },
  plan: { label: 'Plan', doing: 'Planning what to do', help: 'Answer, ask for details, confirm, or run tools', icon: Route },
  clarify: { label: 'Clarify', doing: 'Checking what is missing', help: 'Anything still needed before acting', icon: ListChecks },
  process: { label: 'Process', doing: 'Working on it', help: 'Running the procedure and its tools', icon: Wrench },
  respond: { label: 'Respond', doing: 'Writing the reply', help: 'From what was found and done', icon: MessageSquareText },
  guard: { label: 'Guard', doing: 'Checking the reply', help: 'Every fact needs a source', icon: ShieldCheck },
  next: { label: 'Next', doing: 'Looking ahead', help: 'What the customer may need next', icon: Sparkles },
};
const meta = (stage: string): Meta => STAGE_META[stage] ?? { label: stage, doing: stage, help: '', icon: Sparkles };

type Step = { id: string; kind: 'stage' | 'tool'; name: string; done: boolean; ok: boolean; write: boolean; ms: number | null };

/** Fold progress events into steps, in the order they started. */
export function stepsOf(events: TurnProgress[]): Step[] {
  const steps: Step[] = [];
  for (const e of events) {
    const name = e.kind === 'stage' ? e.stage : e.tool;
    if (e.phase === 'start') {
      steps.push({ id: `${e.kind}:${name}:${steps.length}`, kind: e.kind, name, done: false, ok: true, write: e.kind === 'tool' && e.write, ms: null });
    } else {
      const open = [...steps].reverse().find((s) => s.kind === e.kind && s.name === name && !s.done);
      if (open) Object.assign(open, { done: true, ok: e.kind === 'tool' ? e.ok !== false : true, ms: e.ms ?? null });
    }
  }
  return steps;
}

export function LiveStatus({ since, events, onStop }: { since: number; events: TurnProgress[]; onStop?: () => void }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  const steps = stepsOf(events);
  const running = [...steps].reverse().find((x) => !x.done) ?? null;
  const current = running?.kind === 'tool'
    ? { title: running.write ? `Preparing ${running.name}` : `Calling ${running.name}`, help: running.write ? 'Changes POS data: the customer confirms first' : 'Reading from the store' }
    : running ? { title: meta(running.name).doing, help: meta(running.name).help }
    : { title: steps.length ? 'Finishing up' : 'Sending to the agent', help: steps.length ? '' : 'Local models can take a while' };

  return (
    <div className="self-start w-full max-w-[min(34rem,92%)] rounded-2xl rounded-bl-md bg-surface-2 border border-border px-3.5 py-2.5 text-xs" role="status" aria-live="polite">
      <div className="flex items-center gap-2">
        <Loader2 size={14} className="animate-spin text-brand-300 shrink-0" aria-hidden />
        <span className="font-medium text-foreground">{current.title}…</span>
        <span className="text-muted-2 tnum ml-auto">{s}s</span>
        {onStop && s >= 10 && (
          <button type="button" onClick={onStop} className="text-brand-300 hover:text-brand-200 underline-offset-2 hover:underline">Stop</button>
        )}
      </div>
      {current.help && <p className="text-[11px] text-muted mt-0.5 pl-6">{current.help}</p>}
      {steps.length > 0 && (
        <ol className="mt-2 flex flex-wrap gap-1.5 pl-6" aria-label="Steps so far">
          {steps.map((st) => <StepChip key={st.id} step={st} />)}
        </ol>
      )}
    </div>
  );
}

function StepChip({ step }: { step: Step }) {
  const Icon = step.kind === 'tool' ? Wrench : meta(step.name).icon;
  const label = step.kind === 'tool' ? step.name : meta(step.name).label;
  return (
    <li className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]',
      !step.done ? 'border-brand-400/50 text-foreground' : step.ok ? 'border-border text-muted' : 'border-danger/50 text-danger',
      step.kind === 'tool' && 'font-mono')}
      title={step.kind === 'tool' ? (step.write ? 'Write tool: asks the customer first' : 'Read tool') : meta(step.name).help}>
      {!step.done ? <Loader2 size={11} className="animate-spin" aria-hidden />
        : step.ok ? <Check size={11} className="text-success" aria-hidden /> : <CircleAlert size={11} aria-hidden />}
      <Icon size={11} aria-hidden />
      {label}
      {step.done && step.ms != null && step.ms >= 50 && <span className="text-muted-2 tnum">{step.ms < 1000 ? `${step.ms}ms` : `${(step.ms / 1000).toFixed(1)}s`}</span>}
      {step.write && <span className="text-warning">· yes first</span>}
    </li>
  );
}

/** The steps a finished turn took, as the same chips: stages it ran and the tools it called. */
export function TurnSteps({ pipeline, tools, onOpen }: {
  pipeline: Array<{ stage: string; ms: number | null }>;
  tools: Array<{ tool: string; ok: boolean; write: boolean; ms: number | null }>;
  onOpen?: () => void;
}) {
  if (!pipeline.length && !tools.length) return null;
  const steps: Step[] = [
    ...pipeline.map((p, i) => ({ id: `s${i}`, kind: 'stage' as const, name: p.stage, done: true, ok: true, write: false, ms: p.ms })),
    ...tools.map((t, i) => ({ id: `t${i}`, kind: 'tool' as const, name: t.tool, done: true, ok: t.ok, write: t.write, ms: t.ms })),
  ];
  return (
    <details className="group w-full px-1 text-[11px]">
      <summary className="cursor-pointer list-none inline-flex items-center gap-1 text-muted hover:text-foreground">
        <Check size={11} className="text-success" aria-hidden />
        {pipeline.length} steps{tools.length ? ` · ${tools.length} tool${tools.length === 1 ? '' : 's'}` : ''}
        <span className="text-muted-2 group-open:hidden">· show</span>
      </summary>
      <ol className="mt-1.5 flex flex-wrap gap-1.5">{steps.map((st) => <StepChip key={st.id} step={st} />)}</ol>
      {onOpen && <button type="button" onClick={onOpen} className="mt-1 text-brand-300 hover:underline">Open the details</button>}
    </details>
  );
}
