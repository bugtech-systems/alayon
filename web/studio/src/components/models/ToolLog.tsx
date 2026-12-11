'use client';
// The Tool log: every tool call from the agent's turns, Studio tests, REST and MCP, newest first.
// Each row opens to its input, the POS / SQL / HTTP steps it ran, and its output.
import { Fragment, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Empty } from '@/components/ui/Empty';
import { Loading, LoadError } from '@/components/ui/State';
import { modelsApi, type ToolAuditFilter, type ToolAuditRow } from '@/lib/api/studio';
import { dateTime, duration } from '@/lib/format';
import { ToolCallDetail } from './ToolCallDetail';

const CHANNEL_LABEL: Record<string, string> = { agent: 'Agent turn', studio: 'Studio test', rest: 'REST', mcp: 'MCP' };

export function ToolLog() {
  const [filter, setFilter] = useState<ToolAuditFilter>({});
  const [text, setText] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const audit = useQuery({
    queryKey: ['tool-audit', filter],
    queryFn: ({ signal }) => modelsApi.toolAudit(filter, signal),
    refetchInterval: 15_000,
  });
  const rows = audit.data?.rows ?? [];
  const set = (patch: ToolAuditFilter) => { setOpen(null); setFilter({ ...filter, ...patch }); };

  return (
    <div>
      <form className="flex flex-wrap items-end gap-2 p-3 border-b border-border" onSubmit={(e) => { e.preventDefault(); set({ q: text || undefined }); }}>
        <label className="text-xs space-y-1"><span className="block text-muted">Tool</span>
          <Select value={filter.tool ?? ''} onChange={(e) => set({ tool: e.target.value || undefined })}>
            <option value="">All tools</option>
            {(audit.data?.tools ?? []).map((t) => <option key={t} value={t}>{t}</option>)}
          </Select>
        </label>
        <label className="text-xs space-y-1"><span className="block text-muted">Called from</span>
          <Select value={filter.channel ?? ''} onChange={(e) => set({ channel: e.target.value || undefined })}>
            <option value="">Everywhere</option>
            {Object.entries(CHANNEL_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </label>
        <label className="text-xs space-y-1"><span className="block text-muted">Result</span>
          <Select value={filter.ok ?? ''} onChange={(e) => set({ ok: (e.target.value || undefined) as ToolAuditFilter['ok'] })}>
            <option value="">Any</option><option value="true">Worked</option><option value="false">Failed</option>
          </Select>
        </label>
        <label className="text-xs space-y-1 grow min-w-40"><span className="block text-muted">Message or error contains</span>
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. unreachable" />
        </label>
        <Button size="sm" type="submit" variant="secondary">Search</Button>
        {filter.session_id && <Button size="sm" variant="ghost" onClick={() => set({ session_id: undefined })}>Clear session filter</Button>}
      </form>

      {audit.isLoading ? <Loading rows={5} className="p-4" />
        : audit.isError ? <LoadError what="the tool log" error={audit.error} onRetry={() => audit.refetch()} />
        : !rows.length ? <Empty title="No tool calls" description="Every tool call (agent turns, Studio tests, REST and MCP) is logged here with its input, steps and output." />
        : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[720px]">
              <thead><tr className="text-left text-xs text-muted border-b border-border">
                <th scope="col" className="w-6" />
                <th scope="col" className="px-2 py-2">When</th><th scope="col" className="px-2 py-2">Tool</th>
                <th scope="col" className="px-2 py-2">Called from</th><th scope="col" className="px-2 py-2">Result</th>
                <th scope="col" className="px-2 py-2">Steps</th><th scope="col" className="px-2 py-2 text-right">Time</th>
              </tr></thead>
              <tbody>
                {rows.map((r: ToolAuditRow) => {
                  const isOpen = open === r.id;
                  return (
                    <Fragment key={r.id}>
                      <tr className="border-b border-border/60 align-top hover:bg-surface-2/50 cursor-pointer" onClick={() => setOpen(isOpen ? null : r.id)}>
                        <td className="pl-3 py-2">
                          <button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? 'Hide' : 'Show'} details of ${r.tool}`} className="text-muted">
                            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </button>
                        </td>
                        <td className="px-2 py-2 text-xs text-muted whitespace-nowrap">{dateTime(Number(r.created_at))}</td>
                        <td className="px-2 py-2"><span className="font-mono text-xs">{r.tool}</span>
                          {r.phase && r.phase !== 'read' && <Badge className="ml-1">{r.phase}</Badge>}</td>
                        <td className="px-2 py-2 text-xs">{CHANNEL_LABEL[r.channel ?? ''] ?? r.channel ?? '—'}</td>
                        <td className="px-2 py-2 text-xs max-w-md">
                          {r.ok ? <Badge tone="green">ok</Badge> : r.ok === false ? <Badge tone="red">failed</Badge> : <Badge>—</Badge>}
                          {(r.message || r.error) && <p className={`mt-1 truncate ${r.ok === false ? 'text-danger' : 'text-muted'}`} title={r.error || r.message || ''}>{r.ok === false ? (r.error || r.message) : r.message}</p>}
                        </td>
                        <td className="px-2 py-2 text-xs text-muted">{r.steps?.length ?? 0}</td>
                        <td className="px-2 py-2 text-xs text-right">{duration(r.duration_ms ?? undefined) || '—'}</td>
                      </tr>
                      {isOpen && (
                        <tr className="border-b border-border/60 bg-surface-2/30">
                          <td colSpan={7} className="px-4 py-3 space-y-3">
                            <ToolCallDetail args={r.args} steps={r.steps} message={r.message} data={r.result} error={r.error} ok={r.ok} />
                            <p className="text-xs text-muted flex flex-wrap gap-x-4 gap-y-1">
                              {r.source && <span>Kind: {r.source === 'default' ? 'Alayon Studio default tool' : r.source === 'default_edited' ? "this store's copy of a default tool" : r.source}</span>}
                              {r.actor && <span>By: {r.actor}{r.actor_role ? ` (${r.actor_role})` : ''}</span>}
                              {r.idempotency_key && <span>Idempotency key: <span className="font-mono">{r.idempotency_key}</span></span>}
                              {r.session_id && <>
                                <button type="button" className="underline" onClick={() => set({ session_id: r.session_id! })}>Only this session&apos;s calls</button>
                                <Link className="underline" href={`/reports?tab=turns&session=${encodeURIComponent(r.session_id)}`}>Trace the session in Reports</Link>
                              </>}
                            </p>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
    </div>
  );
}
