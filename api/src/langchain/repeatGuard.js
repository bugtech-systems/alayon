export function isDuplicate(recent, reply) {
  if (!reply || !Array.isArray(recent)) return false;
  const norm = (s) => String(s || '').trim().toLowerCase();
  const r = norm(reply);
  return recent.slice(-3).some((prev) => norm(prev) === r);
}