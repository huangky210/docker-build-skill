// Sanitize untrusted diagnostic text before truncating it or sending it to a UI.
// These patterns supplement known runtime values. They cannot identify every secret.
const pemStart = /-----BEGIN (?:[\w-]+ )*PRIVATE KEY-----/;
const pemEnd = /-----END (?:[\w-]+ )*PRIVATE KEY-----/;
const mask = '[REDACTED]';

export function redactSecrets(text) {
  return String(text)
    .replace(/-----BEGIN (?:[\w-]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[\w-]+ )*PRIVATE KEY-----|$)/g, mask)
    .replace(/(\b[a-z][\w+.-]{0,40}:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/(\b(?:proxy-)?authorization\s*:\s*(?:bearer|basic)\s+)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/(\bX-(?:Auth-Token|API-Key)\s*:\s*)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/("(?:[\w.-]{0,64}[_-])?(?:token|password|passwd|pwd|secret|key|apikey|api_key)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[REDACTED]"')
    .replace(/((?:[?&;]|\b)(?:[\w.-]{0,64}[_-])?(?:token|password|passwd|pwd|secret|key|apikey|access_token|api_key)\s*=\s*)(?:\\"[^\n]*?(?:\\"|$)|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^&#;\s"',]+)/gi, '$1[REDACTED]');
}

// Each stream has its own state. Never expose a partial line across chunks,
// even if stdout and stderr are interleaved or the PEM header left the tail.
export function collectLines(emit, redact = redactSecrets) {
  let buffer = '', privateKey = false, overflow = false;
  function line(raw) {
    if (privateKey) {
      if (!pemEnd.test(raw)) return;
      privateKey = false;
      raw = raw.slice(raw.search(pemEnd) + raw.match(pemEnd)[0].length);
    }
    const last = raw.lastIndexOf('-----BEGIN ');
    if (last >= 0 && pemStart.test(raw.slice(last)) && !pemEnd.test(raw.slice(last))) privateKey = true;
    emit(redact(raw));
  }
  return (chunk, final = false) => {
    const parts = String(chunk).split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (!overflow) buffer += parts[i];
      if (buffer.length > 256 * 1024) {
        overflow = true;
        if (pemStart.test(buffer)) privateKey = true;
        buffer = '';
      }
      if (i === parts.length - 1 && !final) break;
      if (overflow) emit('[REDACTED] (oversized line)\n');
      else if (buffer || !final) line(buffer + (final ? '' : '\n'));
      buffer = '';
      overflow = false;
    }
  };
}

// Never mutate data used for command execution, tag verification or file IO.
// Exact env values can be as short as "1". Apply those substitutions only
// to diagnostics, never to IDs, hashes, statuses, service names or paths.
const diagnostics = new Set(['error', 'detail', 'notes', 'nextSteps', 'buildLogTail', 'containerLogTail',
  'tail', 'command', 'dockerfile', 'missingEnv', 'blockers']);
export function redactPayload(value, redact = redactSecrets, diagnostic = false) {
  if (typeof value === 'string') return diagnostic ? redact(value) : redactSecrets(value);
  if (Array.isArray(value)) return value.map((entry) => redactPayload(entry, redact, diagnostic));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactPayload(entry, redact, diagnostic || diagnostics.has(key))]));
  }
  return value;
}
