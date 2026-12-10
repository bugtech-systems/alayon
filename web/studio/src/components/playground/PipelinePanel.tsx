'use client';
// Pipeline tab: the seven loop stages of the selected turn and what drove them.
import { AlertTriangle, CheckCircle2, CircleDashed, HelpCircle, RotateCcw, XCircle } from 'lucide-react';
import type { Candidate, ResponsePlanRecord } from '@/lib/api/turns';
import type { Hit, Stage, StageStatus, TurnView } from '@/lib/pipeline';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { cn } from '@/lib/cn';
import { duration } from '@/lib/format';

const STATUS: Record<StageStatus, { icon: typeof CheckCircle2; tone: string; label: string }> = {
  done: { icon: CheckCircle2, tone: 'text-success', label: 'done' },
  warn: { icon: AlertTriangle, tone: 'text-warning', label: 'warning' },
  fail: { icon: XCircle, tone: 'text-danger', label: 'failed' },
  ask: { icon: HelpCircle, tone: 'text-info', label: 'asking' },
  skip: { icon: CircleDashed, tone: 'text-muted-2', label: 'skipped' },
};


export function PipelinePanel({ view, threshold = null, onRerun, rerunNote, busy = false }: {
  view: TurnView;
  /** The picked intent's confidence threshold, drawn as a line on the candidate bars. */
  threshold?: number | null;
  /** Re-run this turn with another intent; absent when the turn cannot be re-run. */
  onRerun?: (intent: string) => void;
  rerunNote?: string | null;
  busy?: boolean;
}) {
  return (
    <div className="p-4 space-y-5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="brand" className="font-mono">{view.intent ?? 'no intent'}</Badge>
        {view.confidence != null && <Badge tone={view.confidence >= 0.7 ? 'green' : view.confidence >= 0.5 ? 'yellow' : 'red'}>confidence {view.confidence.toFixed(2)}</Badge>}
        <Badge>{view.routedBy.replace(/_/g, ' ')}</Badge>
        {view.trainMode && view.trainMode !== 'off' && <Badge tone="purple">train mode {view.trainMode}</Badge>}
        {view.totalMs != null && <span className="ml-auto text-xs text-muted tnum">{duration(view.totalMs)} total</span>}
      </div>

      {view.candidates.length > 0 && (
        <Section title="Intent candidates">
          <Candidates list={view.candidates} threshold={threshold} forced={view.forced} onRerun={onRerun} busy={busy} />
          {rerunNote && <p className="text-[11px] text-muted-2 mt-1.5">{rerunNote}</p>}
        </Section>
      )}

      <ol className="relative space-y-0" aria-label="Loop stages">
        {view.stages.map((s, i) => <StageRow key={s.key} stage={s} last={i === view.stages.length - 1} />)}
      </ol>

      {view.tools.length > 0 && (
        <Section title="Tool calls">
          <ul className="space-y-2">
            {view.tools.map((t, i) => (
              <li key={i} className="rounded-lg border border-border bg-surface-2/60 p-2.5">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs">{t.tool}</span>
                  <Badge tone={t.write ? 'yellow' : 'slate'}>{t.write ? 'write' : 'read'}</Badge>
                  <Badge tone={t.ok ? 'green' : 'red'}>{t.ok ? 'ok' : 'failed'}</Badge>
                  <span className="ml-auto text-[11px] text-muted tnum">{duration(t.ms)}</span>
                </div>
                {Object.keys(t.args).length > 0 && <Kv data={t.args} />}
                {t.error && <p className="mt-1 text-xs text-danger">{t.error}</p>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {view.plan && <PlanSection plan={view.plan} />}

      {(view.guards.length > 0 || view.unverified.length > 0) && (
        <Section title="Guards">
          <div className="flex flex-wrap gap-1.5">
            {view.guards.map((g) => <Badge key={g} tone="yellow">{g.replace(/_/g, ' ')}</Badge>)}
          </div>
          {view.unverified.length > 0 && (
            <p className="text-xs text-warning mt-2">Not found in tool results or knowledge: {view.unverified.join(', ')}</p>
          )}
        </Section>
      )}

      <Section title="Memory retrieved">
        <MemoryUsed loop={view.loop} />
        <HitList label="Promoted examples" tone="purple" hits={view.hits.promoted} />
        <HitList label="Knowledge" tone="blue" hits={view.hits.knowledge} />
        <HitList label="Examples" tone="brand" hits={view.hits.examples} />
        {!view.hits.promoted.length && !view.hits.knowledge.length && !view.hits.examples.length && (
          <p className="text-xs text-muted">Nothing retrieved, or this turn was loaded from history (retrieval details come with live turns only).</p>
        )}
      </Section>

      {(view.models?.classify || view.models?.compose) && (
        <Section title="Models">
          <Kv data={{ classify: view.models?.classify, compose: view.models?.compose, ...(view.models?.compose_primary && view.models.compose_primary !== view.models.compose ? { 'compose (intended)': view.models.compose_primary } : {}) }} />
        </Section>
      )}
    </div>
  );
}

function StageRow({ stage, last }: { stage: Stage; last: boolean }) {
  const s = STATUS[stage.status];
  const Icon = s.icon;
  return (
    <li className="relative flex gap-3 pb-3">
      {!last && <span className="absolute left-[9px] top-5 bottom-0 w-px bg-border" aria-hidden />}
      <Icon size={19} className={cn('shrink-0 mt-0.5 bg-surface rounded-full', s.tone)} aria-label={s.label} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-semibold">{stage.label}</span>
          <span className="ml-auto text-[11px] text-muted-2 tnum">{duration(stage.ms)}</span>
        </div>
        <p className="text-xs text-muted leading-snug break-words">{stage.detail}</p>
      </div>
    </li>
  );
}

function MemoryUsed({ loop }: { loop: TurnView['loop'] }) {
  const m = loop.memory;
  const pc = loop.price_check;
  if (!m && !pc) return null;
  const ids = (label: string, list?: string[]) => (list?.length ? (
    <div className="flex flex-wrap items-center gap-1"><span className="text-[11px] text-muted w-20">{label}</span>
      {list.map((id) => <code key={id} className="text-[10px] px-1 rounded bg-surface-3">{id.slice(0, 8)}</code>)}</div>
  ) : null);
  return (
    <div className="rounded-lg border border-border p-2.5 mb-2 space-y-1" aria-label="Memory used in the reply">
      <div className="text-[11px] font-medium text-muted">Used in the reply</div>
      {m?.procedure && <div className="text-xs">Procedure <span className="font-mono">{m.procedure.intent}</span> v{m.procedure.version}</div>}
      {ids('Facts', m?.facts)}
      {ids('Examples', m?.examples)}
      {ids('Phrasings', m?.phrasings)}
      {pc && (
        <div className="flex items-center gap-1.5 text-xs">Price check
          <Badge tone={pc.ok ? 'green' : pc.replaced ? 'yellow' : 'red'}>{pc.ok ? 'prices match the catalog' : pc.replaced ? `${pc.wrong} wrong, sent the price list` : `${pc.wrong} wrong`}</Badge>
        </div>
      )}
    </div>
  );
}

/** The turn's ResponsePlan: what it did, the tool facts that passed the guard, and what is next. */
function PlanSection({ plan }: { plan: ResponsePlanRecord }) {
  const empty = !plan.did.length && !plan.found.length && !plan.needs?.length && !plan.confirm && !plan.dropped.length;
  return (
    <Section title="Response plan">
      {plan.templated && <Badge tone="purple" className="mb-2">answer template used</Badge>}
      {empty ? <p className="text-xs text-muted">No tools ran and nothing is pending: the reply is the composed answer.</p> : (
        <dl className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-2 text-xs">
          {plan.did.length > 0 && (<>
            <dt className="text-muted">Did</dt>
            <dd><ul className="space-y-0.5">{plan.did.map((d, i) => <li key={i}>{d}</li>)}</ul></dd>
          </>)}
          {plan.found.length > 0 && (<>
            <dt className="text-muted">Found</dt>
            <dd>
              <ul className="space-y-0.5">
                {plan.found.map((f, i) => (
                  <li key={i} className="flex flex-wrap items-baseline gap-x-1.5">
                    <span className="text-muted">{f.label}:</span>
                    <span className="font-medium tnum">{f.value}</span>
                    {f.source && <span className="font-mono text-[10px] text-muted-2">{f.source}</span>}
                  </li>
                ))}
              </ul>
            </dd>
          </>)}
          {plan.needs && plan.needs.length > 0 && (<>
            <dt className="text-muted">Needs</dt>
            <dd>{plan.needs.join(' · ')}</dd>
          </>)}
          {plan.confirm && (<>
            <dt className="text-muted">Confirm</dt>
            <dd>
              {plan.confirm.action}
              {Object.keys(plan.confirm.summary).length > 0 && <Kv data={plan.confirm.summary} />}
            </dd>
          </>)}
          {plan.next && plan.next.length > 0 && (<>
            <dt className="text-muted">Next</dt>
            <dd className="flex flex-wrap gap-1">{plan.next.map((x) => <Badge key={x} className="font-mono">{x}</Badge>)}</dd>
          </>)}
        </dl>
      )}
      {plan.dropped.length > 0 && (
        <p className="mt-2 text-xs text-warning">
          Dropped, no source: {plan.dropped.map((d) => `${d.label} (${d.value})`).join(', ')}
        </p>
      )}
    </Section>
  );
}

export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="micro mb-2">{title}</h3>
      {children}
    </section>
  );
}

export function Kv({ data }: { data: Record<string, unknown> }) {
  const rows = Object.entries(data).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!rows.length) return <p className="text-xs text-muted">None</p>;
  return (
    <dl className="mt-1.5 grid grid-cols-[minmax(80px,auto)_1fr] gap-x-3 gap-y-1 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-2 font-mono truncate">{k}</dt>
          <dd className="font-mono break-all">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

function HitList({ label, hits, tone }: { label: string; hits: Hit[]; tone: BadgeTone }) {
  if (!hits.length) return null;
  return (
    <div className="mb-3">
      <div className="text-[11px] text-muted mb-1">{label}</div>
      <ul className="space-y-1.5">
        {hits.map((h, i) => (
          <li key={h.id ?? i} className="rounded-md border border-border px-2.5 py-1.5">
            <div className="flex items-center gap-2">
              <Badge tone={tone} className="font-mono">{h.intent ?? '—'}</Badge>
              {h.score != null && <span className="ml-auto text-[11px] text-muted tnum">{h.score.toFixed(3)}</span>}
            </div>
            <p className="text-xs mt-1 line-clamp-2">{h.text}</p>
            {h.reply && <p className="text-[11px] text-muted mt-0.5 line-clamp-2">→ {h.reply}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

const SOURCE_LABEL: Record<Candidate['sources'][number], string> = { classifier: 'classifier', retrieval: 'memory', transition: 'flow' };

/** The intents the turn nearly picked, as score bars, each with "Use this intent". */
function Candidates({ list, threshold, forced, onRerun, busy }: {
  list: Candidate[]; threshold: number | null; forced: boolean; onRerun?: (intent: string) => void; busy: boolean;
}) {
  const t = threshold != null && threshold > 0 && threshold < 1 ? threshold : null;
  return (
    <div className="space-y-1.5">
      <ul className="space-y-1.5" aria-label="Intent candidates by score">
        {list.map((c) => (
          <li key={c.intent} className="group">
            <div className="flex items-center gap-2 text-xs">
              <span className={cn('font-mono truncate', c.picked && 'font-semibold')}>{c.intent}</span>
              {c.picked && <Badge tone="brand"><CheckCircle2 size={11} aria-hidden /> {forced ? 'chosen by trainer' : 'used'}</Badge>}
              <span className="text-[10px] text-muted-2">{c.sources.map((s) => SOURCE_LABEL[s]).join(' + ')}</span>
              <span className="ml-auto tnum text-muted">{c.score.toFixed(2)}</span>
            </div>
            <div className="mt-1 flex items-center gap-2">
              <div className="relative h-2 flex-1 rounded-full bg-surface-3" role="presentation">
                <div className={cn('absolute inset-y-0 left-0 rounded-full', c.picked ? 'bg-brand-400' : 'bg-brand-400/45')}
                  style={{ width: `${Math.max(2, c.score * 100)}%` }} />
                {t != null && <div className="absolute -inset-y-0.5 w-px bg-foreground/60" style={{ left: `${t * 100}%` }} aria-hidden />}
              </div>
              {onRerun && !c.picked && (
                <button type="button" disabled={busy} onClick={() => onRerun(c.intent)}
                  className="shrink-0 inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-50"
                  title={`Run this turn again as ${c.intent}; the pick waits in Review`}>
                  <RotateCcw size={11} aria-hidden /> Use this intent
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {t != null && <p className="text-[11px] text-muted-2">The line marks the intent&apos;s confidence threshold ({t.toFixed(2)}).</p>}
    </div>
  );
}
