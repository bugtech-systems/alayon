'use client';
// Intent flow tracing: sessions move left to right through their intents, one column per
// step. Band width is the number of sessions. Where sessions end is a small outcome marker
// beside the intent they ended on (answered, waiting on the customer, fell back), so no band
// has to cross the chart. Built from /analytics/loop/flows.
import { useId, useMemo, useState } from 'react';
import { HatchDefs, STATUS } from './charts';

export type FlowNode = { id: string; step: number; intent: string; sessions: number; answered: number; asked: number; fallback: number };
export type FlowLink = { from: string; to: string; sessions: number };

const END: Record<string, { label: string; color: string; icon: string; hatched?: boolean }> = {
  'end:answered': { label: STATUS.answered.label, color: STATUS.answered.color, icon: STATUS.answered.icon },
  'end:asked': { label: 'Waiting on customer', color: STATUS.asked.color, icon: STATUS.asked.icon },
  'end:fallback': { label: STATUS.fallback.label, color: STATUS.fallback.color, icon: STATUS.fallback.icon, hatched: true },
  'end:more': { label: 'Went on longer', color: 'var(--muted-2)', icon: '…' },
};
const PER_COLUMN = 6;
const words = (s: string) => s.replaceAll('_', ' ');

type Exit = Record<keyof typeof END, number>;
type Box = { id: string; col: number; label: string; sessions: number; x: number; y: number; h: number; intent?: string; node?: FlowNode; exits: Exit };
const noExits = (): Exit => ({ 'end:answered': 0, 'end:asked': 0, 'end:fallback': 0, 'end:more': 0 });

/** Lay out the step columns (folding the smaller intents of a step into "Other") and link bands. */
function layout(nodes: FlowNode[], links: FlowLink[], W: number) {
  const steps = Math.max(0, ...nodes.map((n) => n.step)) + 1;
  const remap = new Map<string, string>();
  const boxes = new Map<string, Box>();
  for (let s = 0; s < steps; s++) {
    const col = nodes.filter((n) => n.step === s).sort((a, b) => b.sessions - a.sessions);
    col.forEach((n, i) => {
      const other = !(i < PER_COLUMN - 1 || col.length <= PER_COLUMN);
      const id = other ? `${s}:__other` : n.id;
      remap.set(n.id, id);
      const b = boxes.get(id) ?? { id, col: s, label: other ? 'Other intents' : words(n.intent), intent: other ? undefined : n.intent, node: other ? undefined : n, sessions: 0, x: 0, y: 0, h: 0, exits: noExits() };
      b.sessions += n.sessions;
      boxes.set(id, b);
    });
  }
  const merged = new Map<string, FlowLink>();
  for (const l of links) {
    const from = remap.get(l.from) ?? l.from;
    if (l.to.startsWith('end:')) {
      const b = boxes.get(from);
      if (b && l.to in b.exits) b.exits[l.to as keyof Exit] += l.sessions;
      continue;
    }
    const to = remap.get(l.to) ?? l.to;
    const k = `${from}>${to}`;
    merged.set(k, { from, to, sessions: (merged.get(k)?.sessions ?? 0) + l.sessions });
  }
  const byCol = Array.from({ length: steps }, (_, c) => [...boxes.values()].filter((b) => b.col === c).sort((a, b) => b.sessions - a.sessions));
  const maxCount = Math.max(1, ...byCol.map((c) => c.length));
  const gap = 16;
  const H = Math.max(220, maxCount * 46);
  const maxTotal = Math.max(1, ...byCol.map((c) => c.reduce((a, b) => a + b.sessions, 0)));
  const k = (H - gap * (maxCount - 1)) / maxTotal;
  const nodeW = 10, labelRoom = 160;
  const colX = (c: number) => (steps === 1 ? 0 : (c * (W - labelRoom - nodeW)) / (steps - 1));
  for (const col of byCol) {
    let y = 0;
    for (const b of col) { b.x = colX(b.col); b.h = Math.max(4, b.sessions * k); b.y = y; y += b.h + gap; }
  }
  // Bands leave and enter each box stacked in the order of the boxes they connect to.
  const out = new Map<string, number>(), inn = new Map<string, number>();
  const bands = [...merged.values()].filter((l) => boxes.has(l.from) && boxes.has(l.to))
    .sort((a, b) => boxes.get(a.from)!.y - boxes.get(b.from)!.y || boxes.get(a.to)!.y - boxes.get(b.to)!.y)
    .map((l) => {
      const s = boxes.get(l.from)!, t = boxes.get(l.to)!;
      const w = Math.max(1.5, l.sessions * k);
      const y0 = s.y + (out.get(s.id) ?? 0) + w / 2; out.set(s.id, (out.get(s.id) ?? 0) + w);
      const y1 = t.y + (inn.get(t.id) ?? 0) + w / 2; inn.set(t.id, (inn.get(t.id) ?? 0) + w);
      const x0 = s.x + nodeW + 7, x1 = t.x, mx = (x0 + x1) / 2;
      return { ...l, w, d: `M${x0},${y0} C${mx},${y0} ${mx},${y1} ${x1},${y1}`, s, t };
    });
  return { boxes: [...boxes.values()], bands, nodeW, steps, H, k };
}

const halo = { paintOrder: 'stroke', stroke: 'var(--surface)', strokeWidth: 3, strokeLinejoin: 'round' } as const;

export function FlowDiagram({ nodes, links, onIntent }: { nodes: FlowNode[]; links: FlowLink[]; onIntent?: (intent: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const hatch = useId().replaceAll(':', '');
  const W = 960;
  const { boxes, bands, nodeW, steps, H, k } = useMemo(() => layout(nodes, links, W), [nodes, links]);
  if (!nodes.length) return <p className="text-sm text-muted">No sessions in this range yet.</p>;
  const near = (id: string) => !hover || hover === id || bands.some((b) => (b.from === hover && b.to === id) || (b.to === hover && b.from === id));
  const exitText = (e: Exit) => (Object.keys(END) as (keyof Exit)[]).filter((x) => e[x]).map((x) => `${e[x]} ${END[x].label.toLowerCase()}`).join(', ');
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted">
        <span>{Array.from({ length: steps }, (_, i) => `Step ${i + 1}`).join('  ›  ')}</span>
        <ul className="flex flex-wrap gap-3" aria-label="Legend: the marker beside an intent shows how sessions ended there">
          <li className="text-muted-2">Ended at this intent:</li>
          {Object.entries(END).map(([key, e]) => (
            <li key={key} className="flex items-center gap-1.5">
              <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: e.hatched ? `repeating-linear-gradient(45deg, ${e.color} 0 2px, color-mix(in srgb, ${e.color} 45%, var(--surface)) 2px 4px)` : e.color }} />
              {e.icon} {e.label}
            </li>
          ))}
        </ul>
      </div>
      <div className="relative overflow-x-auto" onPointerLeave={() => { setHover(null); setTip(null); }}>
        <svg viewBox={`-4 -4 ${W + 8} ${H + 8}`} style={{ minWidth: 720 }} className="w-full" role="img" aria-label="Intent flow: how sessions move from one intent to the next, and where they end">
          <HatchDefs id={hatch} />
          {bands.map((b) => {
            const on = !hover || hover === b.from || hover === b.to;
            return (
              <path key={`${b.from}>${b.to}`} d={b.d} fill="none" strokeWidth={b.w} stroke="var(--brand-300)" strokeOpacity={on ? 0.38 : 0.07}
                onPointerEnter={() => setTip({ x: (b.s.x + b.t.x) / 2, y: (b.s.y + b.t.y) / 2, text: `${b.s.label} → ${b.t.label}\n${b.sessions} session${b.sessions === 1 ? '' : 's'}` })} />
            );
          })}
          {boxes.map((b) => {
            const n = b.node;
            const ended = exitText(b.exits);
            const text = `${b.label}, step ${b.col + 1}\n${b.sessions} session${b.sessions === 1 ? '' : 's'}${ended ? `\nEnded here: ${ended}` : ''}${n && b.intent && onIntent ? '\nSelect to filter the report to this intent' : ''}`;
            let ey = b.y;
            return (
              <g key={b.id} opacity={near(b.id) ? 1 : 0.35} className={b.intent && onIntent ? 'cursor-pointer' : undefined}
                onPointerEnter={() => { setHover(b.id); setTip({ x: b.x + nodeW, y: b.y, text }); }}
                onClick={() => b.intent && onIntent?.(b.intent)}>
                <rect x={b.x} y={b.y} width={nodeW} height={b.h} rx={3} fill="var(--brand-400)" />
                {(Object.keys(END) as (keyof Exit)[]).map((key) => {
                  const v = b.exits[key];
                  if (!v) return null;
                  const h = Math.max(2, v * k);
                  const y = ey; ey += h + 1;
                  return (
                    <g key={key}>
                      <rect x={b.x + nodeW + 2} y={y} width={5} height={h} rx={1.5} fill={END[key].color} />
                      {END[key].hatched && <rect x={b.x + nodeW + 2} y={y} width={5} height={h} rx={1.5} fill={`url(#${hatch})`} />}
                    </g>
                  );
                })}
                <text x={b.x + nodeW + 11} y={b.y + Math.min(b.h / 2, 12) + 4} className="fill-foreground text-[11px]" style={halo}>
                  {b.label.length > 24 ? `${b.label.slice(0, 23)}…` : b.label}
                  <tspan className="fill-muted-2"> {b.sessions}</tspan>
                </text>
              </g>
            );
          })}
        </svg>
        {tip && (
          <div role="status" className="pointer-events-none absolute z-10 max-w-72 rounded-md border border-border-2 bg-surface-3 px-2.5 py-1.5 text-xs text-foreground shadow-[var(--shadow-2)] whitespace-pre-line"
            style={{ left: `${Math.min(Math.max((tip.x / W) * 100, 6), 80)}%`, top: `${(tip.y / H) * 100}%`, transform: 'translate(-30%, calc(-100% - 6px))' }}>
            {tip.text}
          </div>
        )}
      </div>
    </div>
  );
}
