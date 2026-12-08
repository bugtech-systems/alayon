-- m008_ai_endpoint.sql
-- A store may point its agent at its own Ollama-compatible AI server (Studio Settings).
-- NULL means the server default (OLLAMA_BASE_URL). The API validates the URL before it
-- is stored (api/src/ai/endpoint.js); the CHECK only bounds what reaches the table.
ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS ai_base_url TEXT;
ALTER TABLE ai_settings DROP CONSTRAINT IF EXISTS ai_settings_ai_base_url_check;
ALTER TABLE ai_settings ADD CONSTRAINT ai_settings_ai_base_url_check
  CHECK (ai_base_url IS NULL OR (length(ai_base_url) <= 300 AND ai_base_url ~ '^https?://'));
