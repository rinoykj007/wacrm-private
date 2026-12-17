-- ============================================================
-- 042_ai_provider_openrouter.sql
--
-- Allow 'openrouter' as an AI provider (OpenAI-compatible gateway,
-- one key for many models). Widens the provider CHECK on:
--   ai_configs    (029_ai_reply.sql)
--   ai_usage_log  (033_ai_reply_polish.sql)
--
-- Idempotent — safe to run more than once. Existing rows are untouched.
-- ============================================================

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_provider_check;
ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'openrouter'));

ALTER TABLE ai_usage_log
  DROP CONSTRAINT IF EXISTS ai_usage_log_provider_check;
ALTER TABLE ai_usage_log
  ADD CONSTRAINT ai_usage_log_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'openrouter'));
