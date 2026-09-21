// claudeAuthEnv — decide how a spawned `claude` authenticates.
//
// Precedence: a long-lived setup-token in CLAUDE_CODE_OAUTH_TOKEN (the PRIMARY
// account's token, minted via `claude setup-token`) is PREFERRED. It bypasses the
// login keychain (unreachable in a launchd daemon) AND has no refresh token to
// rotate, so it can't hit the refresh-token-reuse "401 OAuth access token has been
// revoked" that the config-dir file credential suffers when several spawns refresh
// the same rotating token at once (the daily-revoke bug, diagnosed 2026-09-21).
//
// But that env token OVERRIDES config-dir auth, which would pin EVERY spawn to the
// primary account and defeat primary/backup failover. So strip it when:
//   - this spawn targets a NON-primary account (a backup or engineer config dir that
//     differs from MIOVA_CLAUDE_CONFIG_DIR), so failover / account isolation works; or
//   - it is unset/empty — fall back to the config-dir file credential (prior behavior).
//
// `env` is mutated in place and returned. `configDir` is the CLAUDE_CONFIG_DIR this
// particular spawn will use (undefined = the process default / primary).
module.exports = function claudeAuthEnv(env, { configDir } = {}) {
  const primaryDir = process.env.MIOVA_CLAUDE_CONFIG_DIR || "";
  const tok = env.CLAUDE_CODE_OAUTH_TOKEN;
  const isPrimary = !configDir || (!!primaryDir && configDir === primaryDir);
  if (!isPrimary || !tok || !String(tok).trim()) delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return env;
};
