import { query } from '../db.js';
import { normalizeSlotSchema } from '../langchain/slotTools.js';

/* ── settings ───────────────────────────────────────────── */
export async function getSettings() {
  const { rows } = await query(
    `SELECT * FROM ai_settings WHERE tenant_id = app_tenant() AND deleted_at IS NULL`
  );
  return rows[0] ?? null;
}

export async function getSmsSettings() {
  const { rows } = await query(
    `SELECT * FROM sms_settings WHERE deleted_at IS NULL`
  );
  return rows[0] ?? null;
}

/* ── intents ────────────────────────────────────────────── */
export async function listActiveIntents(scope = null) {
  const { rows } = await query(
    `SELECT * FROM ai_intents
      WHERE is_active AND deleted_at IS NULL
        ${scope ? 'AND (scope = $1 OR scope = \'general\')' : ''}
      ORDER BY priority DESC, name ASC`,
    scope ? [scope] : []
  );
  // PostgreSQL JSON columns are usually decoded, but older/manual intent rows
  // may contain JSON text or an object keyed by slot name. Keep the pipeline's
  // intent contract canonical at the database boundary.
  return rows.map((row) => ({ ...row, slot_schema: normalizeSlotSchema(row.slot_schema) }));
}

/* ── training retrieval ─────────────────────────────────── */
export async function retrieveNeighbors(vec, { k = 30, minScore = 0.3, scope = null } = {}) {
  const vector = Array.isArray(vec) ? vec.map(Number) : [];
  if (!vector.length || vector.some((value) => !Number.isFinite(value))) return [];
  const { rows } = await query(
    `SELECT id, intent, scope, kind, dialect,
            user_text, response_text, context_text, prev_intent, current_intent, next_intent,
            rag_prefix, embed_text, quality, source, metadata,
            1 - (embedding <=> $1::vector) AS score
       FROM ai_training
      WHERE is_active AND deleted_at IS NULL AND embedding IS NOT NULL
        ${scope ? 'AND (scope = $3 OR scope = \'general\')' : ''}
      ORDER BY embedding <=> $1::vector ASC
      LIMIT $2`,
    scope
      ? [`[${vector.join(',')}]`, k, scope]
      : [`[${vector.join(',')}]`, k]
  );
  return rows.filter((r) => r.score >= minScore);
}

export async function insertTraining(row, embedFn) {
  const prefix = row.rag_prefix ?? '';
  const embedText = prefix + (row.embed_text ?? row.user_text ?? '');
  const vec = await embedFn(embedText);

  await query(
    `INSERT INTO ai_training
       (id, intent, scope, kind, dialect, user_text, response_text, context_text,
        prev_intent, current_intent, next_intent, rag_prefix, embed_text, embedding,
        source, source_message_id, quality, is_active, metadata, created_at, updated_at)
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::vector,
             $14,$15,$16,TRUE,$17,
             (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT,
             (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT)`,
    [
      row.intent ?? null, row.scope ?? 'general', row.kind ?? 'example',
      row.dialect ?? 'any', row.user_text, row.response_text ?? null,
      row.context_text ?? null, row.prev_intent ?? null,
      row.current_intent ?? row.intent ?? null, row.next_intent ?? null,
      prefix, embedText, JSON.stringify(vec),
      row.source ?? 'manual', row.source_message_id ?? null,
      row.quality ?? 1.0, JSON.stringify(row.metadata ?? {}),
    ]
  );
}




/* ── messages ───────────────────────────────────────────── */
export async function logMessage(msg) {
  const { rows } = await query(
    `INSERT INTO ai_messages
       (id, conversation_id, session_id, customer_id, contact_number,
        direction, message, intent, model_name, meta, stage, pass_no,
        created_at, updated_at)
     VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,
             (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT,
             (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT)
     RETURNING *`,
    [
      msg.conversation_id ?? null, msg.session_id, msg.customer_id ?? null,
      msg.contact_number ?? null, msg.direction, msg.message ?? null,
      msg.intent ?? null, msg.model_name ?? null,
      JSON.stringify(msg.meta ?? {}), msg.stage ?? null, msg.pass_no ?? 1,
    ]
  );
  return rows[0];
}

export async function updateMessageMeta(messageId, meta) {
  const { rows } = await query(
    `UPDATE ai_messages
        SET meta = $2::jsonb,
            updated_at = (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT
      WHERE id = $1
      RETURNING *`,
    [messageId, JSON.stringify(meta ?? {})],
  );
  return rows[0] ?? null;
}


export async function findSession({ sessionId, contactNumber }) {
  if (sessionId) {
    const { rows } = await query(
      `SELECT * FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [sessionId]
    );
    if (rows[0]) return rows[0];
  }
  if (contactNumber) {
    const { rows } = await query(
      `SELECT * FROM ai_sessions
        WHERE contact_number = $1 AND deleted_at IS NULL
        ORDER BY last_active_at DESC NULLS LAST LIMIT 1`,
      [contactNumber]
    );
    if (rows[0]) return rows[0];
  }
  return null;
}

/** Create a new session. Either sessionId or contactNumber can be null. */
export async function createSession({
  sessionId, contactNumber, conversationId, customerId, dialect, scope,
}) {
  const { rows } = await query(
    `INSERT INTO ai_sessions
       (id, customer_id, contact_number, conversation_id, dialect,
        current_scope, slots, flow_state, recent_replies, tags, metadata,
        turn_count, last_active_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,
             '{}'::jsonb,'{}'::jsonb,'{}'::text[],'{}'::text[],'{}'::jsonb,
             0, (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT,
             (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT,
             (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT)
     RETURNING *`,
    [
      sessionId ?? null,
      customerId ?? null,
      contactNumber ?? null,
      conversationId ?? null,
      dialect ?? 'english',
      scope ?? null,
    ]
  );
  return rows[0];
}

/**
 * Find by id/contact, else create. Generates a session id when none supplied.
 * Returns { session, created }.
 */
export async function findOrCreateSession({
  sessionId, contactNumber, conversationId, customerId, dialect, scope,
}) {
  const existing = await findSession({ sessionId, contactNumber });
  if (existing) {
    // Opportunistically backfill session_id / contact_number if we now know them.
    const patch = {};
    if (sessionId && existing.id !== sessionId) {
      // Caller supplied a different session_id than the row's id — treat it
      // as an alias and keep the row's canonical id.
    }
    if (contactNumber && !existing.contact_number) patch.contact_number = contactNumber;
    if (customerId && !existing.customer_id)   patch.customer_id = customerId;
    if (conversationId && !existing.conversation_id) patch.conversation_id = conversationId;
    if (scope && !existing.current_scope) patch.current_scope = scope;

    if (Object.keys(patch).length) {
      const updated = await updateSession(existing.id, patch);
      return { session: updated ?? existing, created: false };
    }
    return { session: existing, created: false };
  }

  const generated = sessionId ?? `sess_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
  const created = await createSession({
    sessionId: generated, contactNumber, conversationId, customerId, dialect, scope,
  });
  return { session: created, created: true };
}

export async function updateSession(id, patch) {
  // `updated_at` is owned by this function — never let a caller overwrite it.
  const { updated_at: _ignored, ...rest } = patch ?? {};
  const fields = Object.keys(rest);

  if (!fields.length) {
    // Nothing to update besides the timestamp — still refresh it.
    const { rows } = await query(
      `UPDATE ai_sessions
          SET updated_at = (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT
        WHERE id = $1
        RETURNING *`,
      [id]
    );
    return rows[0] ?? null;
  }

  const set = [
    ...fields.map((f, i) => `${f} = $${i + 2}`),
    `updated_at = (EXTRACT(EPOCH FROM NOW())*1000)::BIGINT`,
  ].join(', ');

  const { rows } = await query(
    `UPDATE ai_sessions SET ${set} WHERE id = $1 RETURNING *`,
    [id, ...fields.map((f) => rest[f])]
  );
  return rows[0] ?? null;
}
