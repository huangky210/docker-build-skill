#!/usr/bin/env node
// Installed launcher for the __SKILL_NAME__ skill (generated from bin/tc-launcher.mjs).
// Shared launcher template for agent skills. The installer replaces the
// __SKILL_NAME__ / __TC_HOME__ / __ENV_HOME__ placeholders and writes it to
// <skill>/bin/tc (plus a tc.cmd shim for Windows).
//
// 运行器只做一件事：找到工具链（toolchain/，含 bin/toolchain.mjs），把参数原样传过去。
// 查找顺序：
//   1) 环境变量 __ENV_HOME__（或通用兼容的 CONTRACT_TOOLCHAIN_HOME）——显式指定优先；
//   2) 当前目录向上找到的 <项目>/toolchain/bin/toolchain.mjs——项目内永远用最新代码；
//   3) 安装时记录的路径（toolchain.json；读不到时用 __TC_HOME__）。
// 只用 Node 内置模块，macOS / Linux / Windows 行为一致。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_NAME = '__SKILL_NAME__';
const HERE = path.dirname(fileURLToPath(import.meta.url)); // <skill>/bin
const SKILL_DIR = path.resolve(HERE, '..');
const ENV_HOME = '__ENV_HOME__';
// 安装器会用 JSON.stringify(工具链目录) 注入，Windows 路径的反斜杠不会破坏 JS 字符串
const BAKED_HOME = __TC_HOME__;

function recordedToolchain() {
  try {
    const record = JSON.parse(readFileSync(path.join(SKILL_DIR, 'toolchain.json'), 'utf8'));
    return record.toolchain || '';
  } catch {
    return '';
  }
}

function findProjectToolchain(start) {
  let dir = start;
  for (;;) {
    const candidate = path.join(dir, 'toolchain', 'bin', 'toolchain.mjs');
    if (existsSync(candidate)) return path.dirname(path.dirname(candidate)); // <项目>/toolchain
    const parent = path.dirname(dir);
    if (parent === dir) return '';
    dir = parent;
  }
}

const candidates = [
  process.env[ENV_HOME],
  process.env.CONTRACT_TOOLCHAIN_HOME,
  findProjectToolchain(process.cwd()),
  recordedToolchain(),
  BAKED_HOME,
].filter(Boolean);

const home = candidates.find((candidate) => existsSync(path.join(candidate, 'bin', 'toolchain.mjs')));
if (!home) {
  console.error(`${SKILL_NAME}: 找不到工具链（toolchain/）。`);
  console.error(`  试过：${[...new Set(candidates)].join('、') || '（无候选）'}`);
  console.error(`  修复：重新运行 \`node bin/install-skill.mjs --skill ${SKILL_NAME}\`，或设置 ${ENV_HOME}（或 CONTRACT_TOOLCHAIN_HOME）指向包含 bin/toolchain.mjs 的目录。`);
  console.error('  也可以把 toolchain/ 放到项目根目录（<项目>/toolchain/bin/toolchain.mjs），会自动发现。');
  process.exit(1);
}

const result = spawnSync(process.execPath, [path.join(home, 'bin', 'toolchain.mjs'), ...process.argv.slice(2)], { stdio: 'inherit' });
if (result.error) {
  console.error(`${SKILL_NAME}: 启动工具链失败：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
