'use client';
// Turn a memory record on or off, or delete it (soft delete, after a confirm).
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Power, Trash2 } from 'lucide-react';
import { memory, type MemoryType } from '@/lib/api/memory';
import { ApiError } from '@/lib/api/client';
import { Button } from '@/components/ui/Button';

export function RowActions({ type, id, active, canEdit }: {
  type: Exclude<MemoryType, 'procedures'>; id: string; active: boolean; canEdit: boolean;
}) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const done = () => qc.invalidateQueries({ queryKey: ['memory'] });
  const toggle = useMutation({ mutationFn: () => memory.setActive(type, id, !active), onSuccess: done });
  const remove = useMutation({ mutationFn: () => memory.remove(type, id), onSuccess: done });
  if (!canEdit) return null;
  const err = toggle.error ?? remove.error;
  return (
    <div className="flex items-center gap-1 shrink-0">
      {err && <span role="alert" className="text-[11px] text-danger">{err instanceof ApiError ? err.message : 'Failed'}</span>}
      <Button size="sm" variant="ghost" onClick={() => toggle.mutate()} disabled={toggle.isPending}
        aria-label={active ? 'Turn off' : 'Turn on'} title={active ? 'Turn off: the agent stops using it' : 'Turn on'}>
        <Power size={14} className={active ? 'text-success' : 'text-muted-2'} />
      </Button>
      {confirm ? (
        <>
          <Button size="sm" variant="danger" onClick={() => remove.mutate()} disabled={remove.isPending}>Delete</Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>Keep</Button>
        </>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} aria-label="Delete"><Trash2 size={14} /></Button>
      )}
    </div>
  );
}
