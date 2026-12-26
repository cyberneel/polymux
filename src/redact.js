// Best-effort scrub of likely secrets before transcript text leaves the server or is indexed for search.
export function redact(s) {
  if (!s) return s;
  return String(s)
    .replace(/-----BEGIN[\s\S]{0,80}?PRIVATE KEY-----[\s\S]*?-----END[\s\S]{0,80}?-----/g, '[REDACTED KEY BLOCK]')
    .replace(/\bsk-(?:ant-|proj-|svcacct-|admin-)[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\b[prs]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/\bxox[baprse]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\b(?:AIza|ya29\.|GOCSPX-)[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED JWT]')
    .replace(/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/-]{16,}=*/g, '$1$2[REDACTED]')
    // https://user:password@host
    .replace(/(:\/\/[^\s:/@]{1,100}:)[^\s@/]{1,200}@/g, '$1[REDACTED]@')
    // KEY=VALUE, or "key": "value", where the key name looks secret
    .replace(/\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)[A-Za-z0-9_]*)(["']?\s*[:=]\s*)["']?[^\s"']{6,}/gi, '$1$2[REDACTED]')
    // "the password is hunter22": only a word with a digit in it, or prose would go too
    .replace(/\b(password|passwd|passphrase|passcode)(\s+(?:is|was|to)\s+)["'`]?(?=[^\s"'`]*\d)[^\s"'`]{6,}/gi, '$1$2[REDACTED]')
    // long hex blobs (hashes/keys)
    .replace(/\b[A-Fa-f0-9]{40,}\b/g, '[REDACTED]');
}
