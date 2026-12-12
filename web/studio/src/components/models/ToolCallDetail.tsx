'use client';
// One tool call, laid out as Input → Process → Output: what went in, each POS / SQL / HTTP
// step the tool ran (with status and time), and what came back. Used by the Test panel and the Tool log.
import Link from 'next/link';
import { Badge } from '@/components/ui/Badge';
import { duration } from '@/lib/format';
import type { ToolStep } from '@/lib/api/studio';

function Json({ value, label }: { value: unknown; label: string }) {
  if (value == null || (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value as object).length)) {
    return <p className="text-xs text-muted-2">None</p>;
  }
  return (
    <pre aria-label={label} className="max-h-72 overflow-auto rounded-md border border-border bg-surface p-2 text-[11px] font-mono whitespace-pre-wrap break-all">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function stepTitle(s: ToolStep) {
  if (s.kind === 'pos') return `Alayon POS API · ${s.method ?? 'GET'} ${s.path ?? ''}`;
  if (s.kind === 'http') return `HTTP · ${s.method ?? 'GET'} ${s.url ?? ''}`;
  if (s.kind === 'sql') return 'SQL query on the POS database';
  return s.kind;
}

export function ToolSteps({ steps }: { steps?: ToolStep[] | null }) {
  if (!steps?.length) return <p className="text-xs text-muted-2">The tool made no outside calls (it answered from cache or its own rules).</p>;
  return (
    <ol className="space-y-1.5">
      {steps.map((s, i) => {
        const failed = !!s.error || (s.status != null && s.status >= 400);
        return (
          <li key={i} className="rounded-md border border-border bg-surface px-2 py-1.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-muted-2 tabular-nums">{i + 1}.</span>
              <span className="font-mono break-all">{stepTitle(s)}</span>
              {s.status != null && <Badge tone={failed ? 'red' : 'green'}>{s.status}</Badge>}
              {s.error && s.status == null && <Badge tone="red">failed</Badge>}
              {s.rows != null && <Badge>{s.rows} row{s.rows === 1 ? '' : 's'}</Badge>}
              {s.ms != null && <span className="text-muted ml-auto tabular-nums">{duration(s.ms) || `${s.ms} ms`}</span>}
            </div>
            {s.query && <pre className="mt-1 overflow-auto text-[11px] font-mono text-muted whitespace-pre-wrap">{s.query}</pre>}
            {s.error && <p className="mt-1 text-danger break-words">{s.error}{s.code ? ` (${s.code})` : ''}</p>}
          </li>
        );
      })}
    </ol>
  );
}

/** The tool failed because the store's agent has no POS account it can open the store with. */
const ACCOUNT_CODES = new Set(['POS_STORE_MISMATCH', 'POS_AGENT_ACCOUNT']);
function needsPosAccount(data: unknown): boolean {
  const code = data && typeof data === 'object' ? (data as { pos_error?: unknown }).pos_error : null;
  return typeof code === 'string' && ACCOUNT_CODES.has(code);
}

export function ToolCallDetail({ args, steps, message, data, error, ok }: {
  args?: unknown; steps?: ToolStep[] | null; message?: string | null; data?: unknown; error?: string | null; ok?: boolean;
}) {
  return (
    <div className="grid gap-3 lg:grid-cols-3">
      <section aria-label="Input" className="min-w-0 space-y-1">
        <h4 className="text-xs font-medium text-muted">1. Input</h4>
        <Json value={args} label="Tool input" />
      </section>
      <section aria-label="Process" className="min-w-0 space-y-1">
        <h4 className="text-xs font-medium text-muted">2. Process</h4>
        <ToolSteps steps={steps} />
      </section>
      <section aria-label="Output" className="min-w-0 space-y-1">
        <h4 className="text-xs font-medium text-muted">3. Output</h4>
        {message && <p className={`text-xs ${ok === false ? 'text-danger' : ''}`}>{message}</p>}
        {error && error !== message && <p className="text-xs text-danger break-words">Error: {error}</p>}
        {needsPosAccount(data) && (
          <p className="text-xs">
            <Link href="/models?tab=server" className="text-brand-300 underline">Connect this store to the POS</Link> to fix it.
          </p>
        )}
        <Json value={data} label="Tool output data" />
      </section>
    </div>
  );
}
