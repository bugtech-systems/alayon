'use client';
// An on/off setting: a label and a short explanation, with the switch on the right.
export function Switch({ label, help, checked, disabled, onChange }: {
  label: string; help?: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex items-start justify-between gap-4 py-3">
      <span>
        <span className="block text-sm font-medium">{label}</span>
        {help && <span className="block text-xs text-muted">{help}</span>}
      </span>
      <input type="checkbox" role="switch" className="mt-1 h-4 w-4 accent-brand-500" checked={checked} disabled={disabled}
        onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}
