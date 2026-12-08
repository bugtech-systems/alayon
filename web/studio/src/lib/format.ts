// Display formatting shared by every screen. Values stay raw in data; format only here.

/** A duration: "840 ms", "12.3 s"; '' when unknown. */
export const duration = (ms: number | null | undefined) =>
  (ms == null || !Number.isFinite(ms) ? '' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

/** A duration in seconds, as reply times are read: "12.3 s"; '—' when unknown. */
export const seconds = (ms: number | null | undefined) => (ms == null || !Number.isFinite(ms) ? '—' : `${(ms / 1000).toFixed(1)} s`);

/** A percentage already in 0–100: "12.5%"; '—' when unknown. */
export const pct = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : `${v}%`);

/** A timestamp (ms or ISO) in the viewer's locale: "8 Dec, 9:05 AM". */
export function dateTime(v: number | string | null | undefined): string {
  if (v == null || v === '') return '—';
  const d = new Date(typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** snake_case intent and stage names as words: "order_create" → "order create". */
export const words = (s: string | null | undefined) => (s ?? '').replaceAll('_', ' ');
