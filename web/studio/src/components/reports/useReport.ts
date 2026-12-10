'use client';
// Reports never show an error: each section loads with a skeleton, then shows its data, or
// the section's empty defaults (zeros, empty charts) when the request fails. Failed requests
// retry quietly every 20 s; changing a filter keeps the previous numbers until the new ones land.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export function useReport<T extends object>(key: readonly unknown[], url: string, empty: T, enabled = true) {
  const r = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api<T>(url, { signal }),
    enabled,
    placeholderData: keepPreviousData,
    retry: 2,
    refetchInterval: (q) => (q.state.status === 'error' ? 20_000 : false),
  });
  // Fill fields an older API leaves out, so a chart never reads undefined.
  const data = r.data ? { ...empty, ...r.data } as T : empty;
  return { data, loading: enabled && r.isPending, updating: r.isFetching && !r.isPending };
}

/** "days=7&mode=open" → 7 (the range the defaults cover). */
export function daysOf(query: string) {
  const d = Number(new URLSearchParams(query).get('days'));
  return Number.isFinite(d) && d > 0 ? d : 7;
}

/** An empty range with day buckets (hours for one day), so empty charts still show their axis. */
export function emptyRange(days: number) {
  const bucket = days <= 1 ? 3_600_000 : 86_400_000;
  const to = Math.ceil(Date.now() / bucket) * bucket;
  return { from: to - days * 86_400_000, to, bucket_ms: bucket };
}
