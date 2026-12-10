// One customer message, several requests ("Check kung subscribed ako and kung may utang pa
// ako"): the sandbox engine's clause queue. Each request runs as its own turn, in order; a turn
// that waits for the customer (details, a yes) keeps the rest queued on the session, and they
// run once nothing is pending. A part that is only a detail of the one before ("tapos deliver
// bukas") is not a request of its own, so it stays with that request.
import { q, one } from '../db.js';
import { detectInjection } from '../ai/guards/guardrails.js';

// Where the sandbox splits (text.js segment), plus "and/at + kung/if" joins of two questions.
const SEPARATORS = /\s*(?:;|\?\s+|\.\s+(?=[A-Z])|\band then\b|\bthen\b|\btapos\b|\bat saka\b|\bpati na\b|\band also\b|\balso\b|\b(?:and|at|tsaka) (?=kung\b|if\b|ano\b|magkano\b|ilan\b|may\b|pwede\b|can\b|do\b|is\b|how\b|what\b))\s*/i;

// A request of its own: a question, or a verb or topic a customer asks about.
const REQUEST = /\?|\b(magkano|ilan|ilang|saan|kailan|ano|anong|paano|pwede|puwede|may|meron|check|i-check|tingnan|order|mag-?order|cancel|i-cancel|status|balance|balanse|utang|bayad|subscribe|subscribed|subscription|refill|presyo|price|how|what|when|where|which|do i|can i|is my|pila|asa|kanus-a|unsa)\b/i;

/** The separate requests in a message; one item when it is a single request. */
export function splitRequests(text) {
  const raw = String(text || '').trim();
  // An instruction-override attempt is refused as one message, never answered in parts.
  if (detectInjection(raw)) return [raw];
  const parts = raw.split(SEPARATORS).map((s) => s.trim().replace(/^(and|at|tsaka|kung)\s+(?=kung\b)/i, '')).filter((s) => s.length > 2);
  if (parts.length < 2) return [raw];
  // Merge a part that is not a request into the one before it.
  const out = [];
  for (const part of parts) {
    if (out.length && (!REQUEST.test(part) || part.split(/\s+/).length < 2)) out[out.length - 1] += ` ${part}`;
    else out.push(part);
  }
  // A lead-in that asks nothing ("Salamat po; magkano refill?") belongs to the request after it.
  while (out.length > 1 && !REQUEST.test(out[0])) out.splice(0, 2, `${out[0]} ${out[1]}`);
  return out.length > 1 ? out.slice(0, 4) : [raw];
}

/** The requests waiting on a session (the rest of a split message), oldest first. */
export async function queuedRequests(sessionId) {
  if (!sessionId) return [];
  const row = await one(`SELECT metadata->'queued_requests' AS queue FROM ai_sessions WHERE id = $1`, [sessionId]).catch(() => null);
  return Array.isArray(row?.queue) ? row.queue.filter((x) => typeof x === 'string') : [];
}

export async function setQueuedRequests(sessionId, list) {
  if (!sessionId) return;
  await q(`UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('queued_requests', $2::jsonb) WHERE id = $1`,
    [sessionId, JSON.stringify(list || [])]).catch(() => {});
}

/**
 * Run `first` (one or more requests) and then whatever is queued, one turn each, stopping at
 * a turn that waits for the customer. `runOne(text, sessionId)` runs a single turn.
 * Returns the last turn's result with every part's reply joined and `parts` listing them.
 */
export async function runRequests(requests, runOne, { sessionId = null } = {}) {
  const parts = [];
  let sid = sessionId;
  let queue = [...requests];
  let fromQueue = false;
  while (queue.length) {
    const text = queue.shift();
    // eslint-disable-next-line no-await-in-loop
    const r = await runOne(text, sid);
    parts.push({ text, queued: fromQueue, result: r });
    sid = r?.session?.id || r?.session_id || sid;
    if (r?.ok === false || r?.awaiting) break;
    if (!queue.length && !fromQueue) {
      // Requests left from an earlier message run once nothing is pending.
      // eslint-disable-next-line no-await-in-loop
      queue = await queuedRequests(sid);
      fromQueue = queue.length > 0;
      // eslint-disable-next-line no-await-in-loop
      if (fromQueue) await setQueuedRequests(sid, []);
    }
  }
  // eslint-disable-next-line no-await-in-loop
  if (queue.length || (parts.length > 1 || requests.length > 1)) await setQueuedRequests(sid, queue);
  const last = parts.at(-1)?.result || {};
  if (parts.length === 1) return queue.length ? { ...last, queued_requests: queue } : last;
  const replies = parts.map((p) => p.result?.reply).filter(Boolean);
  return {
    ...last,
    reply: replies.join('\n\n'),
    parts: parts.map((p) => ({
      text: p.text, queued: p.queued, intent: p.result?.intent || null, reply: p.result?.reply || null,
      message_id: p.result?.message_id || p.result?.assistant_message_id || null, awaiting: p.result?.awaiting || null,
    })),
    queued_requests: queue,
  };
}
