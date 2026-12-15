// Small filesystem/hash helpers shared by every stage. No scenario knowledge.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

export const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/** Streaming sha256 for large inputs (PDFs, design files, image tars). */
export function hashFileStream(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    import('node:fs').then(({ createReadStream }) => {
      const stream = createReadStream(file);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(hash.digest('hex')));
    }, reject);
  });
}

export async function hashFile(file) {
  return sha256(await readFile(file));
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
  await rename(tmp, file);
}

export async function writeText(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export const canonicalHash = (value) => sha256(Buffer.from(canonicalJson(value)));

/** Content hash of a directory: relative path + file hash, order-independent exclusions. */
export async function hashDir(dir, { exclude = [] } = {}) {
  const files = await listFiles(dir, { exclude });
  const lines = [];
  for (const file of files) {
    lines.push(`${file.rel}\0${await hashFile(file.abs)}`);
  }
  return sha256(Buffer.from(lines.join('\n')));
}

/**
 * Exclude entries are exact names, or simple globs where `*` matches any run of
 * characters inside one path segment (e.g. `*.tsbuildinfo`, `.env.*`). Before
 * this, `exclude` was an exact-match Set, so glob entries in profiles never matched.
 */
export function excludeMatcher(patterns = []) {
  const exact = new Set();
  const globs = [];
  for (const pattern of patterns) {
    if (pattern.includes('*')) {
      globs.push(new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`));
    } else {
      exact.add(pattern);
    }
  }
  return (name) => exact.has(name) || globs.some((re) => re.test(name));
}

export async function listFiles(dir, { exclude = [], extensions = null, deep = true } = {}) {
  const out = [];
  const isExcluded = excludeMatcher(exclude);
  async function walk(current, rel) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      if (isExcluded(entry.name)) continue;
      const abs = path.join(current, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (deep) await walk(abs, nextRel);
      } else if (entry.isFile()) {
        if (extensions && !extensions.includes(path.extname(entry.name))) continue;
        out.push({ rel: nextRel, abs });
      }
    }
  }
  await walk(dir, '');
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

export function assertInside(root, target, label) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label} 越出项目目录: ${target}`);
  }
  return target;
}
