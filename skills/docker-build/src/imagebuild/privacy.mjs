// The generated context enforces defaults on disk as well as in .dockerignore.
// Docker remains responsible for the project's native Dockerfile ignore rules.
import path from 'node:path';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';

const skip = new Set(['node_modules', 'dist', 'build', 'out', 'output', 'coverage', '.cache', '__pycache__', '.venv', 'venv', 'target', '.next', '.nuxt', '.DS_Store']);
const defaults = [
  '.aws', '.ssh', '.gnupg', '.kube', '.docker', '.git-credentials',
  'id_rsa*', 'id_ed25519*', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.ppk',
  '.yarnrc.yml', 'nuget.config', 'auth.json', '.bundle/config',
  'service-account*.json', '.pgpass', '.my.cnf',
];
export const sensitivePatterns = defaults.map((name) => '**/' + name);

// Match one path component without compiling untrusted patterns to a regex.
function matches(pattern, name) {
  if (!pattern.includes('*') && !pattern.includes('?')) return pattern === name;
  let p = 0, n = 0, star = -1, back = 0;
  while (n < name.length) {
    if (pattern[p] === '*') { star = ++p; back = n; }
    else if (pattern[p] === '?' || pattern[p] === name[n]) { p++; n++; }
    else if (star >= 0) { p = star; n = ++back; }
    else return false;
  }
  return p === pattern.length || /^\*+$/.test(pattern.slice(p));
}

// A match on any parent also applies to its children. Keep a set of live
// positions for **, so sequences of wildcards can't trigger backtracking.
function matchesPath(pattern, parts) {
  let positions = new Set([0]);
  for (const part of parts) {
    const next = new Set();
    for (const i of positions) {
      if (pattern[i] === '**') {
        if (i === pattern.length - 1) return true;
        next.add(i);
        positions.add(i + 1);
      }
      else if (pattern[i] && matches(pattern[i], part)) next.add(i + 1);
    }
    if (next.has(pattern.length)) return true;
    if (!next.size) return false;
    positions = next;
  }
  return false;
}

function ignoreRules(text) {
  const rules = [];
  for (const line of (text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('#') || !line.trim()) continue;
    const include = line.trim().startsWith('!');
    const glob = line.trim().replace(/^!\s*/, '').replace(/^\/+|\/+$/g, '');
    if (!glob || glob === '.') continue;
    const parts = glob.split('/');
    // An ambiguous exclusion must never silence a warning. An ambiguous
    // exception cannot opt a credential back into a generated context.
    const unknown = parts.some((p) => !p || p === '..' || p === '.' || /[\[\\]/.test(p) || p !== '**' && p.includes('**'));
    if (!unknown || include) rules.push({ include, parts, unknown });
  }
  return (file, byDefault) => {
    const parts = file.split('/');
    let excluded = byDefault;
    for (const rule of rules) {
      if (rule.unknown) { if (!byDefault) excluded = false; }
      else if (matchesPath(rule.parts, parts)) excluded = !rule.include;
    }
    return excluded;
  };
}

export function classify(relative, own) {
  // Check every component, including a credential directory with an
  // unremarkable child name. The original env/registry exclusions always win.
  const parts = relative.toLowerCase().split('/');
  if (parts.some((p) => /\.env$|^\.env\./.test(p))) return 'env';
  if (parts.some((p) => /^(?:\.m2|\.gradle|\.npmrc|\.pypirc|pip\.conf|pip\.ini|\.netrc|_netrc)$/.test(p))) {
    if (!own) return 'registry';
    return 'credential';
  }
  if (parts.some((p, i) => p === 'config' && parts[i - 1] === '.bundle' || defaults.some((rule) => matches(rule, p)))) return 'credential';
  return parts.some((p) => /\.(pem|key)$/.test(p)) ? 'certificate' : null;
}

async function metadata(file, lookup = stat) {
  try { return await lookup(file, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
const identity = (s) => s && s.ino ? String(s.dev) + ':' + s.ino : null;
const displayPath = (value) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '?').slice(0, 200);

export async function contextPrivacy(root, own, options = {}) {
  const { envFile, secretFiles = [], excludeDirs = [], privacyStrict, allowSensitive, signal } = options;
  const protectedIds = new Set();
  for (const file of [envFile, ...secretFiles].filter(Boolean)) {
    const info = await metadata(file);
    if (!info?.isFile() || !identity(info)) throw new Error(file === envFile ? 'env 文件不存在或不是文件，或无法确认其身份' : '无法核对构建凭据文件，已停止构建');
    protectedIds.add(identity(info));
  }

  const ignore = path.join(root, '.dockerignore');
  const original = path.join(root, 'Dockerfile');
  const configs = own ? [ignore, original, original + '.dockerignore'] : [ignore];
  for (const file of configs) {
    const info = await metadata(file, lstat);
    if (!info) continue;
    if (protectedIds.has(identity(info))) throw new Error('运行时 env 文件或构建凭据与 Dockerfile 或 .dockerignore 冲突，请分开存放');
    // Reading a linked ignore file could copy a credential into the merged text.
    if (file !== original && (!info.isFile() || info.nlink > 1n)) throw new Error('.dockerignore 必须为独立普通文件，不能与凭据文件冲突');
  }
  const readIgnore = (file) => readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const userIgnore = await readIgnore(ignore);
  const rules = ignoreRules(own ? await readIgnore(original + '.dockerignore') ?? userIgnore : userIgnore);
  const skipped = new Set(excludeDirs);
  const skipPath = (file, name) => skipped.has(file) || name === '.git' || (!own && skip.has(name));
  const physical = (category, excluded) => category === 'env' || !own && excluded;
  const isExcluded = (file, category) => category === 'env' || category === 'registry' || rules(file, !own && category === 'credential');
  const restoredParents = new Set();
  const safe = [], risky = [];
  let removed = 0, exposed = 0, visited = 0, truncated = false;
  const record = (file, category, excluded) => {
    if (excluded) removed++; else exposed++;
    const list = excluded ? safe : risky;
    if (list.length < 40) list.push({ path: displayPath(file), category, excluded });
  };

  // An ordinary file can share bytes with a credential in a skipped directory
  // or outside this project. Dirent lacks nlink, so batch just the regular
  // files, then resolve aliases once all protected identities are known.
  const links = new Map(), pending = [];
  const checkLinks = async () => {
    const names = pending.splice(0);
    const infos = await Promise.all(names.map((file) => metadata(path.join(root, file), lstat)));
    for (const [i, info] of infos.entries()) {
      if (!info?.isFile() || info.nlink <= 1n) continue;
      const id = identity(info) || Symbol();
      if (!links.has(id)) links.set(id, { file: names[i], category: 'hardlink' });
    }
  };
  const visit = async (dir, depth) => {
    if (depth > 128) { truncated = true; return; }
    const entries = await readdir(path.join(root, dir), { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (++visited > 100_000) { truncated = true; return; }
      const file = dir ? dir + '/' + entry.name : entry.name;
      if (skipPath(file, entry.name)) continue;
      if (entry.isDirectory()) {
        await visit(file, depth + 1);
        continue;
      }
      const category = classify(file, own);
      if (!category) {
        if (entry.isFile() && pending.push(file) >= 64) await checkLinks();
        continue;
      }
      const info = await metadata(path.join(root, file));
      const id = identity(info);
      if (protectedIds.has(id)) continue;
      let excluded = isExcluded(file, category);
      // A native ignore rule covers a name, not its potential hard-link aliases.
      if (own && category !== 'env' && info?.nlink > 1n) excluded = false;
      if (physical(category, excluded) && id) protectedIds.add(id);
      if (!excluded && !own) {
        for (let p = path.posix.dirname(file); p !== '.'; p = path.posix.dirname(p)) restoredParents.add(p);
      }
      if (!excluded && info?.nlink > 1n && id) links.set(id, { file, category });
      else record(file, category, excluded);
    }
  };
  await visit('', 0);
  await checkLinks();
  for (const [id, { file, category }] of links) {
    if (!protectedIds.has(id)) record(file, category, false);
  }
  const isProtected = async (file) => protectedIds.size > 0 && protectedIds.has(identity(await metadata(file)));
  for (const file of configs) {
    if (await isProtected(file)) throw new Error('敏感文件与 Dockerfile 或 .dockerignore 冲突，请分开存放');
  }

  const notes = [], blockers = [];
  if (removed && !own) notes.push('已默认排除或按项目规则排除敏感文件 ' + removed + ' 项。');
  const warning = (message) => {
    if (privacyStrict) blockers.push('--privacy-strict ' + message);
    else if (!allowSensitive) notes.push('隐私警告：' + message);
  };
  if (exposed) {
    const examples = risky.slice(0, 6).map((item) => item.path).join('、') + (exposed > 6 ? ' 等' : '');
    const note = risky.some((item) => item.category === 'hardlink') ? '发现来源未确认的硬链接，请核对文件身份。' : '';
    warning(`有 ${exposed} 个敏感文件可能进入构建上下文（${examples}），请核对项目忽略规则。` + note);
  }
  if (truncated) warning('敏感文件预检达到数量或深度上限，未检查全部路径。');
  const result = { sensitiveFiles: [...risky, ...safe].slice(0, 40), notes, blockers };

  const accept = async (src, file) => {
    signal?.throwIfAborted();
    if (skipPath(file, path.basename(src))) return false;
    const category = classify(file, own);
    const excluded = category && isExcluded(file, category);
    if (physical(category, excluded) && !(restoredParents.has(file) && (await lstat(src)).isDirectory())) return false;
    // Check again at staging, including links created since the preflight.
    const info = privacyStrict || protectedIds.size ? await metadata(src) : null;
    if (protectedIds.has(identity(info))) return false;
    if (privacyStrict && info?.isFile() && info.nlink > 1n && (await lstat(src)).isFile()) {
      throw new Error('--privacy-strict 发现来源未确认的硬链接，已停止复制');
    }
    if (privacyStrict && category && !excluded && !(await lstat(src)).isDirectory()) {
      throw new Error('--privacy-strict 发现敏感文件，已停止复制');
    }
    return true;
  };
  return { result, accept, userIgnore };
}

/** Inspect names and file identities only. Read ignore rules, never candidate contents. */
export async function inspectPrivacy(sourceDir, plan, options = {}) {
  const root = path.join(sourceDir, plan.stackRoot || '');
  const { result } = await contextPrivacy(root, Boolean(plan.hasDockerfile), { ...options, excludeDirs: plan.excludeDirs });
  return result;
}
