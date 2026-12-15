// A dependency-only snapshot keeps source, project scanner settings, local
// plugins, ignored CVEs and symlinks away from Trivy. Never invoke a package
// manager or resolve dependencies over the network to fill in missing locks.
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, open, opendir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../redaction.mjs';
import { displaySourcePath } from './source-privacy.mjs';

export class DependencyError extends Error {}

const manifests = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock',
  'requirements.txt', 'Pipfile.lock', 'poetry.lock', 'uv.lock', 'go.mod', 'Cargo.lock',
  'Gemfile.lock', 'composer.lock', 'gradle.lockfile', 'pom.xml', 'packages.lock.json',
  'packages.config', 'project.assets.json', 'mix.lock', 'pubspec.lock', 'Package.resolved',
]);
const companion = new Map([
  ['package.json', ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock']],
  ['pyproject.toml', ['poetry.lock', 'uv.lock', 'requirements.txt']],
  ['Cargo.toml', ['Cargo.lock']], ['composer.json', ['composer.lock']],
  ['Gemfile', ['Gemfile.lock']], ['Pipfile', ['Pipfile.lock']],
  ['build.gradle', ['gradle.lockfile']], ['build.gradle.kts', ['gradle.lockfile']],
]);
const supporting = new Set(['package.json', 'pyproject.toml', 'Cargo.toml', 'composer.json', 'go.sum']);
const excluded = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', 'vendor', 'target', '.gradle', '.cache']);
const maxFile = 16 * 1024 * 1024;
const levels = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

function inside(root, target) {
  const normalize = (s) => ['darwin', 'win32'].includes(process.platform) ? s.normalize('NFC').toLowerCase() : s;
  const rel = path.relative(normalize(root), normalize(target));
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

async function snapshot(root, dest, signal, coverage) {
  const paths = new Map();
  let entries = 0, size = 0;
  async function visit(dir, depth) {
    signal?.throwIfAborted();
    if (depth > 80) throw new DependencyError('依赖扫描目录超过 80 层，请缩小扫描范围');
    const parent = path.join(root, dir);
    if (!inside(root, await realpath(parent))) throw new DependencyError('依赖扫描目录超出源码范围');
    const names = new Set();
    for await (const entry of await opendir(parent)) {
      signal?.throwIfAborted();
      if (++entries > 200000) throw new DependencyError('源码目录超过 20 万项，请缩小扫描范围');
      const { name } = entry;
      const rel = path.join(dir, name);
      if (entry.isSymbolicLink()) { coverage.skipped++; continue; }
      if (entry.isDirectory()) {
        if (!excluded.has(name)) await visit(rel, depth + 1);
        continue;
      }
      const primary = manifests.has(name);
      if (companion.has(name) || primary || /\.(?:cs|fs|vb)proj$/i.test(name)) names.add(name);
      if (!primary && !supporting.has(name)) continue;
      const file = path.join(root, rel);
      const info = await lstat(file, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n || info.size > maxFile || !inside(root, await realpath(file))) {
        coverage.skipped++;
        continue;
      }
      size += Number(info.size);
      if (size > 128 * 1024 * 1024) throw new DependencyError('依赖清单超过 128 MiB，请缩小扫描范围');
      const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
      let data;
      try {
        const current = await fd.stat({ bigint: true });
        const changed = () => { throw new DependencyError('扫描期间依赖清单发生变化，请重试'); };
        if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1n ||
            current.size !== info.size || !inside(root, await realpath(file))) changed();
        // Bound reads even if a file grows after stat.
        data = Buffer.alloc(Number(info.size));
        for (let offset = 0; offset < data.length;) {
          signal?.throwIfAborted();
          const { bytesRead } = await fd.read(data, offset, data.length - offset);
          if (!bytesRead) changed();
          offset += bytesRead;
        }
        if ((await fd.stat({ bigint: true })).size !== info.size) changed();
      } finally { await fd.close(); }
      // Do not pass pip path/URL includes, credentials or floating versions.
      if (name === 'requirements.txt') {
        const pins = [];
        for (const line of data.toString('utf8').split(/\r?\n/)) {
          if (/^\s*(?:#|$|--hash=)/.test(line)) continue;
          const pin = /^\s*([a-z\d._-]+)(?:\[[^\]]+\])?\s*==\s*([a-z\d.+!_-]+)(?=\s|[;#\\]|$)/i.exec(line);
          if (pin) pins.push(pin[1] + '==' + pin[2]);
          else coverage.unpinned++;
        }
        data = pins.join('\n') + '\n';
      }
      // npm-shrinkwrap.json uses the npm lock format. Feed it as a lockfile
      // even with scanner versions which only recognize package-lock.json.
      const alias = name === 'npm-shrinkwrap.json' ? path.join(dir, '.tc-shrinkwrap', 'package-lock.json') : rel;
      const target = path.join(dest, alias);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, data, { flag: 'wx', mode: 0o600, signal });
      if (primary) paths.set(alias.split(path.sep).join('/'), rel.split(path.sep).join('/'));
    }
    for (const name of names) {
      const locks = companion.get(name) ?? (/\.(?:cs|fs|vb)proj$/i.test(name) ? ['packages.lock.json', 'packages.config'] : null);
      if (locks && !locks.some((lock) => names.has(lock))) coverage.missingLocks++;
    }
  }
  await visit('', 0);
  coverage.manifests = paths.size;
  if (!paths.size) throw new DependencyError('未找到可扫描的依赖锁文件或清单，请提供 package-lock.json、固定版本的 requirements.txt 等');
  return paths;
}

// Resolve from absolute PATH entries outside the inspected project. In
// particular, npm scripts prepend the project's node_modules/.bin to PATH.
async function scanner(root, cwd) {
  const paths = [];
  let executable;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || inside(root, dir)) continue;
    const real = await realpath(dir).catch(() => null);
    if (!real || inside(root, real)) continue;
    paths.push(real);
    if (executable) continue;
    const bin = await realpath(path.join(real, process.platform === 'win32' ? 'trivy.exe' : 'trivy')).catch(() => null);
    if (!bin || inside(root, bin)) continue;
    if (await access(bin, constants.X_OK).then(() => true, () => false) && (await stat(bin)).isFile()) executable = bin;
  }
  if (!executable) throw new DependencyError('未找到 Trivy，请先安装可信版本并加入项目外的 PATH');
  const cache = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Caches') :
    process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME;
  const db = path.resolve(process.env.TRIVY_CACHE_DIR || path.join(cache || path.join(homedir(), '.cache'), 'trivy'));
  let base = db;
  while (path.dirname(base) !== base && !await lstat(base).catch(() => null)) base = path.dirname(base);
  if (inside(root, db) || inside(root, await realpath(base))) throw new DependencyError('请将 TRIVY_CACHE_DIR 设在源码目录之外');
  const keep = /^(?:SYSTEMROOT|PATHEXT|HTTPS?_PROXY|NO_PROXY|SSL_CERT_(?:FILE|DIR))$/i;
  const allowed = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
  return { executable, env: {
    ...allowed, PATH: paths.join(path.delimiter), HOME: cwd, USERPROFILE: cwd, DOCKER_CONFIG: cwd,
    TMPDIR: cwd, TMP: cwd, TEMP: cwd, TRIVY_CACHE_DIR: db,
  } };
}

function safe(value, pattern) {
  return typeof value === 'string' && value.length <= 256 && pattern.test(value) ? redactSecrets(displaySourcePath(value)) : '[REDACTED]';
}

function project(raw, paths, coverage) {
  const malformed = () => { throw new DependencyError('Trivy 返回的依赖报告不完整，无法确认扫描结果'); };
  if (raw?.SchemaVersion !== 2 || raw.ArtifactType !== 'filesystem' || (raw.Results !== undefined && !Array.isArray(raw.Results))) malformed();
  const findings = [];
  const analyzed = new Set();
  for (const item of raw.Results ?? []) {
    if (typeof item?.Target !== 'string' || (item.Packages !== undefined && !Array.isArray(item.Packages))
        || (item.Vulnerabilities !== undefined && !Array.isArray(item.Vulnerabilities)) || item.Secrets) malformed();
    const name = item.Target.split(path.sep).join('/').replace(/^\.\//, '');
    if (!paths.has(name)) malformed();
    const target = safe(paths.get(name), /^[^\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/u);
    if (!item.Packages?.length) {
      if (item.Vulnerabilities?.length) malformed();
      continue;
    }
    for (const pkg of item.Packages) {
      if (typeof pkg?.Name !== 'string' || !pkg.Name) malformed();
      // Maven and Go may include the local module itself, with or without a
      // version. Its presence alone is not evidence of dependency coverage.
      if (pkg.Relationship === 'root') continue;
      if (typeof pkg.Version === 'string' && pkg.Version) {
        analyzed.add(name);
        coverage.packages++;
      } else coverage.unpinned++;
    }
    for (const record of item.Vulnerabilities ?? []) {
      const { Severity: severity, VulnerabilityID, PkgName, InstalledVersion, FixedVersion } = record ?? {};
      if (!levels.includes(severity) ||
          ![VulnerabilityID, PkgName, InstalledVersion].every((v) => typeof v === 'string' && v)) malformed();
      findings.push({
        kind: 'vuln', severity, target,
        rule: safe(VulnerabilityID, /^[\w.:-]+$/),
        package: safe(PkgName, /^@?[\w./:+-]+$/),
        installed: safe(InstalledVersion, /^[\w.+:~-]+$/),
        ...(FixedVersion && { fixed: safe(FixedVersion, /^[\w., +:~-]+$/) }),
      });
    }
  }
  if (!coverage.packages) throw new DependencyError('Trivy 未识别到带版本的可扫描依赖，请核实锁文件、版本约束与支持范围');
  coverage.analyzed = analyzed.size;
  coverage.partial = !!(coverage.skipped || coverage.missingLocks || coverage.unpinned || coverage.analyzed < coverage.manifests);
  findings.sort((a, b) => levels.indexOf(b.severity) - levels.indexOf(a.severity));
  return { findings, coverage };
}

export async function inspectDependencies(root, signal, run) {
  signal?.throwIfAborted();
  root = await realpath(root);
  const temp = await realpath(tmpdir());
  if (inside(root, temp)) throw new DependencyError('依赖扫描临时目录必须位于源码之外，请重新设置 TMPDIR');
  const cwd = await mkdtemp(path.join(temp, 'tc-deps-'));
  try {
    const dest = path.join(cwd, 'input');
    const coverage = { scanner: 'trivy fs', skipped: 0, packages: 0, unpinned: 0, missingLocks: 0 };
    const paths = await snapshot(root, dest, signal, coverage);
    const args = [
      'fs', '--scanners', 'vuln', '--pkg-types', 'library', '--list-all-pkgs=true', '--include-dev-deps',
      '--format', 'json', '--cache-backend', 'memory', '--offline-scan', '--disable-telemetry',
      '--skip-version-check', '--skip-java-db-update', '--skip-check-update', '--skip-vex-repo-update',
      '--quiet', '--timeout', '10m', dest,
    ];
    const raw = await run(args, { cwd, signal, ...await scanner(root, cwd) });
    return project(raw, paths, coverage);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
