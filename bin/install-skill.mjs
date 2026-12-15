#!/usr/bin/env node
// 安装 docker-build 技能到本机 agent 宿主（Gemini CLI / Codex CLI / Claude Code / DSH）。
//
//   node bin/install-skill.mjs                            # 装到所有已存在的宿主
//   node bin/install-skill.mjs --host gemini              # 只装一个：dsh | claude | codex | gemini
//   node bin/install-skill.mjs --remove                   # 卸载
//
// 安装出来的是薄封装：SKILL.md（协议与路由）+ references/*.md（渐进披露）+ bin/tc(+tc.cmd) 启动器。
// 启动器是跨平台 Node 脚本（不是 /bin/sh）：优先环境变量，其次项目内 toolchain/，最后安装时记录的路径。
import path from 'node:path';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const TOOLCHAIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Windows 上 HOME 可能缺失，用 USERPROFILE 兜底
const HOME = process.env.HOME || process.env.USERPROFILE || '';
// 共享的 Node 启动器模板（跨平台，不依赖 /bin/sh）
const LAUNCHER_TEMPLATE = path.join(TOOLCHAIN_DIR, 'bin', 'tc-launcher.mjs');

// 可安装的 skill：名字 → 源目录 + 指定工具链位置用的环境变量。
const SKILLS = {
  'docker-build': { dir: path.join('skills', 'docker-build'), envHome: 'DOCKER_BUILD_TOOLCHAIN_HOME' },
};
const DEFAULT_SKILL = 'docker-build';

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
  const out = { hosts: [], remove: false, name: null, skill: DEFAULT_SKILL };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--remove') { out.remove = true; continue; }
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
  if (!Object.hasOwn(SKILLS, out.skill)) throw new Error(`未知 skill: ${out.skill}`);
  out.hosts = !out.hosts.length || out.hosts.includes('all') ? Object.keys(HOSTS) : [...new Set(out.hosts)];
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
const allowedFile = (name) => typeof name === 'string' &&
  (LEGACY_FILES.includes(name) || /^references\/[a-z0-9][a-z0-9_.-]*\.md$/i.test(name));

async function contents(skill) {
  const source = SKILLS[skill];
  const base = path.join(TOOLCHAIN_DIR, source.dir);
  const script = (await readFile(LAUNCHER_TEMPLATE, 'utf8'))
    .replaceAll('__TC_HOME__', () => JSON.stringify(TOOLCHAIN_DIR))
    .replaceAll('__SKILL_NAME__', skill)
    .replaceAll('__ENV_HOME__', source.envHome);
  const files = new Map([
    ['SKILL.md', await readFile(path.join(base, 'SKILL.md'))],
    ['bin/tc', script],
    ['bin/tc.cmd', '@echo off\r\nnode "%~dp0tc" %*\r\n'],
  ]);
  const refs = await readdir(path.join(base, 'references'));
  for (const name of refs.filter((name) => name.endsWith('.md')).sort()) {
    const relative = 'references/' + name;
    if (!allowedFile(relative)) throw new Error(`无效的参考文档路径 ${relative}`);
    files.set(relative, await readFile(path.join(base, relative)));
  }
  return files;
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

async function inspectHost(key, { skill, name, remove }, files) {
  const root = HOSTS[key].root;
  const parent = path.join(root, 'skills');
  const target = path.join(parent, name);
  if (!(await present(root, true))) {
    console.log(`- ${key}: 跳过（${root} 不存在）`);
    return null;
  }
  if (!(await present(parent, true)) || !(await present(target, true))) {
    return remove ? null : { key, target, fresh: true, managed: [] };
  }
  const manifest = path.join(target, 'toolchain.json');
  let record;
  if (await present(manifest)) {
    try { record = JSON.parse(await readFile(manifest, 'utf8')); } catch (error) {
      throw new Error(`无法读取安装记录 ${manifest}，未修改该目录（${error.message}）`);
    }
  }
  if (record?.name !== name || record.skill !== skill || record.envHome !== SKILLS[skill].envHome
      || typeof record.toolchain !== 'string' || !path.isAbsolute(record.toolchain)
      || typeof record.installedAt !== 'string' || !Number.isFinite(Date.parse(record.installedAt))) {
    throw new Error(`无法确认 ${target} 的安装归属，拒绝覆盖或卸载。请先核对并移走同名目录。`);
  }
  const managed = record.managedFiles === undefined ? LEGACY_FILES : record.managedFiles;
  if (!Array.isArray(managed) || !managed.every(allowedFile) || new Set(managed).size !== managed.length) {
    throw new Error(`安装文件清单无效 ${manifest}`);
  }
  for (const sub of ['bin', 'references']) await present(path.join(target, sub), true);
  for (const rel of new Set([...managed, ...files.keys()])) {
    const file = path.join(target, rel);
    if (await present(file) && !managed.includes(rel)) throw new Error(`拒绝覆盖用户文件 ${file}`);
  }
  return { key, target, fresh: false, managed };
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
  for (const dir of [path.join(target, 'bin'), path.join(target, 'references'), target]) {
    try { await rmdir(dir); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      if (dir === target && error.code !== 'ENOENT') return console.log(`- ${key}: 已卸载，保留用户文件 ${target}`);
    }
  }
  console.log(`- ${key}: 已移除 ${target}`);
}

async function installHost({ key, target, fresh, managed }, { name, skill }, files) {
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  // 先完整生成到本次独有的临时目录，更新时用 rename 替换文件，避免写穿硬链接。
  const stage = await mkdtemp(path.join(parent, '.docker-build-'));
  try {
    const record = { name, skill, toolchain: TOOLCHAIN_DIR, envHome: SKILLS[skill].envHome,
      installedAt: new Date().toISOString(), managedFiles: [...files.keys()] };
    for (const sub of ['bin', 'references']) await mkdir(path.join(stage, sub));
    for (const [rel, data] of files) await writeFile(path.join(stage, rel), data);
    await chmod(path.join(stage, 'bin', 'tc'), 0o755);
    await writeFile(path.join(stage, 'toolchain.json'), JSON.stringify(record, null, 2) + '\n');
    if (fresh) {
      await rename(stage, target);
    } else {
      for (const sub of ['bin', 'references']) await mkdir(path.join(target, sub), { recursive: true });
      for (const rel of files.keys()) await rename(path.join(stage, rel), path.join(target, rel));
      await unlinkManaged(target, managed.filter((rel) => !files.has(rel)));
      await rename(path.join(stage, 'toolchain.json'), path.join(target, 'toolchain.json'));
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  console.log(`- ${key}: ${target}（${skill}：SKILL.md + references + bin/tc + bin/tc.cmd）`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const files = args.remove ? new Map() : await contents(args.skill);
  // 所有宿主先检查归属与文件类型，避免某个同名目录冲突时只改了一部分宿主。
  const targets = [];
  for (const key of args.hosts) {
    const target = await inspectHost(key, args, files);
    if (target) targets.push(target);
  }
  if (args.remove) {
    for (const target of targets) await removeHost(target);
    return;
  }
  console.log(`安装 skill "${args.name}"（${args.skill}），工具链：${TOOLCHAIN_DIR}`);
  for (const target of targets) await installHost(target, args, files);
  if (targets.length === 0) {
    console.error('没有安装到任何 host；请确认至少一个 host 配置目录存在');
    process.exit(1);
  }
  const envHome = SKILLS[args.skill].envHome;
  console.log('\n用法（各宿主一致）：');
  console.log(`  直接跑启动器：<技能目录>/bin/tc build ...   （Windows：<技能目录>\\bin\\tc.cmd build ...）`);
  console.log('  或把 <技能目录>/bin 加进 PATH 后：tc build ...');
  console.log('  tc build <代码目录或压缩包> --dry-run  先看要确认什么；去掉 --dry-run 开始构建');
  console.log('  tc build-serve                        起 Web 界面（默认 http://127.0.0.1:4820）');
  console.log(`工具链位置：默认用安装时记录的路径；可用 ${envHome} 覆盖；项目内有 toolchain/ 时优先用项目内的。`);
  console.log('重装：node bin/install-skill.mjs');
  console.log('卸载：node bin/install-skill.mjs --remove');
}

main().catch((error) => {
  console.error(`✗ ${error.message}`);
  process.exit(1);
});
