// src/tools/learning.js
// Free-mode meta-tools. They only ever write drafts (proposals and draft
// procedures) tagged with the session that made them; nothing goes live
// until a person approves it. Not mutating, so they need no confirmation,
// and the agent only sees them when Train Mode is Free.
import { q, newId, nowMs } from '../db.js';
import { recordProposal } from '../learning/proposals.js';

export const LEARNING_TOOLS = ['learn.intent_search', 'learn.intent_propose', 'learn.procedure_draft'];

export default function learningTools({ register }) {
  register({
    name: 'learn.intent_search',
    description: 'Search existing intents by name or description before proposing a new one.',
    args: { query: 'string' },
    learning: true,
    handler: async ({ args }) => {
      const rows = await q(
        `SELECT name, description, scope FROM ai_intents
          WHERE deleted_at IS NULL AND is_active AND (name ILIKE $1 OR description ILIKE $1) LIMIT 10`,
        [`%${String(args.query || '').slice(0, 80)}%`]);
      return { ok: true, data: rows };
    },
  });

  register({
    name: 'learn.intent_propose',
    description: 'Propose a NEW intent when no existing intent fits the customer message. Creates a draft for human review only.',
    args: { name: 'string', description: 'string', reason: 'string' },
    learning: true,
    handler: async ({ args, session }) => {
      const userText = session?.last_user_text || session?.slots?.__last_user_text || args.example || args.reason || '';
      const id = await recordProposal({
        utterance: String(args.example || userText || args.description || '').slice(0, 500) || '(no text)',
        sessionId: session?.id || null,
        contactNumber: session?.contact_number || null,
        source: 'free_mode',
        suggestedName: String(args.name || '').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 64) || null,
        suggested: { description: args.description || null, reason: args.reason || null, examples: args.examples || [] },
      });
      return { ok: true, message: 'Saved as a draft for review.', data: { proposal_id: id } };
    },
  });

  register({
    name: 'learn.procedure_draft',
    description: 'Draft the ordered steps (tools and the slots each needs) for an intent. Saved as a draft for human review.',
    args: { intent_name: 'string', steps: 'array' },
    learning: true,
    handler: async ({ args, session }) => {
      const id = newId('proc');
      const t = nowMs();
      const steps = Array.isArray(args.steps) ? args.steps.slice(0, 20) : [];
      await q(
        `INSERT INTO ai_procedures (id, intent_name, version, status, backbone, created_by, provenance, created_at, updated_at)
         VALUES ($1,$2,1,'draft',$3,$4,$5,$6,$6)`,
        [id, String(args.intent_name || 'unknown').slice(0, 64), JSON.stringify(steps.map((s, i) => ({ milestone: i + 1, description: s?.description || String(s) }))),
          `agent:${session?.id || 'none'}`, JSON.stringify({ session_id: session?.id || null, source: 'free_mode' }), t]);
      for (const [i, s] of steps.entries()) {
        await q(
          `INSERT INTO ai_procedure_steps (id, procedure_id, step_no, description, tool_name, args_map, prerequisites, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [newId('pst'), id, i + 1, s?.description || String(s), s?.tool || s?.tool_name || null,
            JSON.stringify(s?.args_map || {}), JSON.stringify(s?.prerequisites || []), t]);
      }
      return { ok: true, message: 'Saved as a draft procedure for review.', data: { procedure_id: id } };
    },
  });
}
