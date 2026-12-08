// src/tools/learning.js
// Free-mode meta-tools. They only ever write drafts (proposals and draft
// procedures) tagged with the session that made them; nothing goes live
// until a person approves it. Not mutating, so they need no confirmation,
// and the agent only sees them when Train Mode is Free.
import { q } from '../db.js';
import { recordProposal } from '../learning/proposals.js';
import { createProcedure } from '../memory/store.js';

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
      const intent = String(args.intent_name || '').trim();
      const steps = (Array.isArray(args.steps) ? args.steps.slice(0, 20) : []).flatMap((step) => {
        const instruction = String(step?.instruction || step?.description || (typeof step === 'string' ? step : '')).trim().slice(0, 500);
        return instruction ? [{
          instruction,
          tool: step?.tool || step?.tool_name || null,
          args_map: step?.args_map || {},
          requires: Array.isArray(step?.prerequisites) ? step.prerequisites : [],
        }] : [];
      }).map((step, index) => ({ ...step, no: index + 1 }));
      if (!/^[a-z0-9_]{3,64}$/.test(intent) || !steps.length) {
        return { ok: false, message: 'Provide a valid intent name and at least one procedure step.' };
      }
      const procedure = await createProcedure({ intent, goal: `Draft procedure for ${intent}`, steps }, {
        by: `agent:${session?.id || 'none'}`,
        provenance: { session_id: session?.id || null, source: 'free_mode' },
      });
      return { ok: true, message: 'Saved as a draft procedure for review.', data: { procedure_id: procedure.id } };
    },
  });
}
