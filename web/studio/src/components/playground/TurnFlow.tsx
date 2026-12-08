'use client';
// Flow tab: the selected turn drawn as a flowchart of the agent loop. The path the
// turn took is solid and coloured by outcome; branches it did not take are faded.
import type { StageStatus, TurnView } from '@/lib/pipeline';
import { duration } from '@/lib/format';
import { cn } from '@/lib/cn';

type Node = { id: string; kind: 'box' | 'diamond' | 'pill'; x: number; y: number; title: string; sub?: string; status: StageStatus | 'idle'; taken: boolean };

const BW = 196;
const BH = 44;
const DW = 150;
const DH = 56;
const CX = 120; // main column centre
const SX = 330; // side branch centre
const WIDTH = 440;

const fill: Record<StageStatus | 'idle', string> = {
  done: 'fill-success/15 stroke-success/60',
  warn: 'fill-warning/15 stroke-warning/70',
  fail: 'fill-danger/15 stroke-danger/70',
  ask: 'fill-info/15 stroke-info/70',
  skip: 'fill-surface-2 stroke-border-2',
  idle: 'fill-surface stroke-border',
};

export function TurnFlow({ view }: { view: TurnView }) {
  const st = Object.fromEntries(view.stages.map((s) => [s.key, s]));
  const asking = view.awaiting === 'slots';
  const confirming = view.awaiting === 'confirmation';
  const hasTools = view.tools.length > 0;
  const writes = view.tools.filter((t) => t.write);
  const failed = view.tools.some((t) => !t.ok);
  const toolLine = hasTools ? view.tools.map((t) => `${t.tool}${t.ok ? '' : ' ✗'}`).join(', ') : 'no tool needed';

  let y = 20;
  const step = (h: number) => { const at = y; y += h + 26; return at; };
  const nodes: Node[] = [];
  nodes.push({ id: 'msg', kind: 'pill', x: CX, y: step(32), title: 'Customer message', sub: view.language?.in ? `language: ${view.language.in}` : undefined, status: 'done', taken: true });
  nodes.push({ id: 'understand', kind: 'box', x: CX, y: step(BH), title: 'Understand', sub: st.understand?.ms != null ? `customer + history · ${duration(st.understand.ms)}` : 'customer + history', status: st.understand?.status ?? 'done', taken: true });
  nodes.push({ id: 'plan', kind: 'box', x: CX, y: step(BH), title: `Plan: ${view.intent ?? 'no intent'}`, sub: `${view.confidence != null ? `confidence ${view.confidence.toFixed(2)} · ` : ''}${view.routedBy.replace(/_/g, ' ')}`, status: st.plan?.status ?? 'done', taken: true });
  const d1 = step(DH);
  nodes.push({ id: 'd_missing', kind: 'diamond', x: CX, y: d1, title: 'Details missing?', status: asking ? 'ask' : 'done', taken: true });
  nodes.push({ id: 'ask', kind: 'box', x: SX, y: d1 + (DH - BH) / 2, title: 'Ask for details', sub: asking ? (view.missing.join(', ') || 'missing details') : 'not needed', status: asking ? 'ask' : 'idle', taken: asking });
  const d2 = step(DH);
  nodes.push({ id: 'd_confirm', kind: 'diamond', x: CX, y: d2, title: 'Write needs a yes?', status: confirming ? 'ask' : asking ? 'idle' : 'done', taken: !asking });
  nodes.push({ id: 'confirm', kind: 'box', x: SX, y: d2 + (DH - BH) / 2, title: 'Ask to confirm', sub: confirming ? `before ${view.loop.confirmation?.tool ?? 'the write'}` : writes.length ? 'customer said yes' : 'not needed', status: confirming ? 'ask' : 'idle', taken: confirming });
  const ranTools = !asking && !confirming;
  nodes.push({ id: 'process', kind: 'box', x: CX, y: step(BH), title: `Process${writes.length ? ' (writes POS)' : ''}`, sub: toolLine, status: ranTools ? (hasTools ? (failed ? 'fail' : 'done') : 'skip') : 'idle', taken: ranTools });
  nodes.push({ id: 'review', kind: 'box', x: CX, y: step(BH), title: 'Review', sub: view.guards.length ? `guards: ${view.guards.map((g) => g.replace(/_/g, ' ')).join(', ')}` : 'no guard fired', status: st.review?.status ?? 'done', taken: true });
  nodes.push({ id: 'respond', kind: 'box', x: CX, y: step(BH), title: 'Respond', sub: `${view.models?.compose ?? 'composer'}${st.respond?.ms != null ? ` · ${duration(st.respond.ms)}` : ''}`, status: 'done', taken: true });
  nodes.push({ id: 'next', kind: 'pill', x: CX, y: step(32), title: view.nextIntent ? `Next: ${view.nextIntent}` : 'No next intent', status: view.nextIntent ? 'done' : 'skip', taken: true });
  const height = y;

  const at = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const bottom = (n: Node) => n.y + (n.kind === 'diamond' ? DH : n.kind === 'pill' ? 32 : BH);
  const edges: { from: string; to: string; label?: string; taken: boolean; side?: 'right' | 'back' }[] = [
    { from: 'msg', to: 'understand', taken: true },
    { from: 'understand', to: 'plan', taken: true },
    { from: 'plan', to: 'd_missing', taken: true },
    { from: 'd_missing', to: 'ask', label: 'yes', taken: asking, side: 'right' },
    { from: 'd_missing', to: 'd_confirm', label: 'no', taken: !asking },
    { from: 'd_confirm', to: 'confirm', label: 'yes', taken: confirming, side: 'right' },
    { from: 'd_confirm', to: 'process', label: 'no / approved', taken: ranTools },
    { from: 'process', to: 'review', taken: ranTools },
    { from: 'ask', to: 'review', taken: asking, side: 'back' },
    { from: 'confirm', to: 'review', taken: confirming, side: 'back' },
    { from: 'review', to: 'respond', taken: true },
    { from: 'respond', to: 'next', taken: true },
  ];

  return (
    <div className="p-4 space-y-3">
      <p className="text-[11px] text-muted">How this turn moved through the agent loop. Solid boxes are the path it took; faded ones are branches it skipped.</p>
      <svg viewBox={`0 0 ${WIDTH} ${height}`} className="w-full max-w-md" role="img"
        aria-label={`Turn flow: ${nodes.filter((n) => n.taken).map((n) => n.title).join(', then ')}`}>
        <defs>
          <marker id="tf-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="currentColor" />
          </marker>
        </defs>
        {edges.map((e, i) => {
          const a = at[e.from]; const b = at[e.to];
          let d: string; let lx: number; let ly: number;
          if (e.side === 'right') {
            const y0 = a.y + DH / 2; const x0 = a.x + DW / 2; const x1 = b.x - BW / 2;
            d = `M${x0},${y0} L${x1 - 2},${y0}`; lx = (x0 + x1) / 2; ly = y0 - 5;
          } else if (e.side === 'back') {
            const x0 = a.x; const y0 = bottom(a); const y1 = b.y + BH / 2; const x1 = b.x + BW / 2;
            d = `M${x0},${y0} L${x0},${y1} L${x1 + 2},${y1}`; lx = x0; ly = y0;
          } else {
            const x0 = a.x; const y0 = bottom(a); const y1 = b.y;
            d = `M${x0},${y0} L${x0},${y1 - 2}`; lx = x0 + 6; ly = (y0 + y1) / 2 + 3;
          }
          return (
            <g key={i} className={e.taken ? 'text-brand-400' : 'text-border-2'} opacity={e.taken ? 1 : 0.45}>
              <path d={d} fill="none" stroke="currentColor" strokeWidth={e.taken ? 1.6 : 1} strokeDasharray={e.taken ? undefined : '4 3'} markerEnd="url(#tf-arrow)" />
              {e.label && <text x={lx} y={ly} className="text-[9px] fill-muted" textAnchor={e.side === 'right' ? 'middle' : 'start'}>{e.label}</text>}
            </g>
          );
        })}
        {nodes.map((n) => (
          <g key={n.id} opacity={n.taken ? 1 : 0.45}>
            {n.kind === 'diamond' ? (
              <polygon points={`${n.x},${n.y} ${n.x + DW / 2},${n.y + DH / 2} ${n.x},${n.y + DH} ${n.x - DW / 2},${n.y + DH / 2}`}
                className={cn('stroke-[1.2]', fill[n.taken ? n.status : 'idle'])} />
            ) : (
              <rect x={n.x - (n.kind === 'pill' ? 85 : BW / 2)} y={n.y} width={n.kind === 'pill' ? 170 : BW} height={n.kind === 'pill' ? 32 : BH}
                rx={n.kind === 'pill' ? 16 : 8} className={cn('stroke-[1.2]', fill[n.taken ? n.status : 'idle'])} strokeDasharray={n.taken ? undefined : '4 3'} />
            )}
            <text x={n.x} y={n.y + (n.kind === 'diamond' ? DH / 2 + 3.5 : n.kind === 'pill' ? (n.sub ? 13 : 20) : 18)} textAnchor="middle"
              className={cn('text-[11px] font-medium', n.taken ? 'fill-foreground' : 'fill-muted')}>{clip(n.title, n.kind === 'diamond' ? 22 : 30)}</text>
            {n.sub && n.kind !== 'diamond' && (
              <text x={n.x} y={n.y + (n.kind === 'pill' ? 25 : 33)} textAnchor="middle" className="text-[9.5px] fill-muted">{clip(n.sub, 38)}</text>
            )}
          </g>
        ))}
      </svg>
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted">
        {([['done', 'done'], ['ask', 'waiting on customer'], ['warn', 'warning'], ['fail', 'failed'], ['skip', 'skipped']] as const).map(([k, label]) => (
          <li key={k} className="flex items-center gap-1"><svg width="10" height="10" aria-hidden><rect width="10" height="10" rx="2" className={fill[k]} /></svg>{label}</li>
        ))}
      </ul>
    </div>
  );
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
