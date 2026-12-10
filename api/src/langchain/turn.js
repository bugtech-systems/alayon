// src/langchain/turn.js
// The one entry point for a conversational turn. Every route (studio chat,
// playground, inbound SMS, regenerate, eval) goes through here, so they all
// get the same engine, per-contact lock, turn events and Train Mode.
//
// Train Mode (per tenant, overridable per session):
//   off    production: active intents only; low-confidence turns are logged as proposals
//   guided like off, but SMS replies are held as drafts until an operator sends or corrects them
//   free   the agent also gets draft-only learning tools (search/propose intents, draft procedures)
// In every mode the write-tool confirmation gate stays on.
import { runAgentChat } from './langchainAgent.js';
import { withContactLock } from '../runtime/locks.js';
import { emitTurnEvent } from '../runtime/events.js';
import { cached } from '../runtime/cache.js';
import { currentTenant, one } from '../db.js';
import { holdReply } from '../learning/drafts.js';
import { withCustomTools } from '../tools/custom.js';
import { runRequests, splitRequests } from './clauses.js';

const MODES = new Set(['off', 'guided', 'free']);
let engine = runAgentChat;
/** Tests only: swap the engine. */
export function setTurnEngine(fn) { engine = fn || runAgentChat; }

export async function resolveTrainMode({ sessionId, contactNumber, override } = {}) {
  if (MODES.has(override)) return override;
  if (sessionId || contactNumber) {
    const s = await one(
      `SELECT train_mode FROM ai_sessions
        WHERE deleted_at IS NULL AND ${sessionId ? 'id = $1' : 'contact_number = $1'}
        ORDER BY updated_at DESC LIMIT 1`, [sessionId || contactNumber]).catch(() => null);
    if (MODES.has(s?.train_mode)) return s.train_mode;
  }
  const settings = await cached(currentTenant(), 'train_mode', 30, async () =>
    (await one(`SELECT train_mode FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`).catch(() => null)) || {});
  return MODES.has(settings?.train_mode) ? settings.train_mode : 'off';
}

/**
 * @param {object} p
 * @param {string} [p.text]      user text (alias: userText)
 * @param {string} [p.userText]
 * @param {string} [p.sessionId]
 * @param {string} [p.contactNumber]
 * @param {string} [p.conversationId]
 * @param {string} [p.customerId]
 * @param {string} [p.requestedScope]
 * @param {object} [p.overrides]   may carry train_mode to force a mode
 * @param {boolean} [p.returnTrace]
 * @param {string} [p.channel]   'studio' | 'sms' | 'playground' | 'eval'
 */
export async function runTurn(p = {}) {
  const userText = String(p.userText ?? p.text ?? '').trim();
  const lockKey = p.contactNumber || p.sessionId || p.conversationId || null;

  const run = async () => {
    const t0 = Date.now();
    const trainMode = p.channel === 'eval'
      ? 'off'
      : await resolveTrainMode({ sessionId: p.sessionId, contactNumber: p.contactNumber, override: p.overrides?.train_mode });
    const args = {
      sessionId: p.sessionId || null,
      contactNumber: p.contactNumber || null,
      conversationId: p.conversationId || null,
      customerId: p.customerId || null,
      userText,
      requestedScope: p.requestedScope || null,
      overrides: {
        ...(p.overrides || {}),
        train_mode: trainMode,
        observe_learning: p.channel !== 'eval' && p.overrides?.observe_learning !== false,
      },
      returnTrace: p.returnTrace !== false,
      channel: p.channel || 'studio',
    };
    // Several requests in one message run one after another (clauses.js), as in the sandbox.
    const requests = p.channel === 'eval' ? [userText] : splitRequests(userText);
    let result = await withCustomTools(() => runRequests(requests,
      (text, sessionId) => engine({ ...args, userText: text, sessionId: sessionId || args.sessionId }),
      { sessionId: args.sessionId }));

    // Guided: hold SMS replies for an operator instead of sending them.
    if (trainMode === 'guided' && p.channel === 'sms' && result?.reply) {
      const draftId = await holdReply({
        result, userText, contactNumber: p.contactNumber, customerId: p.customerId, conversationId: p.conversationId,
      });
      result = {
        ...result,
        held_for_review: true,
        draft_id: draftId,
        draft_reply: result.reply,
        reply: null,
        response: null,
        message: null,
        ai_response: null,
      };
    }

    emitTurnEvent({
      tenant_id: currentTenant(),
      channel: p.channel || 'studio',
      train_mode: trainMode,
      session_id: result?.session?.id || args.sessionId,
      intent: result?.intent || null,
      next_intent: result?.next_intent || null,
      confidence: result?.confidence ?? null,
      awaiting: result?.awaiting || null,
      held: !!result?.held_for_review,
      tools: (result?.tool_runs || []).map((r) => ({ tool: r.tool, ok: r.ok !== false })),
      ok: result?.ok !== false,
      latency_ms: Date.now() - t0,
    }).catch(() => {});
    return { ...result, train_mode: trainMode };
  };

  // Turns for the same contact never overlap: the second waits for the first.
  return lockKey ? withContactLock(`${currentTenant()}:${lockKey}`, run) : run();
}
