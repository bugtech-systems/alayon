// src/langchain/turnPolicy.js
// Turn policy: what one Turn may do, settled once from the Store's Learning mode, the Channel and
// the Turn's overrides. Stages read the policy; they never read the raw modes.
//
//   Learning mode (CONTEXT.md)  off | guided | free: whether the Store's conversations raise Proposals.
//   Answer mode                 strict | open: how freely the agent may answer this Turn.
//   Channel                     customer Channels use live Intents only; test Channels (Playground,
//                               Simulate, replays) may also use draft Intents when Learning mode is
//                               Guided or Free.
//
// AI modes are the Playground and Simulate presets: a name for a set of overrides.
import { cached } from '../runtime/cache.js';
import { currentTenant, one } from '../db.js';

export const LEARNING_MODES = ['off', 'guided', 'free'];
export const TEST_CHANNELS = Object.freeze(['playground', 'simulation', 'eval', 'scenario']);

/** The AI modes a test Turn can run in. Explicit overrides sent with the Turn win over these. */
export const AI_MODES = Object.freeze({
  strict: { train_mode: 'off', strict_grounding: true, observe_learning: false, temperature: 0 },
  open: { train_mode: 'off', observe_learning: false },
  training: { train_mode: 'free', temperature: 0.7 },
});

/** Overrides with their AI mode (overrides.ai_mode) expanded under any explicit keys. Pure. */
export function expandAiMode(overrides = {}) {
  const preset = AI_MODES[overrides?.ai_mode];
  return preset ? { ...preset, ...overrides } : { ...(overrides || {}) };
}

/**
 * The Learning mode for a Turn: the Turn's own override, else the session's, else the Store's.
 */
export async function resolveLearningMode({ sessionId, contactNumber, override } = {}) {
  if (LEARNING_MODES.includes(override)) return override;
  if (sessionId || contactNumber) {
    const s = await one(
      `SELECT train_mode FROM ai_sessions
        WHERE deleted_at IS NULL AND ${sessionId ? 'id = $1' : 'contact_number = $1'}
        ORDER BY updated_at DESC LIMIT 1`, [sessionId || contactNumber]).catch(() => null);
    if (LEARNING_MODES.includes(s?.train_mode)) return s.train_mode;
  }
  const settings = await cached(currentTenant(), 'train_mode', 30, async () =>
    (await one(`SELECT train_mode FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`).catch(() => null)) || {});
  return LEARNING_MODES.includes(settings?.train_mode) ? settings.train_mode : 'off';
}

/**
 * What this Turn may do. Pure: every input is given.
 *
 * @param {object} p
 * @param {string} p.channel          the Turn's Channel ('sms', 'chat', 'studio', 'playground', ...)
 * @param {string} p.learning         the resolved Learning mode
 * @param {object} [p.overrides]      the Turn's overrides, AI mode already expanded
 * @returns {{
 *   channel: string, test: boolean, learning: 'off'|'guided'|'free', grounding: 'strict'|'open',
 *   intentStatuses: string[], mayPropose: boolean, draftProposals: boolean, learningTools: boolean,
 *   holdReply: boolean, tryDrafts: boolean, candidate: string|null, label: 'strict'|'open'|'guided'|'training'
 * }}
 */
export function turnPolicy({ channel = 'studio', learning = 'off', overrides = {} } = {}) {
  const eval_ = channel === 'eval';
  const mode = eval_ ? 'off' : (LEARNING_MODES.includes(learning) ? learning : 'off');
  const test = TEST_CHANNELS.includes(channel);
  const grounding = overrides.strict_grounding === true ? 'strict' : 'open';
  const mayPropose = !eval_ && overrides.observe_learning !== false;
  return {
    channel,
    test,
    learning: mode,
    grounding,
    // Customers only ever meet live Intents. A test may try drafts while the Store is learning,
    // or when a Trainer picks one to rerun a Turn with.
    intentStatuses: test && !eval_ && (mode !== 'off' || Boolean(overrides.force_intent)) ? ['active', 'draft'] : ['active'],
    // A low-confidence Turn is kept as a Proposal for Review.
    mayPropose,
    // Guided and Free also draft the Proposal's Intent, Procedure and template after the reply.
    draftProposals: mayPropose && mode !== 'off',
    // Free: the agent may search and draft Intents itself (drafts only).
    learningTools: mode === 'free' && overrides.skip_tools !== true,
    // Guided: a reply on SMS waits for a person to release it (a Held reply).
    holdReply: mode === 'guided' && channel === 'sms',
    // Free on a test Channel: an Intent drafted this Turn may be tried in the same conversation.
    tryDrafts: test && !eval_ && mode === 'free',
    // An approval check (eval) tests one changed Intent before it goes live.
    candidate: eval_ && overrides.candidate_intent ? String(overrides.candidate_intent) : null,
    label: grounding === 'strict' ? 'strict' : mode === 'guided' ? 'guided' : mode === 'free' ? 'training' : 'open',
  };
}

/** The Turn's policy, settled from its overrides when a stage is run on its own (tests). */
export function policyOf(state) {
  if (!state.policy) {
    state.policy = turnPolicy({ channel: state.channel || 'studio', learning: state.overrides?.train_mode, overrides: state.overrides || {} });
  }
  return state.policy;
}
