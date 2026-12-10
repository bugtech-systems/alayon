// server/routes/playground.js
import { startStream, withProgress } from '../runtime/progress.js';
import { Router } from 'express';
import { z } from 'zod';
import { q, one, nowMs, newId } from '../db.js';
// import { runAgentChat } from '../langchain/langchainAgent.js';
import { log } from '../logger.js';
import { embed } from '../ollama.js';
import {
  buildRagDocument,
  buildRagPrefix,
  retrieveContext,
  diversifyByIntent,
  searchRag,
  EMBED_SCHEMA_VERSION,
} from '../langchain/retrieve.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { classifyTurn } from '../langchain/classify.js';
import { classifyIntent } from '../ai/classify.js';
import { resolveFlowMode, computeAllowedIntents } from '../langchain/flowRouter.js';
import { resolveModels } from '../langchain/models.js';
import { toolsCatalog, getTool, runTool } from '../tools/index.js';
import { config } from '../config.js';
import { normalizeRuntimeSettings } from '../langchain/runtimeSettings.js';
import {
  mapIntentToolArguments,
  missingToolArguments,
  summarizeToolArguments,
} from '../langchain/slotTools.js';
import { runTurn } from '../langchain/turn.js';
import { rerunnableTurn, rewindTurn } from '../langchain/rewind.js';
import { composeAlternative, REPLY_STYLES } from '../langchain/compose.js';
import { groundCheck } from '../ai/guards/grounding.js';
import { suggest, suggestionsForMessages } from '../learning/suggestions.js';
import { id } from '../utils/ids.js';
import { posEnabled } from '../pos/client.js';
import { listCustomers as listPosCustomers, getCustomer as getPosCustomer, phoneKey } from '../pos/data.js';

export const playgroundRouter = Router();

function normalizeMessageMeta(meta) {
  if (typeof meta === 'string') {
    try { return JSON.parse(meta); } catch { return {}; }
  }
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
}


export const RagBody = z.object({
  intent:         z.string().min(1),
  scope:          z.string().default('general'),
  kind:           z.enum(['example', 'faq', 'rag', 'promoted', 'feedback']).default('example'),
  dialect:        z.string().default('any'),
  user_text:      z.string().min(1),
  response_text:  z.string().optional().nullable(),
  context_text:   z.string().optional().nullable(),
  quality:        z.number().min(0).max(1).default(1),
  // NEW ─ so a training row can be a chain transition
  prev_intent:    z.string().optional().nullable(),
  current_intent: z.string().optional(),
  next_intent:    z.string().optional().nullable(),
  slots:          z.record(z.string(), z.any()).optional(),
});

/* Customers from `customers` table */
playgroundRouter.get('/playground/customers', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const needle = (req.query.q || '').toString().trim();
    // With the POS connected, its customers are the real ones (the agent reads them there);
    // the local customers table is legacy data and would offer people the POS does not know.
    if (posEnabled()) {
      const customers = await posPickerCustomers({ limit, needle });
      return res.json({ ok: true, count: customers.length, source: 'pos', customers });
    }
    const params = [limit];
    let where = `c.deleted_at IS NULL`;
    if (needle) {
      params.push(`%${needle}%`);
      where += ` AND (c.phone ILIKE $2 OR c.first_name ILIKE $2 OR c.last_name ILIKE $2 OR c.email ILIKE $2)`;
    }
    const rowsRaw = await q(
      `SELECT
         c.id, c.first_name, c.last_name, c.phone, c.email, c.status,
         c.is_subscribed, c.note, c.created_at, c.updated_at,
         COALESCE(s.session_count, 0) AS session_count,
         s.last_active_at, s.last_scope, s.last_intent, s.total_turns
       FROM customers c
       LEFT JOIN (
         SELECT COALESCE(customer_id, contact_number) AS key,
                COUNT(*)::int AS session_count,
                MAX(last_active_at) AS last_active_at,
                MAX(current_scope) AS last_scope,
                MAX(current_intent) AS last_intent,
                SUM(turn_count)::int AS total_turns
           FROM ai_sessions
          WHERE deleted_at IS NULL
          GROUP BY COALESCE(customer_id, contact_number)
       ) s ON s.key = c.id OR (s.key = c.phone AND c.id IS NULL)
       WHERE ${where}
       ORDER BY s.last_active_at DESC NULLS LAST, c.updated_at DESC
       LIMIT $1`,
      params,
    );
    const rows = rowsRaw?.rows || rowsRaw || [];
    res.json({
      ok: true, count: rows.length,
      customers: rows.map((r) => ({
        ...r,
        is_subscribed: !!r.is_subscribed,
        created_at: r.created_at != null ? Number(r.created_at) : null,
        updated_at: r.updated_at != null ? Number(r.updated_at) : null,
        last_active_at: r.last_active_at != null ? Number(r.last_active_at) : null,
        session_count: r.session_count ?? 0,
        total_turns: r.total_turns ?? 0,
      })),
    });
  } catch (e) { next(e); }
});

playgroundRouter.get('/playground/customers/:id/sessions', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    let cust = null;
    if (posEnabled() && /^[0-9a-f-]{36}$/i.test(req.params.id)) {
      const pos = await getPosCustomer(req.params.id).catch(() => null);
      if (pos) cust = { id: pos.id, phone: phoneKey(pos.phone) };
    }
    cust ||= await one(
      `SELECT id, phone FROM customers WHERE id = $1 AND deleted_at IS NULL`,
      [req.params.id],
    );
    if (!cust) return res.status(404).json({ error: 'customer not found' });
    const rowsRaw = await q(
      `SELECT id, contact_number, customer_id, current_scope, current_intent,
              turn_count, last_confidence, last_active_at, created_at
         FROM ai_sessions
        WHERE deleted_at IS NULL
          AND (customer_id = $1 OR contact_number = $2)
        ORDER BY last_active_at DESC NULLS LAST
        LIMIT $3`,
      [cust.id, cust.phone || '', limit],
    );
    const rows = rowsRaw?.rows || rowsRaw || [];
    res.json({ ok: true, count: rows.length, sessions: rows });
  } catch (e) { next(e); }
});

/* Dropdown sources */
playgroundRouter.get('/playground/scopes', async (_req, res, next) => {
  try {
    const rowsRaw = await q(
      `SELECT DISTINCT scope FROM ai_intents
        WHERE is_active AND deleted_at IS NULL AND scope IS NOT NULL
        ORDER BY scope ASC`,
    );
    const rows = rowsRaw?.rows || rowsRaw || [];
    const scopes = rows.map((r) => r.scope).filter(Boolean);
    if (!scopes.includes('general')) scopes.unshift('general');
    res.json({ ok: true, scopes });
  } catch (e) { next(e); }
});

playgroundRouter.get('/playground/intents', async (req, res, next) => {
  try {
    const scope = (req.query.scope || '').toString().trim();
    const params = [];
    let where = `is_active AND deleted_at IS NULL`;
    if (scope) { params.push(scope); where += ` AND scope = $1`; }
    const rowsRaw = await q(
      `SELECT id, name, scope, description, tool_name, flow_mode,
              priority, confidence_threshold, next_intents, slot_schema, system_prompt
         FROM ai_intents
        WHERE ${where}
        ORDER BY scope ASC, priority DESC, name ASC`,
      params,
    );
    const rows = rowsRaw?.rows || rowsRaw || [];
    res.json({ ok: true, count: rows.length, intents: rows });
  } catch (e) { next(e); }
});

playgroundRouter.get('/playground/models', async (_req, res, next) => {
  try {
    const rowsRaw = await q(
      `SELECT id, name, scope, model_name, temperature, is_active, metadata
         FROM ai_models WHERE deleted_at IS NULL ORDER BY name ASC`,
    );
    const rows = rowsRaw?.rows || rowsRaw || [];
    res.json({
      ok: true, count: rows.length,
      models: rows.map((m) => ({
        id: m.id, name: m.name, scope: m.scope,
        model_name: m.model_name,
        temperature: Number(m.temperature ?? 0.2),
        is_active: !!m.is_active,
        role: m.metadata?.role || 'chat',
        installed: !!m.metadata?.pushed_tag || !!m.metadata?.push_state,
      })),
    });
  } catch (e) { next(e); }
});

/* Turn — use the same production agent path, with full RAG/tool/composer trace. */
playgroundRouter.post('/playground/turn', async (req, res) => {
  try {
    const { contact_number, customer_id, message, conversation_id, session_id, scope, overrides, return_trace, stream } = req.body || {};
    if (!message) {
      return res.status(400).json({ ok: false, error: 'message is required' });
    }
    // stream: NDJSON lines {type:'progress', ...} while the turn runs, then {type:'result', ...}.
    const write = stream ? startStream(res) : null;
    const go = () => runTurn({
      channel: 'playground',
      sessionId: session_id || null,
      customerId: customer_id || null,
      contactNumber: contact_number ? sanitizePhoneNumber(contact_number) || contact_number : null,
      conversationId: conversation_id || null,
      text: String(message).trim(),
      requestedScope: scope || null,
      overrides: overrides || {},
      returnTrace: return_trace !== false,
    });
    const result = write ? await withProgress((p) => write({ type: 'progress', ...p }), go) : await go();
    const body = {
      ...result,
      ok: result.ok !== false,
      tool: result.tool_result?.tool || result.tool_result?.call?.name || null,
      session_id: result.session_id || result.session?.id || session_id || null,
    };
    if (write) { write({ type: 'result', ...body }); res.end(); } else res.json(body);
  } catch (e) {
    log.error('[chat]', e.message);
    if (res.headersSent) { try { res.write(`${JSON.stringify({ type: 'error', ok: false, error: e.message })}\n`); } catch { /* gone */ } res.end(); }
    else res.status(500).json({ ok: false, error: e.message });
  }
});


const who = (req) => req.user?.username || req.user?.id || 'unknown';

/**
 * POST /playground/turns/:messageId/rerun { intent, learn? }
 * Re-run the latest turn with the intent the trainer chose: the session is rewound to before
 * the turn, and the same customer message runs with that intent (slots and tools follow it).
 * The old reply is kept, soft-deleted with superseded_by, so Review can show before and after.
 * With learn (default true) the message is queued in Review as an example for that intent.
 * Refused when the turn wrote to the POS.
 */
playgroundRouter.post('/playground/turns/:messageId/rerun', async (req, res) => {
  try {
    const body = z.object({
      intent: z.string().trim().min(1).max(64),
      learn: z.boolean().optional(),
      overrides: z.record(z.string(), z.any()).optional(),
    }).strict().safeParse(req.body || {});
    if (!body.success) return res.status(400).json({ ok: false, error: 'intent is required' });
    const known = await one(`SELECT name FROM ai_intents WHERE name = $1 AND is_active AND deleted_at IS NULL`, [body.data.intent]).catch(() => null);
    if (!known) return res.status(400).json({ ok: false, error: `unknown intent ${body.data.intent}` });
    const turn = await rerunnableTurn(req.params.messageId);
    if (turn.error) return res.status(turn.status).json({ ok: false, error: turn.error });
    const { out, inbound, session } = turn;
    const fromIntent = out.meta?.loop?.route?.intent || null;

    // Queue the pick before the old reply goes, so it keeps the turn's routing and memory.
    let suggestion = null;
    if (body.data.learn !== false && body.data.intent !== fromIntent) {
      suggestion = await suggest({ kind: 'intent_example', messageId: out.id, intent: body.data.intent, by: who(req), note: 'Playground: re-run with this intent' });
      if (suggestion?.error) suggestion = null;
    }
    await rewindTurn(turn);
    const result = await runTurn({
      channel: out.meta?.loop?.channel || 'playground',
      sessionId: session.id,
      customerId: session.customer_id || null,
      contactNumber: session.contact_number || null,
      text: inbound.message,
      overrides: { ...(body.data.overrides || {}), force_intent: body.data.intent },
      returnTrace: true,
    });
    const newId = result.outbound?.id || null;
    await q(`UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('superseded_by', $2::text, 'superseded_reason', 'rerun_intent') WHERE id = $1`,
      [out.id, newId]).catch(() => {});
    if (newId) {
      await q(`UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('rerun_of', $2::text, 'rerun_from_intent', $3::text) WHERE id = $1`,
        [newId, out.id, fromIntent]).catch(() => {});
    }
    if (suggestion && result.reply) {
      // The re-run's reply is the reply to learn for that intent.
      await q(`UPDATE ai_training_suggestions SET response_text = $2 WHERE id = $1 AND status = 'pending'`, [suggestion.id, result.reply]).catch(() => {});
    }
    res.json({
      ...result,
      ok: result.ok !== false,
      session_id: result.session?.id || session.id,
      replaced: { inbound_id: inbound.id, outbound_id: out.id, reply: out.message, intent: fromIntent },
      suggestion_id: suggestion?.id || null,
    });
  } catch (e) {
    log.error('[playground.rerun]', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * POST /playground/turns/:messageId/alternatives { count? }
 * Other ways to write the same reply, for the trainer to pick the best. Uses the turn's own
 * compose prompt (same facts and tool results): nothing is classified, retrieved or run, and
 * nothing is written. Stored on the reply as meta.alternatives.
 */
playgroundRouter.post('/playground/turns/:messageId/alternatives', async (req, res) => {
  try {
    const count = Math.min(Math.max(Number(req.body?.count) || 2, 1), REPLY_STYLES.length);
    const msg = await one(`SELECT id, direction, message, meta FROM ai_messages WHERE id = $1 AND deleted_at IS NULL`, [req.params.messageId]);
    if (!msg || msg.direction !== 'out') return res.status(404).json({ ok: false, error: 'reply not found' });
    const ct = msg.meta?.analysis?.compose?.trace;
    const stage = msg.meta?.analysis?.compose?.stage || msg.meta?.loop?.outcome?.stage;
    if (!ct?.user_payload || !ct?.system) return res.status(409).json({ ok: false, error: 'this reply has no stored compose prompt' });
    if (msg.meta?.loop?.mode === 'strict' || (!ct.model && !ct.primary_model)) return res.status(409).json({ ok: false, error: 'strict mode replies come from verified text only, so they have no alternatives' });
    if (msg.meta?.analysis?.compose?.awaiting === 'confirmation' || stage === 'confirm') {
      return res.status(409).json({ ok: false, error: 'the confirmation question is built from the POS preview, so it has no alternatives' });
    }
    const alternatives = [];
    for (const style of REPLY_STYLES.slice(0, count)) {
      const alt = await composeAlternative(ct, style, { original: msg.message, avoid: alternatives.map((x) => x.text) });
      alternatives.push({ id: `${msg.id}:${style.id}`, ...alt });
    }
    const all = [{ id: `${msg.id}:original`, style: 'original', label: 'Original', text: msg.message, ms: null, flags: [] }, ...alternatives];
    await q(`UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('alternatives', $2::jsonb) WHERE id = $1`,
      [msg.id, JSON.stringify(all)]);
    res.json({ ok: true, message_id: msg.id, alternatives: all });
  } catch (e) {
    log.error('[playground.alternatives]', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * POST /playground/turns/:messageId/pick { alternative_id } → queues a preferred_reply for Review.
 */
playgroundRouter.post('/playground/turns/:messageId/pick', async (req, res) => {
  try {
    const altId = String(req.body?.alternative_id || '');
    const msg = await one(`SELECT id, message, meta FROM ai_messages WHERE id = $1 AND deleted_at IS NULL`, [req.params.messageId]);
    if (!msg) return res.status(404).json({ ok: false, error: 'reply not found' });
    const all = Array.isArray(msg.meta?.alternatives) ? msg.meta.alternatives : [];
    const picked = all.find((a) => a.id === altId);
    if (!picked?.text) return res.status(400).json({ ok: false, error: 'pick one of this reply\'s alternatives' });
    if (altId !== `${msg.id}:original`) {
      // The same check as when it was written (and for ones saved before it existed):
      // every number must come from the turn's facts or the original reply.
      const ct = msg.meta?.analysis?.compose?.trace;
      const g = groundCheck(picked.text, { slots: {}, contextBlock: [ct?.user_payload, msg.message].filter(Boolean).join('\n') });
      const flags = (picked.flags || []).filter((f) => f !== 'same_as_original');
      if (!g.ok || flags.length) {
        return res.status(400).json({ ok: false, error: `this reply has details that are not in the turn's facts (${(g.unverified.length ? g.unverified : flags).join(', ')}), so it cannot be the preferred reply` });
      }
    }
    const row = await suggest({
      kind: 'preferred_reply', messageId: msg.id, responseText: picked.text,
      rejectedTexts: all.filter((a) => a.id !== altId).map((a) => a.text),
      note: `Picked: ${picked.label || picked.style}`, by: who(req),
    });
    if (row?.error) return res.status(400).json({ ok: false, error: row.error });
    await q(`UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('picked_alternative', $2::text) WHERE id = $1`, [msg.id, altId]).catch(() => {});
    res.status(201).json({ ok: true, suggestion: row });
  } catch (e) {
    log.error('[playground.pick]', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/** GET /playground/session/:id/suggestions → { [message_id]: [{ id, kind, status, intent }] } */
playgroundRouter.get('/playground/session/:id/suggestions', async (req, res, next) => {
  try {
    const rows = await q(`SELECT id FROM ai_messages WHERE session_id = $1 AND direction = 'out'`, [req.params.id]);
    res.json({ ok: true, by_message: await suggestionsForMessages(rows.map((r) => r.id)) });
  } catch (e) { next(e); }
});

/* Trace endpoint — reads meta.trace OR meta.analysis */
playgroundRouter.get('/playground/messages/:id/trace', async (req, res, next) => {
  try {
    const msg = await one(
      `SELECT id, session_id, direction, message, intent, stage, meta,
              parent_id, rag_promoted_id, created_at
         FROM ai_messages
        WHERE id = $1 AND deleted_at IS NULL`,
      [req.params.id],
    );
    if (!msg) return res.status(404).json({ error: 'message not found' });

    let inbound = null;
    if (msg.parent_id) {
      inbound = await one(
        `SELECT id, message, meta, created_at FROM ai_messages WHERE id = $1`,
        [msg.parent_id],
      );
    }
    const meta = msg.meta || {};
    res.json({
      ok: true,
      message: {
        id: msg.id, session_id: msg.session_id, direction: msg.direction,
        message: msg.message, intent: msg.intent, stage: msg.stage,
        rag_promoted_id: msg.rag_promoted_id, created_at: msg.created_at,
      },
      inbound,
      analysis: meta.analysis || null,
      trace: meta.trace || null,
      overrides: meta.overrides || null,
      tool: meta.tool || null,
      customer_snapshot: meta.customer_snapshot || null,
    });
  } catch (e) { next(e); }
});

/* Session context */
playgroundRouter.get('/playground/session/:id/context', async (req, res, next) => {
  try {
    const id = req.params.id;
    const [sessionRaw, messagesRaw] = await Promise.all([
      q(`SELECT * FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL`, [id]),
      q(
        `SELECT id, direction, message, intent, stage, meta,
                parent_id, rag_promoted_id, created_at
           FROM ai_messages
          WHERE session_id = $1 AND deleted_at IS NULL
          ORDER BY created_at ASC LIMIT 200`,
        [id],
      ),
    ]);
    const session = (sessionRaw?.rows || sessionRaw || [])[0] || null;
    if (!session) return res.status(404).json({ error: 'session not found' });

    let customer = null;
    if (session.customer_id) {
      customer = await one(
        `SELECT id, first_name, last_name, phone, email, status,
                is_subscribed, note, created_at, updated_at
           FROM customers WHERE id = $1 AND deleted_at IS NULL`,
        [session.customer_id],
      );
    } else if (session.contact_number) {
      customer = await one(
        `SELECT id, first_name, last_name, phone, email, status,
                is_subscribed, note, created_at, updated_at
           FROM customers WHERE phone = $1 AND deleted_at IS NULL`,
        [sanitizePhoneNumber(session.contact_number)],
      );
    }

    res.json({
      ok: true,
      session,
      customer,
      messages: messagesRaw?.rows || messagesRaw || [],
    });
  } catch (e) { next(e); }
});

/* Session trace — full session state plus each turn's persisted pipeline report. */
playgroundRouter.get('/playground/session/:id/trace', async (req, res, next) => {
  try {
    const sessionId = req.params.id;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const [sessionRaw, messagesRaw] = await Promise.all([
      q(`SELECT * FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL`, [sessionId]),
      q(
        `SELECT * FROM ai_messages
          WHERE session_id = $1 AND deleted_at IS NULL
          ORDER BY created_at ASC LIMIT $2`,
        [sessionId, limit],
      ),
    ]);
    const session = (sessionRaw?.rows || sessionRaw || [])[0] || null;
    if (!session) return res.status(404).json({ ok: false, error: 'session not found' });

    let customer = null;
    if (session.customer_id) {
      customer = await one(
        `SELECT id, first_name, last_name, phone, email, status,
                is_subscribed, note, created_at, updated_at
           FROM customers WHERE id = $1 AND deleted_at IS NULL`,
        [session.customer_id],
      );
    } else if (session.contact_number) {
      customer = await one(
        `SELECT id, first_name, last_name, phone, email, status,
                is_subscribed, note, created_at, updated_at
           FROM customers WHERE phone = $1 AND deleted_at IS NULL`,
        [sanitizePhoneNumber(session.contact_number)],
      );
    }

    const rows = messagesRaw?.rows || messagesRaw || [];
    const traces = {};
    const traceMessageIds = {};
    const messageData = rows.map((message) => {
      const meta = normalizeMessageMeta(message.meta);
      return { message, meta, trace_id: meta.trace_id || meta.analysis?.trace_id || null, trace: meta.trace || meta.analysis || null };
    });
    for (const item of messageData) {
      if (item.trace_id && item.trace) {
        traces[item.trace_id] = item.trace;
        traceMessageIds[item.trace_id] = item.message.id;
      }
    }
    const messages = messageData.map(({ message, meta, trace_id: traceId, trace }) => {
      const { analysis: _analysis, trace: _trace, ...messageMeta } = meta;
      return {
        ...message,
        meta: messageMeta,
        trace_id: traceId,
        trace_message_id: traceId ? traceMessageIds[traceId] || null : null,
        trace: message.direction === 'out' ? trace : null,
        trace_available: !!(trace || (traceId && traces[traceId])),
      };
    });
    const latestTraceId = [...messages].reverse().find((message) => message.trace)?.trace_id || null;

    return res.json({
      ok: true,
      session,
      customer,
      messages,
      latest_trace_id: latestTraceId,
      trace_count: Object.keys(traces).length,
      count: messages.length,
      limit,
    });
  } catch (e) { next(e); }
});

/* Promote outbound → ai_training */
playgroundRouter.post('/playground/training/promote', async (req, res) => {
  const {
    message_id, kind = 'promoted', intent, scope,
    user_text, response_text, context_text, dialect, quality,
  } = req.body || {};

  const msg = await one(
    `SELECT m.*, p.message AS user_message
       FROM ai_messages m
       LEFT JOIN ai_messages p ON p.id = m.parent_id
      WHERE m.id = $1 AND m.deleted_at IS NULL`,
    [message_id],
  );
  if (!msg) return res.status(404).json({ ok: false, error: 'message not found' });

  const finalUserText = user_text || msg.user_message || '';
  const finalResponse = response_text || msg.message || '';
  const finalIntent = intent || msg.intent || null;
  const finalScope = scope || 'general';

  // Reuse the canonical upsertTraining utility.
  const { upsertTraining } = await import('../langchain/retrieve.js');
  const newId = await upsertTraining({
    intent: finalIntent,
    scope: finalScope,
    kind,
    dialect: dialect || 'any',
    userText: finalUserText,
    responseText: finalResponse,
    contextText: context_text || null,
    source: 'playground',
    quality: quality ?? 1,
  });

  return res.json({ ok: true, id: newId, kind });
});


playgroundRouter.post('/playground/training/rag', async (req, res) => {
  try {
    const body = RagBody.parse(req.body || {});

    // The intent we are transitioning *from*, if supplied. When omitted,
    // we treat this as a from-scratch example (prev = ∅, curr = intent).
    const prevIntent    = body.prev_intent    || null;
    const currentIntent = body.current_intent || body.intent || null;
    const nextIntent    = body.next_intent    || null;

    // Same builder used by retrieveContext for query embedding.
    const embeddingText = buildRagDocument({
      scope: body.scope,
      kind: body.kind || 'example',
      prevIntent,
      currentIntent,
      nextIntent,
      slots: body.slots || null,
      userText: body.user_text,
      contextText: body.context_text || null,
      responseText: body.response_text || null,
    });

    const prefix = buildRagPrefix({
      scope: body.scope,
      kind: body.kind || 'example',
      prevIntent,
      currentIntent,
      nextIntent,
      slots: body.slots || null,
    });

    const t0 = Date.now();
    const setting = await one(`SELECT embed_model FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    const vec = await embed(embeddingText, setting?.embed_model || config.embedModel);
    const embedMs = Date.now() - t0;
    const vectorLiteral = `[${vec.vector.join(',')}]`;

    const id = newId('trn');
    const t = nowMs();

    await q(
      `INSERT INTO ai_training
         (id, intent, scope, kind, dialect,
          user_text, response_text, context_text,
          embedding, embed_text, rag_prefix,
          prev_intent, current_intent, next_intent,
          source, quality, is_active, metadata, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::vector,$10,$11,$12,$13,$14,$15,$16,TRUE,$17::jsonb,$18,$18)`,
      [
        id, body.intent, body.scope, body.kind, body.dialect,
        body.user_text, body.response_text || null,
        body.context_text || null,
        vectorLiteral, embeddingText, prefix,
        prevIntent, currentIntent, nextIntent,
        'playground_manual', body.quality,
        JSON.stringify({
          embedding_text: embeddingText,
          rag_prefix: prefix,
          embed_model: vec.model,
          rag_schema: EMBED_SCHEMA_VERSION,
          content_role: body.kind,
        }),
        t,
      ],
    );

    return res.json({
      ok: true,
      id,
      kind: body.kind,
      prev_intent: prevIntent,
      current_intent: currentIntent,
      rag_prefix: prefix,
      embed: { model: vec.model, latency_ms: embedMs },
    });
  } catch (e) {
    log.error('POST /api/playground/training/rag failed', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});


/* ─────────────────────────────────────────────────────────────
 * Canonical classifier-only probe. This deliberately stops before compose so
 * the UI can inspect classification, slot, confirmation, and tool behavior.
 */
playgroundRouter.post('/playground/probe/classify', async (req, res, next) => {
  try {
    const body = req.body || {};
    const message = String(body.message || '').trim();
    if (!message) return res.status(400).json({ ok: false, error: 'message required' });

    const session = body.session_id
      ? await one(`SELECT * FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL`, [body.session_id])
      : null;
    if (!session) return res.status(404).json({ ok: false, error: 'session not found' });

    const settingsRow = await one(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    const settings = normalizeRuntimeSettings(settingsRow || {}, config);
    const intentRows = await q(
      `SELECT * FROM ai_intents
        WHERE is_active = TRUE AND deleted_at IS NULL
        ORDER BY priority DESC, name ASC`,
    );

    
    const allIntents = (intentRows || []).map((row) => normalizeProbeIntent(row));
    const byName = new Map(allIntents.map((row) => [row.name, row]));
 
    // console.log(allIntents, 'ALL INTENTS', session, 'sess')
    const currentIntent = byName.get(session.current_intent) || null;
    const scope = String(session.current_scope || currentIntent?.scope || 'general');
    const isEntry = !currentIntent || ['help_menu', 'fallback'].includes(currentIntent.name);
    const flowMode = resolveFlowMode({ currentIntent });

    const rag = await retrieveContext({
      userText: message,
      scope,
      prevIntent: currentIntent?.name || session.current_intent || session.prev_intent || null,
      // currentIntent: currentIntent?.name || session.current_intent || null,
      slots: session.slots || {},
      settings,
      kind: 'promoted'
    });
    const ragIntentHints = [...rag.promoted, ...rag.knowledge]
      .map((row) => row.intent)
      .filter(Boolean);
    const flow = computeAllowedIntents({
      currentIntent,
      flowMode,
      scope,
      isEntry,
      allIntents,
      ragIntentHints,
      fallbackIntentName: byName.has('alayon_fallback') ? 'alayon_fallback' : 'alayon_help',
    });

    const models = await resolveModels({ intent: currentIntent, settings, config });

    const catalog = toolsCatalog();



  const classification = await classifyIntent({
      userText: message,
      session,
      allowedIntents: flow.allowed,
      intent: currentIntent,
      flowMode: flow.mode,
      promoted: rag.promoted,
      knowledge: rag.knowledge,
      examples: [],
      nextIntentCandidates: rag.nextIntentCandidates,
      fallbackIntent: currentIntent?.name || 'help_menu',
      // tools: catalog,
      settings,
      allIntents,
      modelRow: models.classify,
    });




    console.log(flow, ragIntentHints, rag, 'RAGGSS', currentIntent, classification)

    // const classification = await classifyTurn({
    //   userText: message,
    //   session,
    //   allowedIntents: flow.allowed,
    //   currentIntent,
    //   flowMode: flow.mode,
    //   promoted: rag.promoted,
    //   knowledge: rag.knowledge,
    //   examples: [],
    //   nextIntentCandidates: rag.nextIntentCandidates,
    //   fallbackIntent: currentIntent?.name || 'help_menu',
    //   tools: catalog,
    //   settings,
    //   allIntents,
    //   modelRow: models.classify,
    //   overrides: body.overrides || {},
    // });

    const mergedSlots = {
      ...(session.slots || {}),
      ...(classification.slotsUpdate || {}),
    };
    for (const name of classification.slotsRemove || []) delete mergedSlots[name];
    const classifierToolName = classification.toolName || null;
    const toolName = classification.intentRow?.tool_name || classifierToolName || null;
    const mappedArgs = mapIntentToolArguments(
      classification.intentRow,
      classification.toolArgs,
      mergedSlots,
      message,
    );
    classification.classifierToolName = classifierToolName;
    classification.toolName = toolName;
    classification.toolArgs = mappedArgs;
    classification.missingToolArgs = toolName
      ? missingToolArguments(classification.intentRow, getTool(toolName), mappedArgs, mergedSlots)
      : [];
    if (classification.missingToolArgs.length) {
      classification.action = 'ask';
      classification.reason = 'missing_tool_arguments';
      classification.missingSlots = [
        ...(classification.missingSlots || []),
        ...classification.missingToolArgs,
      ].filter((item, index, list) => list.findIndex((x) => x?.name === item?.name) === index);
    }
    const tool = toolName ? catalog.find((item) => item.name === toolName) : null;
    const writeTool = !!tool?.write;
    const confirmationRequired = writeTool || !!classification.requiresConfirmation;
    const approved =  true;
    const executeTools =  true;
    const canRun = !!toolName
      && !['ask', 'confirm', 'handoff'].includes(classification.action)
      && (!confirmationRequired || approved);

    const toolAnalysis = {
      selected: toolName,
      catalog_entry: tool || null,
      write: writeTool,
      confirmation_required: confirmationRequired,
      confirmation_approved: approved,
      execute_requested: executeTools,
      decision: !toolName ? 'no_tool_selected'
        : !canRun ? 'blocked_by_action_or_confirmation'
        : !executeTools ? 'not_executed_probe_only'
        : 'execute',
      classifier_tool: classifierToolName,
      mapped_args: mappedArgs,
      arguments_summary: summarizeToolArguments(mappedArgs),
      missing_arguments: classification.missingToolArgs,
      runs: [],
      trace: null,
    };
    if (canRun && executeTools) {
      const result = await runTool(toolName, {
        args: mappedArgs,
        session: { ...session, slots: mergedSlots },
        sessionId: session.id,
      }, { session, contactNumber: session.contact_number });
      toolAnalysis.runs = [{
        tool: toolName,
        call: { name: toolName, args: mappedArgs },
        ok: result?.ok !== false,
        result,
        data: result?.data || null,
        error: result?.ok === false ? result?.message || 'tool_failed' : null,
        depth: 1,
      }];
      toolAnalysis.trace = { model: 'direct_tool_call', iterations: 1 };
    }

    return res.json({
      ok: true,
      mode: 'classifier_probe',
      compose: null,
      reply: null,
      settings: {
        classify_model: models.classify?.model_name || models.classify?.name || settings.classifyModel,
        compose_model: models.compose?.model_name || models.compose?.name || settings.composeModel,
        embed_model: settings.embedModel,
        confidence_threshold: settings.confidenceThreshold,
        ambiguity_gap: settings.ambiguityGap,
        rag_neighbors: settings.ragNeighbors,
        rag_examples: settings.ragExamples,
        rag_min_score: settings.ragMinScore,
        temperature: settings.temperature,
      },
      scope: { requested: body.scope || null, effective: scope, entry: isEntry },
      flow: { mode: flow.mode, expanded_from: flow.expandedFrom, allowed: flow.allowed.map((row) => row.name) },
      session: {
        id: session.id,
        before: {
          scope: session.current_scope || null,
          prev_intent: session.prev_intent || null,
          current_intent: session.current_intent || null,
          slots: session.slots || {},
          awaiting: session.awaiting || null,
          pending_action: session.pending_action || null,
        },
        after: {
          scope: classification.intentRow?.scope || scope,
          prev_intent: session.current_intent || session.prev_intent || null,
          current_intent: classification.intent || currentIntent?.name || null,
          slots: mergedSlots,
          missing_slots: classification.missingSlots || [],
        },
      },
      rag,
      classification: {
        ...classification,
        trace: classification.trace,
      },
      confirmation: {
        required: confirmationRequired,
        approved,
        action: classification.action,
        pending_action: session.pending_action || null,
        review: toolName
          ? `${classification.intentRow?.description || classification.intent || 'This request'}${summarizeToolArguments(mappedArgs) ? ` with ${summarizeToolArguments(mappedArgs).replace(/_/g, ' ')}` : ''}`
          : null,
      },
      tools: toolAnalysis,
    });
  } catch (error) {
    log.error('POST /api/playground/probe/classify canonical failed', error);
    next(error);
  }
});

/* ─────────────────────────────────────────────────────────────
 * Legacy probe retained under an explicit compatibility path.
 *
 * Session scope + intent chain act as the retrieval prefix, so
 * next-intent prediction is chain-aware:
 *   - the current intent becomes the `prev:` slot of the query
 *     embedding, biasing toward "what usually follows"
 *   - the allowed-intent set is narrowed to {current ∪ next ∪ default}
 *   - next_intent_candidates from retrieveContext are forwarded to
 *     the classifier as an additional prior
 * ───────────────────────────────────────────────────────────── */
playgroundRouter.post('/playground/probe/classify-legacy', async (req, res, next) => {
  try {
    const {
      session_id,
      message,
    } = req.body || {};
    if (!message) return res.status(400).json({ error: 'message required' });

    const session = session_id
      ? await one(`SELECT * FROM ai_sessions WHERE id = $1`, [session_id])
      : null;
    if (!session) return res.status(404).json({ error: 'session not found' });


    /* ── Settings + intents catalog ──────────────────────── */
    const settingsRows = await q(
      `SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`,
    );
    const settings = (settingsRows?.rows || settingsRows || [])[0] || {};

    const allIntentsRaw = await q(
      `SELECT * FROM ai_intents
        WHERE is_active AND deleted_at IS NULL
        ORDER BY priority DESC, name ASC`,
    );
    const allIntents = allIntentsRaw?.rows || allIntentsRaw || [];
    const intentsByName = new Map(allIntents.map((i) => [i?.name, i]));

    /* ── Session scope + intent ──────────────────────────── */
    const currentIntentRow = session.current_intent
      ? intentsByName.get(session.current_intent)
      : null;

    const effectiveScope =
      session.current_scope ||
      currentIntentRow?.scope ||
      'general';

    const currentInScope =
      currentIntentRow && currentIntentRow.scope === effectiveScope
        ? currentIntentRow
        : null;

    /* ── Allowed set: {current ∪ next_intents ∪ default} in scope ── */
    let allowed = allIntents.filter((i) => i?.scope === effectiveScope);


















    if (currentInScope?.next_intents?.length) {
      const names = new Set([
        currentInScope.name,
        ...currentInScope.next_intents,
      ]);
      allowed = allowed.filter((i) => names.has(i?.name));
    }
    if (currentInScope && !allowed.some((i) => i?.name === currentInScope.name)) {
      allowed.unshift(currentInScope);
    }
    if (!allowed.length) {
      const fallback =
        intentsByName.get(session.current_intent) ||
        intentsByName.get('alayon_help');
      if (fallback) allowed = [fallback];
    }
    const defaultIntent = intentsByName.get('alayon_help');
    if (defaultIntent && !allowed.some((i) => i?.name === 'alayon_help')) {
      allowed.push(defaultIntent);
    }
    const seen = new Set();
    allowed = allowed.filter((i) => {
      if (!i?.name || seen.has(i.name)) return false;
      seen.add(i.name);
      return true;
    });

    /* ── RAG retrieval — SAME shape as /rag/search ───────── */
    const rag = await searchRag({
      userText: message,
      scope: effectiveScope,
      kind: 'promoted',
      k: settings?.rag_examples || 3,
      prevIntent: session.prev_intent || null,
      currentIntent: session.current_intent || null,
      slots: session.slots || null,
      includeGeneral: true,
    });



    if (!rag.ok) {
      return res.status(400).json({ ok: false, error: rag.error, rag });
    }

    /* ── Split hits for classify ────────────────────────────
     * Mirrors retrieveContext: examples/promoted/feedback →
     * structuredExamples; everything else → ragHints. Then
     * apply the same per-intent diversity cap so probe results
     * match production pipeline behaviour.
     */
    const EXAMPLE_KINDS = new Set(['example', 'promoted', 'feedback']);
    const structuredPool = rag.hits.filter((h) => EXAMPLE_KINDS.has(h.kind));
    const structuredExamples = diversifyByIntent(structuredPool, {
      perIntentCap: 2,
      limit: rag.query?.k || 8,
    });
    const ragHints = rag.hits
      .filter((h) => !EXAMPLE_KINDS.has(h.kind))
      .map((h) => ({ ...h, text: h.context_text || h.user_text }));

    /* ── Classification ───────────────────────────────────── */
    const cls = await classifyIntent({
      userText: message,
      session,
      allowedIntents: allowed,
      structuredExamples,
      ragHints,
      nextIntentCandidates: rag.next_intent_candidates || [],
      fallbackIntent: session.current_intent || 'alayon_help',
      customerSnapshot: null,
      settings,
      allIntents,
    });

    /* ── Response ─────────────────────────────────────────
     * `rag` is the FULL rich shape from searchRag — identical
     * to what POST /rag/search returns. Frontend can reuse the
     * same RagHitCard / Summary / IntentFlowChips components.
     */
    return res.json({
      ok: true,
      scope: {
        effective: effectiveScope,
        from_session: session.current_scope || null,
        from_intent: currentIntentRow?.scope || null,
      },
      session: {
        current_intent: session.current_intent || null,
        prev_intent: session.prev_intent || null,
        slots: session.slots || {},
        transition_from: session.current_intent || session.prev_intent || null,
      },
      allowed_intents: allowed.map((i) => ({
        name: i.name,
        scope: i.scope,
        priority: i.priority,
        tool_name: i.tool_name,
        next_intents: i.next_intents || [],
        required_slots: parseSlotSchema(i.slot_schema)
          .filter((s) => s.required)
          .map((s) => s.name),
      })),

      classification: {
        intent: cls.intent,
        confidence: cls.confidence,
        action: cls.action,
        reason: cls.reason,
        turn_relation: cls.turnRelation || null,
        tool_name: cls.toolName || null,
        slots_update: cls.slotsUpdate || {},
        slots_remove: cls.slotsRemove || [],
        missing_slots: cls.missingSlots || [],
        notes: cls.notes || null,
        trace: {
          prompt_version: cls.trace?.prompt_version || null,
          model: cls.trace?.model || null,
          user_payload: cls.trace?.user_payload || null,
          raw_output: cls.trace?.raw_output || null,
        },
      },

      /* ── THE KEY FIX ────────────────────────────────────
       * Same shape as POST /rag/search. Contains:
       *   rag.query.{ prefix, embed_text, transition_from, ... }
       *   rag.embed.{ model, dimensions, latency_ms, vector_preview }
       *   rag.meta.{ embed_ms, broad_ms, chain_ms, rerank_ms,
       *             candidates_*, intent_distribution,
       *             kind_distribution, chain_matched_hits,
       *             score_range }
       *   rag.next_intent_candidates[]
       *   rag.count, rag.embed_model, rag.hits[], rag.rows[]
       */
      rag,

      /* ── What the classifier actually consumed ────────── */
      classifier_inputs: {
        structured_count: structuredExamples.length,
        structured_pool_size: structuredPool.length,
        rag_hint_count: ragHints.length,
        next_intent_candidates_used: rag.next_intent_candidates || [],
      },
    });
  } catch (e) {
    log.error('POST /api/playground/probe/classify failed', e);
    next(e);
  }
});


/* ── Local helper (mirrors classify's parseSchemaList) ──── */
function parseSlotSchema(schema) {
  if (Array.isArray(schema)) return schema;
  if (typeof schema === 'string') {
    try {
      const parsed = JSON.parse(schema);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

const PROBE_TOOL_ALIASES = Object.freeze({
  check_existing_subscriber: 'subscription.status',
  find_subscriber_by_phone: 'subscription.status',
  create_subscriber: 'subscription.create',
  record_optout: 'subscription.stop',
  create_order: 'water.order.create',
  get_order: 'water.order.status',
  cancel_order: 'water.order.cancel',
  get_account_details: 'account.summary',
  get_account_balance: 'account.outstanding',
  get_referral_code: 'referral.list',
  handoff_to_human: 'handoff.human',
});

function normalizeProbeIntent(row) {
  if (!row) return row;
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  return {
    ...row,
    tool_name: row.tool_name || null,
    metadata,
    next_intents: Array.isArray(row.next_intents) ? row.next_intents : parseSlotSchema(row.next_intents),
    slot_schema: parseSlotSchema(row.slot_schema),
  };
}



playgroundRouter.post('/playground/session/:id/state', async (req, res) => {
  const { id } = req.params;
  const { clear_pending, clear_slots, slots, awaiting, current_intent, current_scope } = req.body || {};

  const now = nowMs();
  const updates = [];
  const vals = [];
  let i = 1;

  if (clear_pending) updates.push(`pending_action = NULL`);
  if (clear_slots?.length) {
    updates.push(`slots = (slots - $${i++}::text[])`);
    vals.push(clear_slots);
  }
  if (slots !== undefined) {
    updates.push(`slots = $${i++}::jsonb`);
    vals.push(JSON.stringify(slots));
  }
  if (awaiting !== undefined) {
    updates.push(`awaiting = $${i++}`);
    vals.push(awaiting);
  }
  if (current_intent !== undefined) {
    updates.push(`current_intent = $${i++}`);
    vals.push(current_intent);
  }
  if (current_scope !== undefined) {
    updates.push(`current_scope = $${i++}`);
    vals.push(current_scope);
  }

  if (!updates.length) return res.json({ ok: true, session: null });

  updates.push(`updated_at = $${i++}`);
  vals.push(now, id);

  const updated = await one(
    `UPDATE ai_sessions SET ${updates.join(', ')}
      WHERE id = $${i} AND deleted_at IS NULL RETURNING *`,
    vals,
  );
  return res.json({ ok: true, session: updated });
});

playgroundRouter.patch('/playground/session/:id', async (req, res) => {
  const { id } = req.params;
  const allowed = ['current_intent', 'current_scope', 'prev_intent', 'awaiting', 'turn_count'];
  const jsonFields = ['slots', 'flow_state', 'pending_action'];

  const sets = [];
  const vals = [];
  let i = 1;

  for (const [k, v] of Object.entries(req.body || {})) {
    if (allowed.includes(k)) {
      sets.push(`${k} = $${i++}`);
      vals.push(v);
    } else if (jsonFields.includes(k)) {
      sets.push(`${k} = $${i++}::jsonb`);
      vals.push(v == null ? null : JSON.stringify(v));
    }
  }
  if (!sets.length) return res.status(400).json({ ok: false, error: 'no valid fields' });

  sets.push(`updated_at = $${i++}`);
  vals.push(nowMs(), id);

  const updated = await one(
    `UPDATE ai_sessions SET ${sets.join(', ')}
      WHERE id = $${i} AND deleted_at IS NULL RETURNING *`,
    vals,
  );
  return res.json({ ok: true, session: updated });
});


// server/routes/playground.js
playgroundRouter.delete('/playground/session/:id/turns/:messageId', async (req, res) => {
  const { id: sessionId, messageId } = req.params;
  const now = Date.now();

  const msg = await one(
    `SELECT id, direction, parent_id, created_at
       FROM ai_messages
      WHERE id = $1 AND session_id = $2 AND deleted_at IS NULL`,
    [messageId, sessionId],
  );
  if (!msg) return res.status(404).json({ ok: false, error: 'message not found' });

  const toDelete = [msg.id];

  // If anchor is inbound, also soft-delete its direct outbound child.
  if (msg.direction === 'in') {
    const child = await one(
      `SELECT id FROM ai_messages
        WHERE parent_id = $1 AND session_id = $2 AND deleted_at IS NULL
        ORDER BY created_at ASC LIMIT 1`,
      [msg.id, sessionId],
    );
    if (child) toDelete.push(child.id);
  }

  await q(
    `UPDATE ai_messages SET deleted_at = $1, updated_at = $1
      WHERE session_id = $2 AND id = ANY($3::text[])`,
    [now, sessionId, toDelete],
  );

  // Recompute the latest outbound for the UI to reselect.
  const latest = await one(
    `SELECT id FROM ai_messages
      WHERE session_id = $1 AND direction = 'out' AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [sessionId],
  );

  return res.json({
    ok: true,
    deleted: toDelete,
    latest_outbound_id: latest?.id || null,
  });
});

playgroundRouter.post('/playground/messages/:id/edit', async (req, res) => {
  const { id } = req.params;
  const { message, reason } = req.body || {};
  if (!message?.trim()) {
    return res.status(400).json({ ok: false, error: 'message required' });
  }

  const orig = await one(`SELECT * FROM ai_messages WHERE id = $1`, [id]);
  if (!orig) return res.status(404).json({ ok: false, error: 'not found' });

  const revisionId = id('msg_rev');
  const now = Date.now();

  await q(
    `INSERT INTO ai_messages
       (id, conversation_id, session_id, customer_id, contact_number, direction,
        message, intent, meta, stage, pass_no, parent_id, edited_at,
        created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$14)`,
    [
      revisionId,
      orig.conversation_id,
      orig.session_id,
      orig.customer_id,
      orig.contact_number,
      orig.direction,
      message.trim(),
      orig.intent,
      JSON.stringify({
        ...(orig.meta || {}),
        edit_reason: reason || null,
        edited_from: id,
      }),
      orig.stage,
      (orig.pass_no || 1) + 1,
      orig.id,
      now,
      now,
    ],
  );

  return res.json({ ok: true, id: revisionId, revision_id: revisionId });
});


playgroundRouter.get('/playground/messages/:id/revisions', async (req, res) => {
  const { id } = req.params;
  const root = await one(`SELECT * FROM ai_messages WHERE id = $1`, [id]);
  if (!root) return res.json({ ok: true, revisions: [] });

  const anchor = root.parent_id || root.id;
  const rows = await q(
    `SELECT * FROM ai_messages
      WHERE (id = $1 OR parent_id = $1 OR id = $2 OR parent_id = $2)
        AND deleted_at IS NULL
      ORDER BY created_at ASC`,
    [anchor, root.id],
  );
  return res.json({ ok: true, revisions: rows });
});

// POST /messages/:id/feedback lives in learning.js.


playgroundRouter.post('/playground/sms', async (req, res) => {
  const { session_id, contact_number, message, flash = 0 } = req.body || {};
  if (!contact_number || !message) {
    return res.status(400).json({ ok: false, error: 'contact_number and message are required' });
  }

  try {
    const now = Date.now();
    const messageId = id('sms');
    
    // get or create conversation
    const conversation = await getOrCreateConversation(sanitizePhoneNumber(contact_number));
    // console.log(conversation, contact_number, 'CONVERR')
    if (!conversation) {
      return res.status(500).json({ ok: false, error: 'could not get conversation' });
    }

    await q(
      `INSERT INTO sms_messages (
          id, customer_id, contact_number,
          direction, message, is_flash, status,
          sent_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        messageId,
        conversation?.customer_id, 
        sanitizePhoneNumber(contact_number),
        'outgoing',
        message,
        flash ? 1 : 0,
        'pending',
        now, now, now
      ]
    );

    await updateConversationOnIncoming(conversation.id, message, now);

    return res.json({ ok: true, id: messageId, status: 'pending' });
  } catch (error) {
    console.log(error, "ERR")
    return res.status(500).json({ ok: false, error: error.message });
  }
});


    async function getOrCreateCustomer(phoneNumber, contactName = null) {
        try {
            const sanitized = sanitizePhoneNumber(phoneNumber);
            let result = await q(
                `SELECT * FROM customers 
                 WHERE phone = $1 AND deleted_at IS NULL`,
                [sanitized]
            );
            if (result.length > 0) return result[0];

            const now = Date.now();
            const id = id('cust');
            await q(
                `INSERT INTO customers (id, phone, created_at, updated_at)
                 VALUES ($1, $2, $3, $4)`,
                [id, sanitized, now, now]
            );
            result = await q(
                `SELECT * FROM customers WHERE id = $1`, [id]
            );
            return result[0];
        } catch (error) {
            // this._dumpFullError(`getOrCreateCustomer(${phoneNumber})`, error);
            return null;
        }
    }


  async function getOrCreateConversation(phoneNumber, customerId = null, contactName = null) {
        try {


            const customer = await getOrCreateCustomer(phoneNumber);

            let result = await q(
                `SELECT * FROM sms_conversations 
                 WHERE contact_number = $1 AND deleted_at IS NULL`,
                [sanitizePhoneNumber(phoneNumber)]
            );

            if (result.length > 0) return result[0];

            const now = Date.now();
            const idKey = id('convo');
            await q(
                `INSERT INTO sms_conversations (
                    id, contact_number, customer_id, contact_name,
                    created_at, updated_at
                ) VALUES ($1, $2, $3, $4, $5, $6)`,
                [idKey, sanitizePhoneNumber(phoneNumber), customer?.id, contactName || sanitizePhoneNumber(phoneNumber), now, now]
            );
            result = await q(
                `SELECT * FROM sms_conversations WHERE id = $1`, [idKey]
            );

            return result[0];
        } catch (error) {
          console.log(error, "ERR")
            return null;
        }
    }

    async function updateConversationOnIncoming(conversationId, message, timestamp) {
        try {
            await q(
                `UPDATE sms_conversations 
                SET last_message = $1, 
                    last_message_time = $2,
                    updated_at = $2,
                    unread_count = unread_count + 1
                WHERE id = $3`,
                [message, timestamp, conversationId]
            );
            return true;
        } catch (error) {
            return false;
        }
    }

/** POS customers in the picker's shape, with AI session stats matched on the phone. */
async function posPickerCustomers({ limit, needle }) {
  const lower = needle.toLowerCase();
  const digits = needle.replace(/\D/g, '');
  const pos = (await listPosCustomers())
    .filter((c) => !c.deletedAt)
    .filter((c) => !needle
      || String(c.name || '').toLowerCase().includes(lower)
      || String(c.email || '').toLowerCase().includes(lower)
      || (digits.length >= 3 && String(c.phone || '').replace(/\D/g, '').includes(digits)));
  const keys = [...new Set(pos.map((c) => phoneKey(c.phone)).filter(Boolean))];
  const statsRaw = keys.length ? await q(
    `SELECT contact_number AS key,
            COUNT(*)::int AS session_count,
            MAX(last_active_at) AS last_active_at,
            MAX(current_scope) AS last_scope,
            MAX(current_intent) AS last_intent,
            SUM(turn_count)::int AS total_turns
       FROM ai_sessions
      WHERE deleted_at IS NULL AND contact_number = ANY($1::text[])
      GROUP BY contact_number`,
    [keys],
  ) : [];
  const stats = new Map((statsRaw?.rows || statsRaw || []).map((r) => [r.key, r]));
  return pos.map((c) => {
    const key = phoneKey(c.phone);
    const st = stats.get(key) || {};
    return {
      id: c.id,
      first_name: c.name || '',
      last_name: '',
      // The 10-digit form the agent stores as contact_number, so the studio's turns land on
      // the same sessions as real SMS from this customer.
      phone: key,
      email: c.email || null,
      status: 'active',
      is_subscribed: false,
      note: c.notes || null,
      created_at: c.createdAt ? Date.parse(c.createdAt) : null,
      updated_at: c.updatedAt ? Date.parse(c.updatedAt) : null,
      session_count: st.session_count ?? 0,
      last_active_at: st.last_active_at != null ? Number(st.last_active_at) : null,
      last_scope: st.last_scope || null,
      last_intent: st.last_intent || null,
      total_turns: st.total_turns ?? 0,
      source: 'pos',
    };
  })
    .sort((a, b) => (b.last_active_at || 0) - (a.last_active_at || 0) || a.first_name.localeCompare(b.first_name))
    .slice(0, limit);
}
