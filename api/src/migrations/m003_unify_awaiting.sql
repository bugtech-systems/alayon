-- m003_unify_awaiting.sql
-- The retired classic pipeline stored a pending confirmation as 'confirm';
-- the LangChain engine uses 'confirmation'. Rewrite old rows so a customer
-- who was mid-confirmation is not dropped, and only allow the values the
-- engine writes from now on.
UPDATE ai_sessions SET awaiting = 'confirmation' WHERE awaiting = 'confirm';
UPDATE ai_sessions SET awaiting = 'slot'         WHERE awaiting IN ('slots', 'slot_fill', 'ask');
UPDATE ai_sessions SET awaiting = NULL           WHERE awaiting = '';
ALTER TABLE ai_sessions DROP CONSTRAINT IF EXISTS ai_sessions_awaiting_v2;
ALTER TABLE ai_sessions ADD CONSTRAINT ai_sessions_awaiting_v2
  CHECK (awaiting IS NULL OR awaiting IN ('confirmation', 'slot', 'clarify', 'handoff')) NOT VALID;
