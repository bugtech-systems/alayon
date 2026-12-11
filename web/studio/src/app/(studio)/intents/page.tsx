'use client';
// Intents: the catalog the agent routes between. A list (or the flow map) on the
// left, the full editor on the right: slots, tools, replies, flow, examples, versions.
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GitBranch, List, Plus, Search } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { intentsApi, slotsOf, type IntentRow } from '@/lib/api/studio';
import { playground } from '@/lib/api/turns';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Input } from '@/components/ui/Input';
import { IntentForm } from '@/components/intents/IntentForm';
import { IntentBundleActions } from '@/components/intents/IntentBundleActions';
import { FlowMap, type FlowNode } from '@/components/intents/FlowMap';
import { cn } from '@/lib/cn';
import { LoadError } from '@/components/ui/State';

type View = 'list' | 'flow';

export default function IntentsPage() {
  const { session } = useAuth();
  const role = session?.user.role;
  const canEdit = can(role, 'intents.edit');
  const canRestore = can(role, 'review.approve');
  const [view, setView] = useState<View>('list');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const catalog = useQuery({ queryKey: ['intent-catalog'], queryFn: ({ signal }) => intentsApi.list(signal) });
  const tools = useQuery({ queryKey: ['tool-specs'], queryFn: () => intentsApi.tools(), staleTime: 5 * 60_000 });
  const models = useQuery({ queryKey: ['pg-models'], queryFn: () => playground.models(), staleTime: 5 * 60_000 });

  const rows = useMemo(() => catalog.data?.data ?? [], [catalog.data]);
  const toolList = useMemo(() => tools.data?.tools ?? [], [tools.data]);
  const writeTools = useMemo(() => new Set(toolList.filter((t) => t.mutating).map((t) => t.name)), [toolList]);
  const term = search.trim().toLowerCase();
  const visible = rows.filter((r) => !term || [r.name, r.description, r.scope, r.tool_name].some((v) => v?.toLowerCase().includes(term)));
  const byScope = useMemo(() => {
    const m = new Map<string, IntentRow[]>();
    for (const r of visible) m.set(r.scope || 'general', [...(m.get(r.scope || 'general') ?? []), r]);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [visible]);
  const current = creating ? null : rows.find((r) => r.name === selected) ?? null;
  const names = rows.map((r) => r.name).sort();
  const scopes = [...new Set(rows.map((r) => r.scope).filter((s): s is string => Boolean(s)))].sort();
  const modelNames = (models.data?.models ?? []).map((m) => m.name);

  const nodes: FlowNode[] = useMemo(() => rows.map((r) => ({
    name: r.name, scope: r.scope, active: r.is_active, terminal: r.is_terminal, tool: r.tool_name, writes: Boolean(r.tool_name && writeTools.has(r.tool_name)),
  })), [rows, writeTools]);
  const edges = useMemo(() => rows.flatMap((r) => (r.next_intents ?? []).map((n) => [r.name, n] as [string, string])), [rows]);

  const open = (name: string) => { setCreating(false); setSelected(name); };

  return (
    <div className="h-full grid grid-cols-1 lg:grid-cols-[minmax(320px,420px)_1fr] xl:grid-cols-[minmax(360px,1fr)_minmax(520px,1.2fr)]">
      <section className="flex flex-col min-h-0 border-r border-border/80" aria-label="Intent catalog">
        <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border/80">
          <div className="relative flex-1">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-2" aria-hidden />
            <Input aria-label="Search intents" className="h-8 pl-8 text-xs" placeholder="Search name, scope, tool" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div role="radiogroup" aria-label="View" className="flex rounded-lg border border-border p-0.5">
            {([['list', List, 'List'], ['flow', GitBranch, 'Flow map']] as const).map(([k, Icon, label]) => (
              <button key={k} type="button" role="radio" aria-checked={view === k} title={label} onClick={() => setView(k)}
                className={cn('h-7 px-2 rounded-md text-xs inline-flex items-center gap-1', view === k ? 'bg-surface-3 text-foreground' : 'text-muted hover:text-foreground')}>
                <Icon size={13} /><span className="hidden sm:inline">{label}</span>
              </button>
            ))}
          </div>
          <IntentBundleActions canImport={canEdit} />
          {canEdit && <Button size="sm" onClick={() => { setCreating(true); setSelected(null); }}><Plus size={13} /> New</Button>}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto scroll-region">
          {catalog.isLoading && <div className="p-3 space-y-2">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-12" />)}</div>}
          {catalog.error && (
            <LoadError what="intents" error={catalog.error} onRetry={() => catalog.refetch()} />
          )}
          {catalog.isSuccess && rows.length === 0 && <Empty title="No intents yet" description="Create the first intent, or copy a store's intents from the Stores screen." />}
          {catalog.isSuccess && view === 'list' && byScope.map(([scope, list]) => (
            <div key={scope}>
              <div className="sticky top-0 z-10 bg-surface/95 backdrop-blur px-3 py-1.5 micro border-b border-border/60">{scope} · {list.length}</div>
              <ul>
                {list.map((r) => {
                  const slots = slotsOf(r.slot_schema);
                  const sel = r.name === selected && !creating;
                  return (
                    <li key={r.id}>
                      <button type="button" aria-current={sel ? 'true' : undefined} onClick={() => open(r.name)}
                        className={cn('w-full text-left px-3 py-2.5 border-b border-border/40 hover:bg-surface-2', sel && 'bg-brand-500/10')}>
                        <div className="flex items-center gap-2">
                          <span className={cn('font-mono text-xs truncate', !r.is_active && 'text-muted line-through')}>{r.name}</span>
                          {r.status === 'draft' && <Badge tone="purple" title="Only the Playground and Simulate may use a draft">draft</Badge>}
                          {r.tool_name && <Badge tone={writeTools.has(r.tool_name) ? 'yellow' : 'blue'} className="font-mono">{r.tool_name}</Badge>}
                          {slots.length > 0 && <Badge>{slots.length} slot{slots.length === 1 ? '' : 's'}</Badge>}
                          <span className="ml-auto text-[10px] text-muted-2 tnum">v{r.version ?? 1}</span>
                        </div>
                        {r.description && <p className="text-[11px] text-muted mt-0.5 line-clamp-1">{r.description}</p>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {catalog.isSuccess && view === 'flow' && (
            <div className="p-3 space-y-2">
              <p className="text-[11px] text-muted">Arrows are &ldquo;next intent&rdquo; links. A yellow edge marks intents that write to the POS; dashed boxes are switched off; dashed arrows loop back.</p>
              <FlowMap nodes={nodes} edges={edges} selected={selected} onSelect={open} />
            </div>
          )}
          {catalog.isSuccess && view === 'list' && visible.length === 0 && rows.length > 0 && <p className="p-4 text-xs text-muted">No intent matches “{search}”.</p>}
        </div>
      </section>

      <section className="flex flex-col min-h-0" aria-label="Intent editor">
        {!current && !creating ? (
          <Empty icon={<GitBranch size={18} />} title="Pick an intent" description="Choose one from the list or the flow map to edit its slots, tools, replies and flow." className="h-full" />
        ) : (
          <IntentForm
            key={creating ? 'new' : `${current?.id}:${current?.version}`}
            row={current}
            tools={toolList}
            intentNames={names}
            scopes={scopes}
            models={modelNames}
            canEdit={canEdit}
            canRestore={canRestore}
            onSaved={(name) => { setCreating(false); setSelected(name); }}
            onDeleted={() => { setSelected(null); }}
          />
        )}
      </section>
    </div>
  );
}
