#!/usr/bin/env node
// node bin/install-skill.mjs [--host codex] [--check | --update | --remove]
// 默认发现已有宿主。只安装完整的本地包，运行时无需安装器、仓库或 npm 缓存。
import path from 'node:path';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const TOOLCHAIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Windows 上 HOME 可能缺失，用 USERPROFILE 兜底
const HOME = process.env.HOME || process.env.USERPROFILE || '';
const DEFAULT_SKILL = 'docker-build';
const BUNDLE = path.join(TOOLCHAIN_DIR, 'skills', DEFAULT_SKILL);
const REPOSITORY = 'https://github.com/huangky210/docker-build-skill';
const DIRECTORIES = ['bin', 'references', 'src', 'src/lib', 'src/imagebuild', 'web-build'];

// 宿主 → 用户级 skills 目录。四个平台都遵循「<root>/skills/<name>/SKILL.md」约定：
//   DSH/通用 agents：~/.agents/skills  （Gemini CLI、Codex 也认 .agents/skills 别名）
//   Claude Code：~/.claude/skills
//   Codex CLI：~/.codex/skills
//   Gemini CLI：~/.gemini/skills
const HOSTS = {
  dsh: { root: path.join(HOME, '.agents'), label: 'DeepSeek Harness / 通用 agents' },
  claude: { root: path.join(HOME, '.claude'), label: 'Claude Code' },
  codex: { root: path.join(HOME, '.codex'), label: 'Codex CLI' },
  gemini: { root: path.join(HOME, '.gemini'), label: 'Gemini CLI' },
};

function parseArgs(argv) {
  const out = { hosts: [], action: null, name: null, skill: DEFAULT_SKILL };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (['--check', '--update', '--remove'].includes(arg)) {
      if (out.action) throw new Error('--check、--update 和 --remove 只能选择一项');
      out.action = arg.slice(2);
      continue;
    }
    const match = /^--(host|name|skill)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`未知选项 ${arg}`);
    const value = match[2] ?? argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`--${match[1]} 需要参数`);
    if (match[1] === 'host') out.hosts.push(value);
    else out[match[1]] = value;
  }
  if (!path.isAbsolute(HOME)) throw new Error('需要绝对路径形式的 HOME 或 USERPROFILE');
  for (const key of out.hosts) {
    if (key !== 'all' && !Object.hasOwn(HOSTS, key)) throw new Error(`未知 host: ${key}（可选 ${Object.keys(HOSTS).join(' / ')} / all）`);
  }
  if (out.skill !== DEFAULT_SKILL) throw new Error(`未知 skill: ${out.skill}`);
  out.action ??= 'update';
  out.discover = !out.hosts.length || out.hosts.includes('all');
  out.hosts = out.discover ? Object.keys(HOSTS) : [...new Set(out.hosts)];
  out.name ??= out.skill;
  // 同时兼顾 POSIX 和 Windows，禁止路径分隔符、盘符、隐藏目录和设备名。
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(out.name) || out.name.endsWith('.')
      || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(out.name)) {
    throw new Error('--name 必须是单个有效目录名，以字母或数字开头，其余可用字母、数字、点、下划线和短横线');
  }
  return out;
}

// 旧版记录没有文件清单，只认旧版实际生成的这五个文件。
const LEGACY_FILES = ['SKILL.md', 'bin/tc', 'bin/tc.cmd', 'references/failure-playbook.md', 'references/stacks.md'];
const fixedFiles = [...LEGACY_FILES, 'LICENSE', 'references/privacy.md', 'package.json', 'bin/toolchain.mjs',
  'web-build/index.html', 'web-build/style.css', 'web-build/app.js'];
const legacyFile = (name) => typeof name === 'string' &&
  (LEGACY_FILES.includes(name) || /^references\/[a-z0-9][a-z0-9_.-]*\.md$/.test(name));
const allowedFile = (name) => typeof name === 'string' &&
  (fixedFiles.includes(name) || legacyFile(name) || /^src\/(?:(?:imagebuild|lib)\/)?[a-z0-9][a-z0-9_.-]*\.mjs$/.test(name));

function validatePackage(pkg) {
  if (pkg?.name !== 'docker-build-skill' || pkg.repository !== REPOSITORY ||
      typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version)) {
    throw new Error('无法确认 docker-build 的安装归属或版本');
  }
  return pkg.version;
}

// 分发范围只含文档和运行时文件。目录按从上至下的顺序检查，禁止沿目录链接复制。
async function contents() {
  const files = new Map();
  await present(path.dirname(BUNDLE), true);
  for (const dir of ['', ...DIRECTORIES]) {
    const folder = path.join(BUNDLE, dir);
    if (!(await present(folder, true))) throw new Error('技能包不完整，缺少 ' + folder);
    for (const name of (await readdir(folder)).sort()) {
      const rel = dir ? dir + '/' + name : name;
      if (!allowedFile(rel)) continue;
      const file = path.join(BUNDLE, rel);
      if (!(await present(file))) throw new Error('技能包缺少 ' + rel);
      files.set(rel, await readFile(file));
    }
  }
  for (const file of fixedFiles) if (!files.has(file)) throw new Error('技能包缺少 ' + file);
  const version = validatePackage(JSON.parse(files.get('package.json')));
  return { files, version };
}

// 只把 ENOENT 当成不存在。逐层 lstat，不跟随目录链接或文件链接。
async function present(file, directory = false) {
  let info;
  try { info = await lstat(file); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) {
    throw new Error(`拒绝操作符号链接或类型不符的路径 ${file}`);
  }
  return true;
}

// 技能目录从 GitHub 直接安装时没有 toolchain.json。只有带仓库身份、技能名和
// 配套启动器的完整包才可接管，管理范围不包含新包分发清单以外的文件。
async function directInstall(target, files) {
  const pkg = path.join(target, 'package.json');
  const skill = path.join(target, 'SKILL.md');
  const launcher = path.join(target, 'bin/tc');
  if (!(await present(pkg)) || !(await present(skill)) || !(await present(launcher)) ||
      !/^---\r?\nname: docker-build\r?\n/.test(await readFile(skill, 'utf8')) ||
      !/^#!\/usr\/bin\/env node\r?\n\/\/ docker-build/.test(await readFile(launcher, 'utf8'))) {
    throw new Error('无法确认 ' + target + ' 的安装归属，拒绝覆盖或卸载');
  }
  let metadata;
  try { metadata = JSON.parse(await readFile(pkg, 'utf8')); }
  catch { throw new Error('无法确认 ' + target + ' 的安装归属，拒绝覆盖或卸载'); }
  return { version: validatePackage(metadata), managed: [...files.keys()] };
}

async function ownership(target, files, { name, skill }) {
  const manifest = path.join(target, 'toolchain.json');
  if (!(await present(manifest))) return directInstall(target, files);
  let record;
  try { record = JSON.parse(await readFile(manifest, 'utf8')); }
  catch { throw new Error('无法读取安装记录 ' + manifest); }
  const legacy = record?.schema === undefined && record?.envHome === 'DOCKER_BUILD_TOOLCHAIN_HOME' &&
    typeof record.toolchain === 'string' && path.isAbsolute(record.toolchain);
  const current = record?.schema === 2 && record.repository === REPOSITORY && typeof record.version === 'string';
  if ((!legacy && !current) || record.name !== name || record.skill !== skill ||
      typeof record.installedAt !== 'string' || !Number.isFinite(Date.parse(record.installedAt))) {
    throw new Error('无法确认 ' + target + ' 的安装归属，拒绝覆盖或卸载');
  }
  const managed = legacy && record.managedFiles === undefined ? LEGACY_FILES : record.managedFiles;
  if (!Array.isArray(managed) || !managed.includes('SKILL.md') ||
      !managed.every(legacy ? legacyFile : allowedFile) || new Set(managed).size !== managed.length) {
    throw new Error('安装文件清单无效 ' + manifest);
  }
  return { managed, version: legacy ? '旧版' : record.version };
}

async function inspectHost(key, options, files) {
  const { name, action, discover } = options;
  const root = HOSTS[key].root;
  const parent = path.join(root, 'skills');
  const target = path.join(parent, name);
  if (!(await present(root, true)) && discover) {
    console.log('- ' + key + ' 跳过（' + root + ' 不存在）');
    return null;
  }
  if (!(await present(parent, true)) || !(await present(target, true))) {
    return action === 'remove' ? null : { key, target, fresh: true, managed: [] };
  }
  for (const dir of DIRECTORIES) await present(path.join(target, dir), true);
  const { managed, version } = await ownership(target, files, options);
  for (const rel of new Set([...managed, ...files.keys()])) {
    const file = path.join(target, rel);
    if (await present(file) && action === 'update' && !managed.includes(rel)) {
      throw new Error('拒绝覆盖用户文件 ' + file);
    }
  }
  return { key, target, fresh: false, managed, version };
}

async function checkHost({ key, target, managed, version: installed }, { version, files }) {
  let match = installed === version && managed.length === files.size;
  if (match) {
    for (const [rel, data] of files) {
      const file = path.join(target, rel);
      if (!managed.includes(rel) || !(await present(file)) || !(await readFile(file)).equals(data)) {
        match = false;
        break;
      }
    }
  }
  console.log('- ' + key + ' ' + (installed || '未安装') + '，当前安装包 ' + version +
    (match ? '，内容一致' : '，需要安装或更新'));
  if (!match) process.exitCode = 2;
}

async function unlinkManaged(target, files) {
  for (const rel of files) {
    try { await unlink(path.join(target, rel)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

async function removeHost({ key, target, managed }) {
  await unlinkManaged(target, [...managed, 'toolchain.json']);
  // 非空目录含有用户附加文件，保留原位。不对技能目录做递归删除。
  for (const dir of [...DIRECTORIES].reverse().concat('')) {
    if (dir && !managed.some(rel => rel.startsWith(dir + '/'))) continue;
    const folder = path.join(target, dir);
    try { await rmdir(folder); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      if (folder === target && error.code !== 'ENOENT') return console.log(`- ${key}: 已卸载，保留用户文件 ${target}`);
    }
  }
  console.log(`- ${key}: 已移除 ${target}`);
}

async function installHost({ key, target, fresh, managed }, { name, skill }, { files, version }) {
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  // 先完整生成到本次独有的临时目录，更新时用 rename 替换文件，避免写穿硬链接。
  const stage = await mkdtemp(path.join(parent, '.docker-build-'));
  try {
    const record = { schema: 2, name, skill, version, repository: REPOSITORY,
      installedAt: new Date().toISOString(), managedFiles: [...files.keys()] };
    for (const sub of DIRECTORIES) await mkdir(path.join(stage, sub));
    for (const [rel, data] of files) await writeFile(path.join(stage, rel), data);
    await chmod(path.join(stage, 'bin', 'tc'), 0o755);
    await writeFile(path.join(stage, 'toolchain.json'), JSON.stringify(record, null, 2) + '\n');
    if (fresh) {
      await rename(stage, target);
    } else {
      for (const sub of DIRECTORIES) await mkdir(path.join(target, sub), { recursive: true });
      for (const rel of files.keys()) await rename(path.join(stage, rel), path.join(target, rel));
      await unlinkManaged(target, managed.filter((rel) => !files.has(rel)));
      await rename(path.join(stage, 'toolchain.json'), path.join(target, 'toolchain.json'));
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  console.log('- ' + key + ' 已安装 ' + skill + ' ' + version + ' 到 ' + target);
}

async function main() {
  if (['--help', '-h'].includes(process.argv[2])) {
    console.log('docker-build-install [--host codex|claude|gemini|dsh|all] [--check|--update|--remove] [--name 目录名]');
    console.log('默认安装或更新到已存在的宿主。指定单个宿主可创建目录。--check 只读，退出码 2 表示缺失或不同。');
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const bundle = await contents();
  // 所有宿主先检查归属与文件类型，避免某个同名目录冲突时只改了一部分宿主。
  const targets = [];
  for (const key of args.hosts) {
    const target = await inspectHost(key, args, bundle.files);
    if (target) targets.push(target);
  }
  if (args.action === 'remove') {
    for (const target of targets) await removeHost(target);
    if (!targets.length) console.log('没有需要卸载的技能');
    return;
  }
  if (args.action === 'check') {
    for (const target of targets) await checkHost(target, bundle);
    if (!targets.length) {
      console.log('未发现宿主目录，当前安装包 ' + bundle.version);
      process.exitCode = 2;
    }
    return;
  }
  if (!targets.length) throw new Error('没有安装到任何 host，请指定 --host codex 或其他宿主');
  for (const target of targets) await installHost(target, args, bundle);
  console.log('重新打开宿主后即可使用 docker-build。也可直接运行以下命令。');
  console.log('  node "' + path.join(targets[0].target, 'bin', 'tc') + '" --help');
  console.log('运行同一条安装命令即可更新，追加 --check 可比较版本和文件，追加 --remove 可卸载。');
}

main().catch((error) => {
  console.error('✗ ' + error.message);
  process.exitCode = 1;
});
