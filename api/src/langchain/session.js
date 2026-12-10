// src/workflow/session.js
'use strict';

import { q, one, nowMs, newId } from '../db.js';

/* ─────────────────────────────────────────────────────────────
 * Column typing — keep in sync with ai_sessions schema.
 *   json  -> JSONB / JSON   (serialize to JSON text)
 *   array -> TEXT[]         (pass a real JS array)
 *   (unlisted) -> plain text (pass through)
 *
 * `pending_action` is jsonb in this schema. If you change the
 * column to text later, remove it from this set.
 * ───────────────────────────────────────────────────────────── */
const JSON_COLUMNS = new Set([
  'slots',
  'flow_state',
  'metadata',
  'pending_action',
]);

const ARRAY_COLUMNS = new Set(['recent_replies']);
const ALLOWED_COLUMNS = new Set([
  'customer_id', 'contact_number', 'conversation_id', 'dialect',
  'current_intent', 'current_scope', 'prev_intent', 'next_intent', 'next_scope', 'slots', 'flow_state',
  'awaiting', 'pending_action', 'recent_replies', 'last_stage',
  'turn_count', 'last_confidence', 'last_active_at', 'tags', 'metadata',
]);

/* ─────────────────────────────────────────────────────────────
 * JSON serializer
 * ───────────────────────────────────────────────────────────── */
function toJsonParam(value) {
  if (value == null) return null;

  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    const first = s[0];
    // Already-serialized JSON text: pass through unchanged
    if (first === '{' || first === '[' || first === '"') {
      try {
        JSON.parse(s);
        return s;
      } catch {
        /* fall through */
      }
    }
    // Bare string -> wrap as JSON string literal: "subscription.status"
    return JSON.stringify(value);
  }

  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/* ─────────────────────────────────────────────────────────────
 * Postgres array normalizer (for TEXT[])
 * ───────────────────────────────────────────────────────────── */
function toArrayParam(value) {
  if (value == null) return [];

  if (Array.isArray(value)) {
    return value
      .filter((v) => v != null)
      .map((v) => (typeof v === 'string' ? v : String(v)));
  }

  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return [];
    if (s[0] === '[') {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((v) => v != null)
            .map((v) => (typeof v === 'string' ? v : String(v)));
        }
      } catch {
        /* fall through */
      }
    }
    return [value];
  }

  return [];
}

/* ─────────────────────────────────────────────────────────────
 * getOrCreateSession
 * ───────────────────────────────────────────────────────────── */
export async function getOrCreateSession({
  sessionId,
  contactNumber,
  conversationId,
  customerId,
  fresh = false,
}) {
  if (sessionId) {
    const existing = await one(
      `SELECT * FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL`,
      [sessionId],
    );
    if (existing) {
      const patch = {
        ...(customerId && !existing.customer_id ? { customer_id: customerId } : {}),
        ...(conversationId && !existing.conversation_id ? { conversation_id: conversationId } : {}),
        last_active_at: nowMs(),
      };
      return (await updateSession(existing.id, patch)) || existing;
    }
  }

  // fresh: a new conversation was asked for (the Playground's New session), so a recent
  // session for the same number is not continued as an SMS thread would be.
  if (contactNumber && !fresh) {
    const active = await one(
      `SELECT * FROM ai_sessions
        WHERE contact_number = $1 AND deleted_at IS NULL
        ORDER BY last_active_at DESC NULLS LAST LIMIT 1`,
      [contactNumber],
    );
    if (active && Date.now() - (active.last_active_at || 0) < 30 * 60 * 1000) {
      // Keep identity and channel context current on every turn. This is
      // deliberately small and does not overwrite a known customer with null.
      const patch = {};
      if (customerId && !active.customer_id) patch.customer_id = customerId;
      if (conversationId && !active.conversation_id) patch.conversation_id = conversationId;
      if (Object.keys(patch).length) {
        return (await updateSession(active.id, {
          ...patch,
          last_active_at: nowMs(),
        })) || active;
      }
      return active;
    }
  }

  const id = sessionId || newId('sess');
  const now = nowMs();
  const inserted = await one(
    `INSERT INTO ai_sessions
       (id, customer_id, contact_number, conversation_id, dialect, slots, flow_state,
        recent_replies, turn_count, last_active_at, metadata, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'english','{}'::jsonb,'{}'::jsonb,'{}'::text[],0,$5,'{}'::jsonb,$5,$5)
     RETURNING *`,
    [id, customerId || null, contactNumber || null, conversationId || null, now],
  );
  return inserted;
}

/* ─────────────────────────────────────────────────────────────
 * updateSession — typed serialization per column
 * ───────────────────────────────────────────────────────────── */
export async function updateSession(id, patch = {}) {
  const fields = [];
  const values = [];
  let i = 1;

  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || !ALLOWED_COLUMNS.has(k)) continue;

    let param = v;
    if (JSON_COLUMNS.has(k)) param = toJsonParam(v);
    else if (ARRAY_COLUMNS.has(k)) param = toArrayParam(v);

    fields.push(`${k} = $${i++}`);
    values.push(param);
  }

  if (!fields.length) return null;

  values.push(id);
  const rows = await q(
    `UPDATE ai_sessions
        SET ${fields.join(', ')}
      WHERE id = $${i}
      RETURNING *`,
    values,
  );

  const list = Array.isArray(rows) ? rows : rows?.rows || [];
  return list[0] || null;
}

/* ─────────────────────────────────────────────────────────────
 * pushReply — always returns a real JS array
 * ───────────────────────────────────────────────────────────── */
export function pushReply(existing, reply, max = 6) {
  let arr;

  if (Array.isArray(existing)) {
    arr = existing.slice();
  } else if (typeof existing === 'string') {
    const s = existing.trim();
    if (!s) {
      arr = [];
    } else if (s[0] === '[') {
      try {
        const parsed = JSON.parse(s);
        arr = Array.isArray(parsed) ? parsed : [];
      } catch {
        arr = [];
      }
    } else if (s[0] === '{') {
      // Postgres array literal: {"a","b"} -> parse loosely
      arr = s
        .replace(/^\{|\}$/g, '')
        .split(/","/)
        .map((x) => x.replace(/^"|"$/g, '').trim())
        .filter(Boolean);
    } else {
      arr = [s];
    }
  } else {
    arr = [];
  }

  if (!reply) return arr.slice(-max);
  if (arr[arr.length - 1] !== reply) arr.push(reply);
  return arr.slice(-max);
}
