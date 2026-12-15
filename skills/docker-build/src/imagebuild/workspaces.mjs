// npm filters accept both names and paths. Only pass a validated, discovered
// directory to the shell; scripts and dependency names never enter the command.
import { lstat, opendir, readFile } from 'node:fs/promises';
import path from 'node:path';

const segment = /^@?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const ignored = new Set(['node_modules', 'dist', 'build', 'out', 'output', 'target', 'coverage']);
function directory(value, pattern = false) {
  const parts = typeof value === 'string' ? value.replace(/^\.\//, '').replace(/\/$/, '').split('/') : [];
  if (!parts.length || parts.length > 8 || parts.some((part) =>
    !segment.test(pattern ? part.replace('*', 'x') : part) || ignored.has(part))) {
    throw new Error('npm workspace 目录无效，请使用安全的相对目录，通配符仅支持单层 *');
  }
  return parts.join('/');
}

async function info(file) {
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink()) throw new Error('npm workspace 不支持符号链接目录或清单');
    return st;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function npmProject(dir, pkg) {
  if (pkg.packageManager) return /^npm@/.test(pkg.packageManager);
  for (const file of ['yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb']) {
    if (await info(path.join(dir, file))) return false;
  }
  return true;
}

function script(pkg, name) {
  const value = pkg.scripts?.[name];
  return typeof value === 'string' && value.trim();
}

async function discover(dir, patterns) {
  if (patterns.length > 128) throw new Error('npm workspace 模式数超过上限');
  const packages = new Map();
  let scanned = 0, bytes = 0;
  async function visit(parent, parts) {
    if (++scanned > 6000) throw new Error('npm workspace 目录数超过上限');
    const base = path.join(dir, parent);
    if (!parts.length) {
      if (packages.has(parent)) return;
      const file = path.join(base, 'package.json');
      const st = await info(file);
      if (!st) return;
      if (packages.size >= 256) throw new Error('npm workspace 成员数超过上限');
      if (!st.isFile() || st.size > 1024 * 1024 || (bytes += st.size) > 8 * 1024 * 1024) {
        throw new Error('npm workspace 清单过大或不是常规文件');
      }
      let pkg;
      try { pkg = JSON.parse(await readFile(file, 'utf8')); }
      catch { throw new Error('无法解析 npm workspace 清单 ' + parent + '/package.json'); }
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('无效的 npm workspace 清单 ' + parent);
      packages.set(parent, pkg);
      return;
    }
    const [part, ...rest] = parts;
    if (part.includes('*')) {
      const [prefix, suffix] = part.split('*');
      for await (const entry of await opendir(base)) {
        if (++scanned > 6000) throw new Error('npm workspace 目录数超过上限');
        if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
        if (!entry.name.startsWith(prefix) || !entry.name.endsWith(suffix) || entry.name.length < prefix.length + suffix.length) continue;
        if (entry.isSymbolicLink()) throw new Error('npm workspace 不支持符号链接');
        if (entry.isDirectory()) await visit(directory(path.posix.join(parent, entry.name)), rest);
      }
    } else if ((await info(path.join(base, part)))?.isDirectory()) {
      await visit(path.posix.join(parent, part), rest);
    }
  }
  for (const pattern of patterns) await visit('', directory(pattern, true).split('/'));
  return packages;
}

// Only build packages in the selected service's transitive dependency graph.
// npm run --workspaces would also execute unrelated applications, in list order.
function buildOrder(packages, target) {
  const names = new Map();
  for (const [dir, pkg] of packages) {
    const name = pkg.name || path.posix.basename(dir);
    if (names.has(name)) throw new Error('npm workspace 中存在同名包，请核对 ' + dir);
    names.set(name, dir);
  }
  const order = [], visiting = new Set(), done = new Set();
  function visit(dir) {
    if (done.has(dir)) return;
    if (visiting.has(dir)) throw new Error('npm workspace 存在循环依赖，无法推断编译顺序：' + dir);
    visiting.add(dir);
    const pkg = packages.get(dir);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    for (const name of Object.keys(deps).sort()) if (names.has(name)) visit(names.get(name));
    visiting.delete(dir);
    done.add(dir);
    if (script(pkg, 'build')) order.push(dir);
  }
  visit(target);
  return order;
}

export async function npmWorkspace(dir, requested) {
  if (!(await info(dir))?.isDirectory()) return null;
  const file = path.join(dir, 'package.json');
  const stat = await info(file);
  if (!stat?.isFile() || stat.size > 1024 * 1024) return null;
  const root = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  const patterns = Array.isArray(root?.workspaces) ? root.workspaces : root?.workspaces?.packages;
  if (!Array.isArray(patterns) || !patterns.length || !await npmProject(dir, root)) return null;
  const want = requested == null ? null : directory(requested);
  if (!want && (script(root, 'start') || script(root, 'serve'))) return null;
  // Leave recursive globs, exclusions and brace expansion to project tooling.
  if (patterns.some((value) => typeof value === 'string' && /\*\*|[!{}?\[\]]/.test(value))) {
    if (want) throw new Error('npm workspace 模式不支持递归、排除或展开，请使用简单通配符');
    return null;
  }
  const packages = await discover(dir, patterns);
  const members = [...packages.keys()].sort();
  const modules = [];
  for (const member of members) {
    const pkg = packages.get(member);
    if (!await npmProject(path.join(dir, member), pkg)) return null;
    if (script(pkg, 'start') || script(pkg, 'serve')) modules.push(member);
  }
  if (want && !modules.includes(want)) {
    throw new Error('--module 必须选择已声明且可启动的 npm workspace。可选目录：' + (modules.join('、') || '无'));
  }
  if (!modules.length) return null;
  const module = want || (modules.length === 1 ? modules[0] : null);
  if (!module) {
    return { module, modules, members, start: null, build: null, test: null,
      notes: ['发现多个可执行 npm workspace，请用 --module 选择：' + modules.join('、')] };
  }
  const run = (dir, task) => 'npm --workspace=./' + dir + ' run ' + task;
  const target = packages.get(module);
  const order = buildOrder(packages, module);
  const test = script(target, 'test');
  return {
    module, modules, members,
    start: run(module, script(target, 'start') ? 'start' : 'serve'),
    build: order.map((dir) => run(dir, 'build')).join(' && ') || null,
    test: test && !/no test specified/.test(test) ? run(module, 'test') : null,
    notes: ['从 npm workspace 根目录安装所有成员依赖，启动 ' + module + '。'
      + (order.length ? '编译顺序：' + order.join(' → ') : '')],
  };
}
