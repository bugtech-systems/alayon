// "slot: value" lines ⇄ an answers object, for the persona and goal editors.
export function parseLines(text: string): { values: Record<string, string | number>; bad: string[] } {
  const values: Record<string, string | number> = {};
  const bad: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([a-z0-9_ ]+)\s*[:=]\s*(.+)$/i.exec(line);
    if (!m) { bad.push(line); continue; }
    const key = m[1].trim().toLowerCase().replace(/\s+/g, '_');
    const v = m[2].trim();
    values[key] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  }
  return { values, bad };
}
export const toLines = (o: Record<string, unknown> | null | undefined) =>
  Object.entries(o ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n');
