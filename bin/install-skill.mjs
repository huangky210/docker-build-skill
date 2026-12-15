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
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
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
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--host') {
      out.hosts.push(argv[i + 1]);
      i += 1;
    } else if (item.startsWith('--host=')) {
      out.hosts.push(item.slice('--host='.length));
    } else if (item === '--remove') {
      out.remove = true;
    } else if (item === '--name') {
      out.name = argv[i + 1];
      i += 1;
    } else if (item === '--skill') {
      out.skill = argv[i + 1];
      i += 1;
    } else if (item.startsWith('--skill=')) {
      out.skill = item.slice('--skill='.length);
    }
  }
  if (out.hosts.length === 0) out.hosts = ['all'];
  // 不指定安装名时用 skill 自己的名字（docker-build 就装成 docker-build）
  if (!out.name) out.name = out.skill;
  return out;
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function installHost(key, name, skillId = DEFAULT_SKILL) {
  const host = HOSTS[key];
  if (!host) throw new Error(`未知 host: ${key}（可选 ${Object.keys(HOSTS).join(' / ')} / all）`);
  const source = SKILLS[skillId];
  if (!source) throw new Error(`未知 skill: ${skillId}（可选 ${Object.keys(SKILLS).join(' / ')}）`);
  const skillsRoot = path.join(host.root, 'skills');
  const target = path.join(skillsRoot, name);
  const skillFile = path.join(TOOLCHAIN_DIR, source.dir, 'SKILL.md');

  const hostInstalled = await exists(host.root);
  if (!hostInstalled) {
    console.log(`- ${key}: 跳过（${host.root} 不存在）`);
    return { key, installed: false, reason: 'host 未安装' };
  }
  await mkdir(skillsRoot, { recursive: true });
  await rm(target, { recursive: true, force: true });
  await mkdir(path.join(target, 'bin'), { recursive: true });
  const skill = await readFile(skillFile, 'utf8');
  await writeFile(path.join(target, 'SKILL.md'), skill);
  // 参考文档：按模块拆分，agent 只读需要的那一份（渐进披露）。
  const refDir = path.join(TOOLCHAIN_DIR, source.dir, 'references');
  let refs = [];
  if (await exists(refDir)) {
    refs = (await readdir(refDir)).filter((name) => name.endsWith('.md')).sort();
    await mkdir(path.join(target, 'references'), { recursive: true });
    for (const name of refs) {
      await copyFile(path.join(refDir, name), path.join(target, 'references', name));
    }
  }
  // 启动器：同一个 Node 模板，按 skill 替换名字 / 默认工具链 / 环境变量名
  const script = (await readFile(LAUNCHER_TEMPLATE, 'utf8'))
    .replaceAll('__TC_HOME__', JSON.stringify(TOOLCHAIN_DIR))
    .replaceAll('__SKILL_NAME__', skillId)
    .replaceAll('__ENV_HOME__', source.envHome);
  const bin = path.join(target, 'bin', 'tc');
  await writeFile(bin, script);
  await chmod(bin, 0o755);
  // Windows 没有 shebang：给一个 tc.cmd 垫片（在 cmd/PowerShell 里直接跑 bin\tc.cmd）
  await writeFile(path.join(target, 'bin', 'tc.cmd'), `@echo off\r\nnode "%~dp0tc" %*\r\n`);
  await writeFile(
    path.join(target, 'toolchain.json'),
    JSON.stringify({ name, skill: skillId, toolchain: TOOLCHAIN_DIR, envHome: source.envHome, installedAt: new Date().toISOString() }, null, 2) + '\n',
  );
  console.log(`- ${key}: ${target}（${skillId}：SKILL.md + references/${refs.length} 篇 + bin/tc + bin/tc.cmd）`);
  return { key, installed: true, target };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targets = args.hosts.includes('all') ? Object.keys(HOSTS) : args.hosts;
  if (args.remove) {
    for (const key of targets) {
      const target = path.join(HOSTS[key].root, 'skills', args.name);
      await rm(target, { recursive: true, force: true });
      console.log(`- ${key}: 已移除 ${target}`);
    }
    return;
  }
  console.log(`安装 skill "${args.name}"（${args.skill}），工具链：${TOOLCHAIN_DIR}`);
  const results = [];
  for (const key of targets) results.push(await installHost(key, args.name, args.skill));
  const installed = results.filter((item) => item.installed);
  if (installed.length === 0) {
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
