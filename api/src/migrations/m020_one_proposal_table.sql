-- One Proposal table (CONTEXT.md, Proposal). A Suggestion was a Proposal whose origin is a person,
-- so ai_training_suggestions moves into ai_intent_proposals:
--   origin   person | agent | template   who raised it
--   kind     phrasing | example | intent | reply   what it would change
--   pick     for a person's pick on one reply: intent_example | preferred_reply | reply_correction
-- The old table is renamed, not dropped, so nothing is lost.
ALTER TABLE ai_intent_proposals
  ADD COLUMN IF NOT EXISTS origin text,
  ADD COLUMN IF NOT EXISTS kind text,
  ADD COLUMN IF NOT EXISTS pick text,
  ADD COLUMN IF NOT EXISTS from_intent text,
  ADD COLUMN IF NOT EXISTS prev_intent text,
  ADD COLUMN IF NOT EXISTS scope text,
  ADD COLUMN IF NOT EXISTS dialect text,
  ADD COLUMN IF NOT EXISTS response_text text,
  ADD COLUMN IF NOT EXISTS original_reply text,
  ADD COLUMN IF NOT EXISTS rejected_texts jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS memory_used jsonb,
  ADD COLUMN IF NOT EXISTS note text,
  ADD COLUMN IF NOT EXISTS created_by text,
  ADD COLUMN IF NOT EXISTS result jsonb;

UPDATE ai_intent_proposals
   SET origin = CASE WHEN source IN ('operator', 'chat_rating', 'suggestion') THEN 'person'
                     WHEN source = 'template' THEN 'template' ELSE 'agent' END
 WHERE origin IS NULL;
UPDATE ai_intent_proposals SET kind = 'intent' WHERE kind IS NULL;

ALTER TABLE ai_intent_proposals ALTER COLUMN origin SET DEFAULT 'agent';
ALTER TABLE ai_intent_proposals ALTER COLUMN origin SET NOT NULL;
ALTER TABLE ai_intent_proposals ALTER COLUMN kind SET DEFAULT 'intent';
ALTER TABLE ai_intent_proposals ALTER COLUMN kind SET NOT NULL;
ALTER TABLE ai_intent_proposals DROP CONSTRAINT IF EXISTS ai_intent_proposals_origin_check;
ALTER TABLE ai_intent_proposals ADD CONSTRAINT ai_intent_proposals_origin_check CHECK (origin IN ('person', 'agent', 'template'));
ALTER TABLE ai_intent_proposals DROP CONSTRAINT IF EXISTS ai_intent_proposals_kind_check;
ALTER TABLE ai_intent_proposals ADD CONSTRAINT ai_intent_proposals_kind_check CHECK (kind IN ('phrasing', 'example', 'intent', 'reply'));
ALTER TABLE ai_intent_proposals DROP CONSTRAINT IF EXISTS ai_intent_proposals_pick_check;
ALTER TABLE ai_intent_proposals ADD CONSTRAINT ai_intent_proposals_pick_check
  CHECK (pick IS NULL OR pick IN ('intent_example', 'preferred_reply', 'reply_correction'));

DO $$ BEGIN
  IF to_regclass('public.ai_training_suggestions') IS NOT NULL THEN
    INSERT INTO ai_intent_proposals
      (id, tenant_id, status, source, origin, kind, pick, utterance, session_id, message_id, intent_name,
       from_intent, prev_intent, scope, dialect, response_text, original_reply, rejected_texts, memory_used,
       note, created_by, reviewer, review_note, result, created_at, updated_at)
    SELECT id, tenant_id, status, 'suggestion', 'person',
           CASE WHEN kind = 'intent_example' THEN 'phrasing' ELSE 'reply' END, kind,
           utterance, session_id, message_id, intent, from_intent, prev_intent, scope, dialect, response_text,
           original_reply, rejected_texts, memory_used, note, created_by, reviewer, review_note, result,
           created_at, updated_at
      FROM ai_training_suggestions
    ON CONFLICT (id) DO NOTHING;
    ALTER TABLE ai_training_suggestions RENAME TO ai_training_suggestions_m020;
  END IF;
END $$;

-- One pending pick per reply and pick kind: a second pick replaces the first.
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_intent_proposals_pending_pick
  ON ai_intent_proposals (tenant_id, message_id, pick)
  WHERE status = 'pending' AND message_id IS NOT NULL AND pick IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_intent_proposals_kind ON ai_intent_proposals (tenant_id, kind, status, created_at DESC);
