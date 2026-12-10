'use client';
// Models by pipeline role (docs/studio-v2-design.md §8): one picker per role with a Test
// button and the role's median time over the store's last 100 turns. Picking a model
// installed on the AI server registers it by its tag (api/src/routes/modelRoles.js).
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, FlaskConical } from 'lucide-react';
import { modelRolesApi, type ModelOption, type ModelRole, type RoleTest } from '@/lib/api/studio';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Select } from '@/components/ui/Select';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { duration } from '@/lib/format';

const gb = (n?: number | null) => (n ? `${(n / 1e9).toFixed(1)} GB` : null);
/** Ollama treats "name" and "name:latest" as the same model. */
const sameTag = (a: string, b: string) => a === b || a === `${b}:latest` || b === `${a}:latest`;

function optionLabel(o: ModelOption, needsTools: boolean) {
  const parts = [o.name];
  if (o.registered && o.model_name !== o.name) parts.push(`(${o.model_name})`);
  if (!o.installed) parts.push('· not installed');
  else if (gb(o.size)) parts.push(`· ${gb(o.size)}`);
  if (needsTools && o.tool_calling === false) parts.push('· no tool calling');
  return parts.join(' ');
}

function RoleRow({ role, options, canEdit, isOwner }: { role: ModelRole; options: ModelOption[]; canEdit: boolean; isOwner: boolean }) {
  const qc = useQueryClient();
  const [result, setResult] = useState<RoleTest | null>(null);
  const set = useMutation({
    mutationFn: (model: string | null) => modelRolesApi.set(role.key, model),
    onSuccess: () => {
      setResult(null);
      return Promise.all([
        qc.invalidateQueries({ queryKey: ['model-roles'] }),
        qc.invalidateQueries({ queryKey: ['agent-settings'] }),
      ]);
    },
  });
  const test = useMutation({ mutationFn: () => modelRolesApi.test(role.key), onSuccess: setResult });
  const editable = canEdit && (!role.owner_only || isOwner);
  const picked = role.value ? options.find((o) => sameTag(o.name, role.value as string)) : undefined;
  const noTools = role.needs_tools && picked?.tool_calling === false;
  // A value no longer offered (removed from the server) still shows as the current one.
  const list = role.value && !picked
    ? [{ name: role.value, model_name: role.value, registered: true, installed: false, tool_calling: null, size: null }, ...options]
    : options;

  return (
    <li className="grid gap-2 py-3 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] sm:items-start">
      <div>
        <p className="text-sm font-medium">{role.label}</p>
        <p className="text-[11px] text-muted">{role.stage}</p>
      </div>
      <div className="space-y-1 min-w-0">
        <Select aria-label={`${role.label} model`} value={picked?.name ?? role.value ?? ''} disabled={!editable || set.isPending}
          onChange={(e) => set.mutate(e.target.value || null)}>
          {role.key !== 'embed' && <option value="">{role.empty_label}{!role.value && role.effective ? ` (${role.effective})` : ''}</option>}
          {list.map((o) => <option key={o.name} value={o.name}>{optionLabel(o, role.needs_tools)}</option>)}
        </Select>
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
          {role.median_ms != null
            ? <span className="tnum">median {duration(role.median_ms)} over {role.samples} turn{role.samples === 1 ? '' : 's'}</span>
            : <span>no timed turns yet</span>}
          {noTools && <Badge tone="yellow"><AlertTriangle size={11} /> this model cannot call tools</Badge>}
          {role.owner_only && !isOwner && <span>owners only</span>}
        </div>
        <FormStatus error={set.error} fallback="Could not change the model" />
        {result && (
          <p className={result.ok ? 'text-xs' : 'text-xs text-danger'} role="status">
            <span className="font-mono text-muted">{result.model}</span>{' '}
            <span className="tnum text-muted">{duration(result.ms)}</span>{' '}
            {result.ok ? result.reply : result.error}
          </p>
        )}
        <FormStatus error={test.error} fallback="Could not reach the model" />
      </div>
      <Button type="button" variant="secondary" size="sm" disabled={test.isPending} onClick={() => test.mutate()}>
        <FlaskConical size={13} /> {test.isPending ? 'Testing…' : 'Test'}
      </Button>
    </li>
  );
}

export function RolePickers({ canEdit, isOwner }: { canEdit: boolean; isOwner: boolean }) {
  const q = useQuery({ queryKey: ['model-roles'], queryFn: ({ signal }) => modelRolesApi.list(signal) });
  return (
    <Card>
      <CardTitle title="Models by role" sub="Which model runs each step of the agent. Empty roles use the model named in grey." />
      <CardBody>
        {q.isLoading ? <Loading rows={5} /> : q.isError || !q.data ? <LoadError what="the models" error={q.error} onRetry={() => q.refetch()} className="p-0" /> : (
          <>
            {q.data.ollama_error && <p className="text-xs text-warning mb-2">The AI server did not answer ({q.data.ollama_error}); only registered models are listed.</p>}
            <ul className="divide-y divide-border">
              {q.data.roles.map((r) => (
                <RoleRow key={r.key} role={r} canEdit={canEdit} isOwner={isOwner}
                  options={r.key === 'embed' ? q.data.options.embed : q.data.options.chat} />
              ))}
            </ul>
            <p className="pt-3 text-[11px] text-muted-2">Tone and creativity are part of the agent profile (Playground › agent button). Install more models under Server and stores.</p>
          </>
        )}
      </CardBody>
    </Card>
  );
}
