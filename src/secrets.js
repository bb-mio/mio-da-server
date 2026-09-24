// Secret redaction for anything that leaves this box for a third-party model (the
// Codex reviewer). The evidence transcript is raw tool output from a DA run, and those
// runs handle bearer tokens, Slack/HubSpot/GitHub keys, Nova session cookies and the
// odd .env line. Redact before sending, never after.
//
// Deliberately over-eager: a false positive only blurs a line of evidence, a false
// negative ships a credential to another vendor.

const PATTERNS = [
  [/Bearer\s+[^\s"'`]+/gi, "Bearer ***"],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***jwt***"],
  [/eyJ[A-Za-z0-9_.-]{20,}/g, "***jwt***"],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g, "sk-***"],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/g, "xox-***"],
  [/\bxapp-[A-Za-z0-9-]{8,}/g, "xapp-***"],
  [/\bpat-na\d-[A-Za-z0-9-]{8,}/g, "pat-***"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "gh_***"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "github_pat_***"],
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{8,}/g, "stripe_***"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA***"],
  // Cookie / session material (Nova, hub sessions, XSRF).
  [/((?:set-)?cookie)\s*:\s*[^\n]+/gi, "$1: ***"],
  [/\b(laravel_session|XSRF-TOKEN|remember_web_[A-Za-z0-9_]+|nova_session)=[^;\s"']+/gi, "$1=***"],
  // key=value / "key": "value" for secret-looking names.
  // `pass` alone matters: the DA's own .env uses NOVA_PASS alongside *_PASSWORD.
  [/\b([A-Za-z0-9_]*(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|client_secret|totp|cookie|session)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, "$1$2***"],
];

function redactSecrets(text) {
  let s = String(text == null ? "" : text);
  for (const [re, rep] of PATTERNS) s = s.replace(re, rep);
  return s;
}

module.exports = { redactSecrets };
