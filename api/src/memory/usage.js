// src/memory/usage.js
// How often each memory record shaped a reply, and how those replies were rated.
//
// Every outbound message keeps the ids of the memory that shaped it in
// meta.loop.memory (memory/prompt.js memoryUsed). Feedback on those messages is
// the learning signal: the retrieval weight of each example, phrasing and fact moves with
// it (langchain/retrieve.js memoryFeedbackWeights), and the Studio shows the counts
// on each memory row and, after a rating, "what the agent learned".

import { q, one } from '../db.js';

export const USAGE_WINDOW_MS = 90 * 86_400_000;

/** Retrieval weight from feedback counts: 1 with no signal, between 0.8 and 1.2 at the extremes. */
export const feedbackWeight = (good, bad) => 1 + 0.2 * (good - bad) / (good + bad + 3);

const round3 = (n) => Math.round(n * 1000) / 1000;

/**
 * Usage for memory ids within the window: { [id]: { used, good, bad, weight, last_used_at } }.
 * `used` counts replies whose meta.loop.memory names the id (facts, examples, phrasings or
 * the procedure). `weight` is the retrieval weight (procedures are not reweighted).
 */
export async function memoryUsage(ids, { since = Date.now() - USAGE_WINDOW_MS } = {}) {
  const list = [...new Set((ids || []).filter((x) => typeof x === 'string' && x))].slice(0, 500);
  if (!list.length) return {};
  const rows = await q(
    `SELECT c.id,
            count(DISTINCT m.id)::int AS used,
            count(DISTINCT m.id) FILTER (WHERE f.feedback = 'up')::int AS good,
            count(DISTINCT m.id) FILTER (WHERE f.feedback IN ('down', 'correction'))::int AS bad,
            max(m.created_at) AS last_used_at
       FROM unnest($1::text[]) c(id)
       JOIN ai_messages m
         ON m.direction = 'out' AND m.deleted_at IS NULL AND m.created_at >= $2
        AND ((m.meta #> '{loop,memory,examples}') ? c.id
          OR (m.meta #> '{loop,memory,facts}') ? c.id
          OR (m.meta #> '{loop,memory,phrasings}') ? c.id
          OR m.meta #>> '{loop,memory,procedure,id}' = c.id)
       LEFT JOIN ai_message_feedback f ON f.message_id = m.id AND f.tenant_id = m.tenant_id AND f.updated_at >= $2
      GROUP BY c.id`,
    [list, since]);
  const out = {};
  for (const r of rows) {
    out[r.id] = { used: r.used, good: r.good, bad: r.bad, weight: round3(feedbackWeight(r.good, r.bad)), last_used_at: r.last_used_at == null ? null : Number(r.last_used_at) };
  }
  return out;
}

const clip = (s, n = 80) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * The memory a reply used, labelled for people: [{ id, store, label }].
 * store is procedure | knowledge | example | phrasing.
 */
export async function memoryOfMessage(messageId) {
  const msg = await one(`SELECT meta #> '{loop,memory}' AS memory FROM ai_messages WHERE id = $1 AND deleted_at IS NULL`, [messageId]);
  const mem = msg?.memory;
  if (!mem) return [];
  const items = [];
  if (mem.procedure?.id) {
    const p = await one(`SELECT id, intent, version, goal FROM ai_procedures WHERE id = $1`, [mem.procedure.id]);
    items.push({ id: mem.procedure.id, store: 'procedure', label: clip(p ? `${p.intent} v${p.version}${p.goal ? `: ${p.goal}` : ''}` : mem.procedure.intent) });
  }
  const ids = [...(mem.facts || []), ...(mem.examples || []), ...(mem.phrasings || [])];
  if (ids.length) {
    const rows = await q(
      `SELECT id, memory_type, intent, user_text, response_text, content FROM ai_training WHERE id = ANY($1::text[])`, [ids]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const add = (list, store) => {
      for (const id of list || []) {
        const r = byId.get(id);
        if (!r) continue;
        const c = r.content || {};
        const label = store === 'knowledge' ? `${c.subject ? `${c.subject}: ` : ''}${c.fact || r.response_text || r.user_text}`
          : store === 'example' ? `“${c.customer || r.user_text}” → ${c.reply || r.response_text || ''}`
            : `“${c.text || r.user_text}” → ${c.intent || r.intent || ''}`;
        items.push({ id, store, label: clip(label) });
      }
    };
    add(mem.facts, 'knowledge');
    add(mem.examples, 'example');
    add(mem.phrasings, 'phrasing');
  }
  return items;
}

/**
 * What a rating changed: each memory item the reply used, with its counts and weight
 * before and after. Call `before` ahead of saving the feedback and `after` once it is saved.
 */
export async function learnedSnapshot(messageId) {
  const items = await memoryOfMessage(messageId);
  const usage = await memoryUsage(items.map((i) => i.id));
  return { items, usage };
}

export function learnedDiff(before, after) {
  return after.items.map((i) => {
    const b = before.usage[i.id] || { good: 0, bad: 0, weight: 1 };
    const a = after.usage[i.id] || { good: 0, bad: 0, weight: 1, used: 0 };
    return {
      ...i, used: a.used ?? 0, good: a.good, bad: a.bad,
      weight_before: i.store === 'procedure' ? null : b.weight,
      weight_after: i.store === 'procedure' ? null : a.weight,
      changed: a.good !== b.good || a.bad !== b.bad,
    };
  });
}
