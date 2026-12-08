'use client';
// Small SVG charts for the Reports screen. Thin marks, one axis, recessive grid,
// a hover tooltip on every mark, and text in text tokens (never the series colour).
import { useId, useState } from 'react';
import { cn } from '@/lib/cn';

/** Studio modes, in fixed order (validated on the Studio surface: CVD ΔE ≥ 12.8). */
export const MODE_COLORS = { strict: '#338ced', open: '#e76624', training: '#00a888' } as const;
/** Outcome status colours: reserved, always paired with an icon and a label. */
export const STATUS = {
  answered: { color: '#0aac23', icon: '✓', label: 'Answered' },
  asked: { color: '#fbb315', icon: '?', label: 'Asked the customer' },
  fallback: { color: '#dc3c3d', icon: '!', label: 'Fell back' },
} as const;
export type Status = keyof typeof STATUS;

type Tip = { x: number; y: number; text: string } | null;

/** Positions a tooltip over an SVG chart; coordinates are in viewBox units mapped to percent. */
function Tooltip({ tip, w, h }: { tip: Tip; w: number; h: number }) {
  if (!tip) return null;
  const left = (tip.x / w) * 100;
  return (
    <div role="status" className="pointer-events-none absolute z-10 max-w-64 -translate-y-full rounded-md border border-border-2 bg-surface-3 px-2.5 py-1.5 text-xs text-foreground shadow-[var(--shadow-2)] whitespace-pre-line"
      style={{ left: `${Math.min(Math.max(left, 8), 78)}%`, top: `${(tip.y / h) * 100}%`, transform: 'translate(-50%, calc(-100% - 6px))' }}>
      {tip.text}
    </div>
  );
}

/** Turns per period as columns, with the failed share drawn inside each column. */
export function ActivityColumns({ rows, format }: {
  rows: { bucket: number; turns: number; failures: number; p50_ms: number | null }[];
  format: (t: number) => string;
}) {
  const [tip, setTip] = useState<Tip>(null);
  const W = 640, H = 200, L = 32, B = 26, T = 10, R = 8;
  const max = Math.max(1, ...rows.map((r) => r.turns));
  const step = (W - L - R) / Math.max(rows.length, 1);
  const bw = Math.max(3, Math.min(28, step - 2));
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const ticks = [0, Math.ceil(max / 2), max].filter((v, i, a) => a.indexOf(v) === i);
  const labelEvery = Math.ceil(rows.length / 6);
  return (
    <div className="relative" onPointerLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Turns per period, with failures">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className="stroke-border" strokeWidth={1} />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" className="fill-muted-2 text-[10px]">{v}</text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x = L + i * step + (step - bw) / 2;
          const text = `${format(r.bucket)}\n${r.turns} turns, ${r.failures} failed${r.p50_ms != null ? `\nmedian ${(r.p50_ms / 1000).toFixed(1)} s` : ''}`;
          return (
            <g key={r.bucket} onPointerEnter={() => setTip({ x: x + bw / 2, y: y(r.turns), text })}>
              <rect x={L + i * step} y={T} width={step} height={H - T - B} fill="transparent" />
              {r.turns > 0 && <rect x={x} y={y(r.turns)} width={bw} height={H - B - y(r.turns)} rx={Math.min(4, bw / 2)} fill="var(--brand-400)" />}
              {r.failures > 0 && <rect x={x} y={y(r.failures)} width={bw} height={H - B - y(r.failures)} rx={Math.min(4, bw / 2)} fill={STATUS.fallback.color} stroke="var(--surface)" strokeWidth={2} />}
              {i % labelEvery === 0 && <text x={x + bw / 2} y={H - 8} textAnchor="middle" className="fill-muted-2 text-[10px]">{format(r.bucket)}</text>}
            </g>
          );
        })}
      </svg>
      <Tooltip tip={tip} w={W} h={H} />
    </div>
  );
}

/** Horizontal bars with direct value labels (HTML, so labels keep their size in narrow cards). */
export function HBars({ rows, format = String, color = 'var(--brand-400)', empty = 'No recorded data.' }: {
  rows: { label: string; value: number; note?: string; color?: string }[];
  format?: (v: number) => string;
  color?: string;
  empty?: string;
}) {
  if (!rows.length) return <p className="text-sm text-muted">{empty}</p>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="space-y-1.5">
      {rows.map((r) => (
        <li key={r.label} className="grid grid-cols-[minmax(84px,38%)_1fr_auto] items-center gap-2 text-xs" title={r.note ?? `${r.label}: ${format(r.value)}`}>
          <span className="truncate text-foreground">{r.label}</span>
          <span className="h-2.5 rounded-full bg-surface-2">
            <span className="block h-full rounded-full" style={{ width: `${Math.max(2, (r.value / max) * 100)}%`, background: r.color ?? color }} />
          </span>
          <span className="tnum text-muted">{format(r.value)}</span>
        </li>
      ))}
    </ul>
  );
}

/** From-intent × to-intent counts as a heatmap (one hue, light to dark by count). */
export function TransitionHeatmap({ rows }: { rows: { from_intent: string; to_intent: string; turns: number }[] }) {
  const [tip, setTip] = useState<Tip>(null);
  const id = useId();
  if (!rows.length) return <p className="text-sm text-muted">No consecutive turns in this range yet.</p>;
  const froms = [...new Set(rows.map((r) => r.from_intent))].sort();
  const tos = [...new Set(rows.map((r) => r.to_intent))].sort();
  const max = Math.max(...rows.map((r) => r.turns));
  const cell = 26, L = 168, T = 112;
  const W = L + tos.length * cell + 4, H = T + froms.length * cell + 4;
  const at = new Map(rows.map((r) => [`${r.from_intent}|${r.to_intent}`, r.turns]));
  const short = (s: string) => (s.length > 22 ? `${s.slice(0, 21)}…` : s).replaceAll('_', ' ');
  return (
    <div className="relative overflow-x-auto" onPointerLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ minWidth: Math.min(W, 640) }} className="w-full" role="img" aria-labelledby={id}>
        <title id={id}>Intent transitions: rows are the earlier intent, columns the next one</title>
        {tos.map((t, j) => (
          <text key={t} transform={`translate(${L + j * cell + cell / 2 + 4},${T - 6}) rotate(-50)`} className="fill-muted text-[10px]">{short(t)}</text>
        ))}
        {froms.map((f, i) => (
          <g key={f}>
            <text x={L - 8} y={T + i * cell + cell / 2 + 4} textAnchor="end" className="fill-muted text-[10px]">{short(f)}</text>
            {tos.map((t, j) => {
              const n = at.get(`${f}|${t}`) ?? 0;
              const x = L + j * cell, y = T + i * cell;
              return (
                <rect key={t} x={x + 1} y={y + 1} width={cell - 2} height={cell - 2} rx={3}
                  fill={n ? 'var(--brand-300)' : 'var(--surface-2)'} fillOpacity={n ? 0.18 + 0.82 * (n / max) : 1}
                  onPointerEnter={() => setTip({ x: x + cell / 2, y, text: `${f.replaceAll('_', ' ')} → ${t.replaceAll('_', ' ')}\n${n} turn${n === 1 ? '' : 's'}` })} />
              );
            })}
          </g>
        ))}
      </svg>
      <Tooltip tip={tip} w={W} h={H} />
    </div>
  );
}

export type ModeStats = { mode: keyof typeof MODE_COLORS; label: string; turns: number; confidence: number | null; fallbackRate: number | null; guardedRate: number | null; medianMs: number | null };

/** Small multiples: one row per metric, one bar per mode, direct labels. */
export function ModeComparison({ stats }: { stats: ModeStats[] }) {
  const metrics: { key: string; title: string; get: (s: ModeStats) => number | null; fmt: (v: number) => string; max?: number; better: string }[] = [
    { key: 'turns', title: 'Turns', get: (s) => s.turns, fmt: (v) => String(v), better: 'volume' },
    { key: 'conf', title: 'Average intent confidence', get: (s) => s.confidence, fmt: (v) => v.toFixed(2), max: 1, better: 'higher is surer' },
    { key: 'fb', title: 'Fell back', get: (s) => s.fallbackRate, fmt: (v) => `${v}%`, max: 100, better: 'lower is better' },
    { key: 'guard', title: 'Guard fired', get: (s) => s.guardedRate, fmt: (v) => `${v}%`, max: 100, better: 'safety checks that stepped in' },
    { key: 'ms', title: 'Median reply time', get: (s) => s.medianMs, fmt: (v) => `${(v / 1000).toFixed(1)} s`, better: 'lower is faster' },
  ];
  return (
    <div className="space-y-4">
      <ul className="flex flex-wrap gap-4 text-xs text-muted" aria-label="Legend">
        {stats.map((s) => (
          <li key={s.mode} className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: MODE_COLORS[s.mode] }} />{s.label}</li>
        ))}
      </ul>
      <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-3">
        {metrics.map((m) => {
          const vals = stats.map((s) => m.get(s));
          const max = m.max ?? Math.max(1, ...vals.map((v) => v ?? 0));
          return (
            <figure key={m.key} className="space-y-1.5">
              <figcaption className="text-xs"><span className="text-foreground font-medium">{m.title}</span> <span className="text-muted-2">({m.better})</span></figcaption>
              {stats.map((s, i) => {
                const v = vals[i];
                return (
                  <div key={s.mode} className="grid grid-cols-[64px_1fr_56px] items-center gap-2 text-xs" title={`${s.label}: ${v == null ? 'no data' : m.fmt(v)}`}>
                    <span className="text-muted">{s.label}</span>
                    <span className="h-2.5 rounded-full bg-surface-2">
                      {v != null && <span className="block h-full rounded-full" style={{ width: `${Math.max(2, (v / max) * 100)}%`, background: MODE_COLORS[s.mode] }} />}
                    </span>
                    <span className={cn('tnum text-right', v == null ? 'text-muted-2' : 'text-foreground')}>{v == null ? '—' : m.fmt(v)}</span>
                  </div>
                );
              })}
            </figure>
          );
        })}
      </div>
    </div>
  );
}
