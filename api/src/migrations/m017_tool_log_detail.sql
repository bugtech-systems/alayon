-- m017: the Tool log keeps every tool call in detail: which session (turn) called it, what kind of
-- tool it is, the tool's message, its output data and the steps it ran (POS requests, SQL, HTTP).
-- Input stays in args. Agent calls are logged too (channel 'agent'), Studio tests as 'studio'.

ALTER TABLE ai_tool_audit ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE ai_tool_audit ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE ai_tool_audit ADD COLUMN IF NOT EXISTS message TEXT;
ALTER TABLE ai_tool_audit ADD COLUMN IF NOT EXISTS result JSONB;
ALTER TABLE ai_tool_audit ADD COLUMN IF NOT EXISTS steps JSONB;

CREATE INDEX IF NOT EXISTS idx_ai_tool_audit_session ON ai_tool_audit (session_id, created_at) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_tool_audit_tool_time ON ai_tool_audit (tenant_id, tool, created_at DESC);
