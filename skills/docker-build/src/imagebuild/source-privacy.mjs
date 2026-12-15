// Independent source inspection. Build context rules must not hide a credential
// in an ignored file. Do not load application config or execute project tools.
import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { classify as classifySensitivePath } from './privacy.mjs';

const skippedDirs = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__']);
const maxFile = 2 * 1024 * 1024;
const maxTotal = 256 * 1024 * 1024;
const maxEntries = 50_000, maxDepth = 64, maxFindings = 1000;

const privateKey = /-----BEGIN (?:[A-Z0-9-]{1,24} ){0,3}PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:/;
const token = /\b(?!AKIAIOSFODNN7EXAMPLE\b)(?:gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|npm_\w{24,}|pypi-[\w-]{32,}|xox[baprs]-[\w-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|AIza[\w-]{35}|sk-[\w-]{18,}|sk_live_[a-zA-Z0-9]{12,})/;
const url = /\b[a-z][\w+.-]{0,40}:\/\/[^\s:/@"'\x60]{0,255}:([^\s/@"'\x60]{1,512})@/gi;
// Capture literal values only to discard common placeholders. Never return a
// match, key name, URI, snippet, matched value, or third-party error message.
const assignment = /(?:^|[^a-z0-9])(?:api[-_]?key|(?:client[-_]?)?secret(?:[-_]?(?:access[-_]?)?key)?|(?:(?:access|auth|api|refresh)[-_]?)?token|password|passwd|pwd|authorization)["'\x60]?\s*(?::\s*str(?:ing)?\s*=|=(?!=)>?|:=?)\s*(?:(?:bearer|basic)\s+)?(?:"([^"]{1,512})"|'([^']{1,512})'|\x60([^\x60]{1,512})\x60|([^\s"',;#[\]{}&()<>\x60]{1,512}))/gi;

function literal(input) {
  const value = input.replace(/^(?:bearer|basic)\s+/i, '').trim();
  return value.length >= 4 &&
    !/^(?:[$<{%]|\[REDACTED\]|(?:process\.env|import\.meta\.env|os\.getenv|os\.environ|System\.getenv|config|secrets|env)[.([])/i.test(value) &&
    !/^(?:null|none|false|true|undefined|bearer|basic|example|placeholder|redacted|change[-_]?me|replace[-_]?me|replace[-_]with[-_].*|your[-_].*|[*x.]+)$/i.test(value);
}

// One finding per matching line. Prefer the most specific rule.
function detect(line, code = false) {
  if (privateKey.test(line)) return 'private-key';
  if (token.test(line)) return 'token-format';
  for (const match of line.matchAll(url)) {
    if (literal(match[1])) return 'url-credential';
  }
  for (const match of line.matchAll(assignment)) {
    // Avoid treating the two branches of a ternary, variable references or
    // calls as string literals. Bare assignments still count in config files.
    if (/\?\s*$/.test(line.slice(Math.max(0, match.index - 16), match.index))) continue;
    if (match[4] && code && !/\b(?:bearer|basic)\s+/i.test(match[0]) &&
        (/^[a-z_][\w.]*$/i.test(match[4]) || match[4].startsWith('/') || line[match.index + match[0].length] === '(')) continue;
    if (literal(match[1] || match[2] || match[3] || match[4])) return 'hardcoded-credential';
  }
}

function display(relative) {
  return relative.split('/').map((p) => detect(p) ? '[REDACTED]' : p)
    .join('/').replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '?').slice(0, 240);
}

// Open only an independent regular file, confirm its identity on the handle,
// and cap actual bytes read even if it grows while being inspected.
async function readText(file, info, buffer, coverage) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || current.nlink !== 1n || current.dev !== info.dev || current.ino !== info.ino ||
        await realpath(file) !== file) throw new Error('文件身份已变更');
    let size = 0;
    const limit = Number(info.size) + 1;
    while (size < limit) {
      const { bytesRead } = await handle.read(buffer, size, limit - size, size);
      if (!bytesRead) break;
      size += bytesRead;
      coverage.bytes += bytesRead;
    }
    if (size !== limit - 1) throw new Error('文件大小已变更');
    const bytes = buffer.subarray(0, size);
    if (size >= 2 && size % 2 === 0) {
      const bom = bytes.readUInt16LE();
      if (bom === 0xfffe) bytes.swap16();
      if (bom === 0xfeff || bom === 0xfffe) return bytes.toString('utf16le');
    }
    if (bytes.includes(0)) return null;
    return bytes.toString('utf8');
  } finally {
    await handle.close();
  }
}

export async function inspectSourcePrivacy(root, { signal } = {}) {
  signal?.throwIfAborted();
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error();
    root = await realpath(root);
  } catch {
    throw new Error('请提供可读取的源码目录');
  }

  const findings = [];
  const skipped = { directories: 0, links: 0, special: 0, binary: 0, oversized: 0, unreadable: 0 };
  const coverage = { files: 0, scanned: 0, bytes: 0, skipped, truncated: false, partial: false };
  const buffer = Buffer.alloc(maxFile + 1);
  let entries = 0;
  const record = (finding) => {
    findings.push(finding);
    if (findings.length >= maxFindings) coverage.truncated = true;
  };

  async function visit(dir, depth) {
    const directory = path.join(root, dir);
    if (await realpath(directory) !== directory) throw new Error('目录已变更');
    for await (const entry of await opendir(directory)) {
      signal?.throwIfAborted();
      if (++entries > maxEntries) coverage.truncated = true;
      if (coverage.truncated) break;
      const relative = dir ? dir + '/' + entry.name : entry.name;
      const file = path.join(root, relative);
      try {
        const info = await lstat(file, { bigint: true });
        if (info.isDirectory()) {
          if (skippedDirs.has(entry.name.toLowerCase())) skipped.directories++;
          else if (depth >= maxDepth) coverage.truncated = true;
          else await visit(relative, depth + 1);
          continue;
        }

        coverage.files++;
        const linked = info.isSymbolicLink() || (info.isFile() && info.nlink !== 1n);
        const nameRule = classifySensitivePath(relative, false) || (linked && info.isFile() ? 'hardlink' : null);
        if (nameRule) record({ kind: 'sensitive-file', target: display(relative), severity: 'MEDIUM', rule: nameRule });
        if (coverage.truncated) break;
        if (linked) { skipped.links++; continue; }
        if (!info.isFile()) { skipped.special++; continue; }
        if (info.size > maxFile) { skipped.oversized++; continue; }
        if (coverage.bytes + Number(info.size) > maxTotal) { coverage.truncated = true; break; }
        const text = await readText(file, info, buffer, coverage);
        if (text === null) { skipped.binary++; continue; }
        coverage.scanned++;
        const code = /\.(?:[cm]?[jt]sx?|py|go|java|kt|cs|rs|rb|php)$/i.test(entry.name);
        let line = 1;
        for (const part of text.matchAll(/[^\r\n]+|\r\n?|\n/g)) {
          if (part[0][0] === '\r' || part[0][0] === '\n') { line++; continue; }
          const rule = detect(part[0], code);
          if (!rule) continue;
          const severity = rule === 'private-key' || rule === 'token-format' ? 'CRITICAL' : 'HIGH';
          record({ kind: 'secret', target: display(relative), rule, severity, line });
          if (coverage.truncated) break;
        }
      } catch {
        signal?.throwIfAborted();
        skipped.unreadable++;
      }
    }
  }

  try { await visit('', 0); }
  catch {
    signal?.throwIfAborted();
    throw new Error('无法读取源码目录');
  }
  signal?.throwIfAborted();
  coverage.partial = !coverage.scanned || coverage.truncated || Boolean(skipped.links || skipped.special || skipped.oversized || skipped.unreadable);
  return { findings, coverage };
}

export { display as displaySourcePath };
