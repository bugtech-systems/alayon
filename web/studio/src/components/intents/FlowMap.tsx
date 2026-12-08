'use client';
// Flowchart of the intent catalog: one box per intent, an arrow for every
// "next intent" link. Intents nobody leads to start on the left; each step along
// the links moves one column right. Selecting a box highlights where it comes
// from (incoming) and where it can go (outgoing).
import { useMemo } from 'react';
import { cn } from '@/lib/cn';

export type FlowNode = { name: string; scope: string | null; active: boolean; terminal: boolean; tool: string | null; writes: boolean };
type Placed = FlowNode & { col: number; row: number; x: number; y: number };

const W = 168;
const H = 38;
const GAP_X = 70;
const GAP_Y = 14;
const PAD = 16;

export function layoutFlow(nodes: FlowNode[], edges: [string, string][]) {
  const names = new Set(nodes.map((n) => n.name));
  const out = new Map<string, string[]>();
  const indeg = new Map<string, number>(nodes.map((n) => [n.name, 0]));
  for (const [a, b] of edges) {
    if (!names.has(a) || !names.has(b) || a === b) continue;
    out.set(a, [...(out.get(a) ?? []), b]);
    indeg.set(b, (indeg.get(b) ?? 0) + 1);
  }
  // Longest-path-ish layering by BFS from intents nobody leads to; cycles keep their first depth.
  const depth = new Map<string, number>();
  const queue = nodes.filter((n) => !indeg.get(n.name)).map((n) => n.name);
  for (const r of queue) depth.set(r, 0);
  if (!queue.length && nodes[0]) { depth.set(nodes[0].name, 0); queue.push(nodes[0].name); }
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nx of out.get(cur) ?? []) {
      if (!depth.has(nx)) { depth.set(nx, Math.min(5, (depth.get(cur) ?? 0) + 1)); queue.push(nx); }
    }
  }
  for (const n of nodes) if (!depth.has(n.name)) depth.set(n.name, 0);
  const cols = new Map<number, FlowNode[]>();
  for (const n of [...nodes].sort((a, b) => (a.scope ?? '').localeCompare(b.scope ?? '') || a.name.localeCompare(b.name))) {
    const d = depth.get(n.name) ?? 0;
    cols.set(d, [...(cols.get(d) ?? []), n]);
  }
  const placed: Placed[] = [];
  for (const [col, list] of cols) {
    list.forEach((n, row) => placed.push({ ...n, col, row, x: PAD + col * (W + GAP_X), y: PAD + row * (H + GAP_Y) }));
  }
  const width = PAD * 2 + (Math.max(0, ...placed.map((p) => p.col)) + 1) * (W + GAP_X) - GAP_X;
  const height = PAD * 2 + Math.max(1, ...[...cols.values()].map((l) => l.length)) * (H + GAP_Y) - GAP_Y;
  return { placed, width, height };
}

export function FlowMap({
  nodes, edges, selected, onSelect,
}: {
  nodes: FlowNode[];
  edges: [string, string][];
  selected?: string | null;
  onSelect?: (name: string) => void;
}) {
  const { placed, width, height } = useMemo(() => layoutFlow(nodes, edges), [nodes, edges]);
  const at = useMemo(() => new Map(placed.map((p) => [p.name, p])), [placed]);
  const related = useMemo(() => {
    const s = new Set<string>();
    if (!selected) return s;
    for (const [a, b] of edges) { if (a === selected) s.add(b); if (b === selected) s.add(a); }
    return s;
  }, [edges, selected]);

  if (!nodes.length) return <p className="text-sm text-muted p-4">No intents yet.</p>;
  return (
    <div className="overflow-auto scroll-region rounded-lg border border-border bg-surface-2/30">
      <svg width={width} height={height} role="img" aria-label={`Intent flow map: ${nodes.length} intents, ${edges.length} links`} className="block">
        <defs>
          <marker id="fm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="currentColor" />
          </marker>
        </defs>
        {edges.map(([a, b], i) => {
          const p = at.get(a); const q = at.get(b);
          if (!p || !q || a === b) return null;
          const hot = selected && (a === selected || b === selected);
          const back = q.col <= p.col;
          const x1 = p.x + W; const y1 = p.y + H / 2;
          const x2 = back ? q.x + W : q.x; const y2 = q.y + H / 2;
          const d = back
            ? `M${x1},${y1} C${x1 + 40},${y1} ${x2 + 40},${y2} ${x2 + 2},${y2}`
            : `M${x1},${y1} C${x1 + GAP_X / 2},${y1} ${x2 - GAP_X / 2},${y2} ${x2 - 2},${y2}`;
          return (
            <path key={i} d={d} fill="none" markerEnd="url(#fm-arrow)"
              className={cn(hot ? 'text-brand-400' : 'text-border-2', back && 'opacity-70')}
              stroke="currentColor" strokeWidth={hot ? 1.8 : 1} strokeDasharray={back ? '4 3' : undefined}
              opacity={selected && !hot ? 0.25 : 1} />
          );
        })}
        {placed.map((p) => {
          const isSel = p.name === selected;
          const dim = Boolean(selected) && !isSel && !related.has(p.name);
          return (
            <g key={p.name} transform={`translate(${p.x},${p.y})`} opacity={dim ? 0.35 : 1}
              role={onSelect ? 'button' : undefined} tabIndex={onSelect ? 0 : undefined} aria-label={`${p.name}${p.tool ? `, calls ${p.tool}` : ''}`}
              className={onSelect ? 'cursor-pointer outline-none' : undefined}
              onClick={() => onSelect?.(p.name)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect?.(p.name); } }}>
              <rect width={W} height={H} rx={8}
                className={cn('stroke-[1.2]', isSel ? 'fill-brand-500/25 stroke-brand-400' : p.active ? 'fill-surface stroke-border-2' : 'fill-surface-2 stroke-border')}
                strokeDasharray={p.active ? undefined : '3 3'} />
              {p.writes && <rect x={W - 6} y={6} width={3} height={H - 12} rx={1.5} className="fill-warning" />}
              <text x={10} y={16} className={cn('text-[11px] font-mono', p.active ? 'fill-foreground' : 'fill-muted')}>{p.name.length > 22 ? `${p.name.slice(0, 21)}…` : p.name}</text>
              <text x={10} y={30} className="text-[9.5px] fill-muted-2">
                {[p.scope, p.tool ? `⚙ ${p.tool}` : null, p.terminal ? 'ends' : null].filter(Boolean).join(' · ').slice(0, 30)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
