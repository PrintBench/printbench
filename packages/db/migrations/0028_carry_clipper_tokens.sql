-- Carries every browser clipper token into api_tokens, so the clipper keeps
-- working through the upgrade with no one re-pairing a browser.
--
-- Lookups are by the SHA-256 of the whole token, and both tables store exactly
-- that, so copying the hash is enough: the extension's existing pb_clip_ token
-- resolves to the copied row. The plaintext was never stored, so the display
-- prefix can only say what kind of token it is.
--
-- The scopes are what the clipper endpoints needed under the old rules: list
-- the libraries that take uploads, and upload or import into one. Expiry is
-- kept as it was.
INSERT INTO "api_tokens" (
	"id", "user_id", "name", "display_prefix", "token_hash", "scopes",
	"created_at", "expires_at", "created_via"
)
SELECT
	"id", "user_id", "label", 'pb_clip_', "token_hash",
	ARRAY['library:read', 'model:upload']::text[],
	"created_at", "expires_at", 'migration:clipper'
FROM "clipper_tokens"
ON CONFLICT ("token_hash") DO NOTHING;
