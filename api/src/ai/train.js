import { upsertTraining as upsertCanonical } from '../langchain/retrieve.js';

const ALLOWED_KINDS = new Set(['example','promoted','rag','faq','knowledge','feedback','intent']);

export async function upsertTraining({
  id = null, dialect = 'any',
  kind = 'example', intent = null, scope = 'general',
  user_text, response_text = null, context_text = null,
  prev_intent = null, current_intent = null, next_intent = null,
  rag_prefix = null, source = 'manual', quality = 1,
}) {
  if (!ALLOWED_KINDS.has(kind)) throw new Error(`invalid kind: ${kind}`);
  if (!user_text) throw new Error('user_text required');

  const rowId = await upsertCanonical({
    id,
    intent,
    scope,
    kind,
    dialect,
    userText: user_text,
    responseText: response_text,
    contextText: context_text,
    prevIntent: prev_intent,
    currentIntent: current_intent,
    nextIntent: next_intent,
    source,
    quality,
  });
  return { id: rowId, updated: Boolean(id) };
}
