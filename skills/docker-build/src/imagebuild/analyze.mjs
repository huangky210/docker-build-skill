// 项目分析器：把「扫一个代码目录」做成一份可审计的盘点报告，而不是零散的正则补丁。
//
// 为什么要有这一层：
//   扫描输出的字段只是结论，别人无法判断结论是怎么来的、有没有漏。所以这里先做一遍
//   完整盘点（扫了哪些文件、识别出哪些语言/依赖/构建方式/端口/健康检查/环境变量），
//   再给出覆盖报告：扫了多少、识别了什么、哪些东西识别到了但没解析、哪些明确不支持。
//   结论字段由这份分析推导，证据文件一并带出来。
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';

/** 不进入的目录：依赖、产物、缓存、版本库。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'output', 'coverage',
  '.cache', '.venv', 'venv', '__pycache__', 'target', '.next', '.nuxt', '.turbo',
  '.pytest_cache', '.mypy_cache', '.idea', '.vscode',
]);

const MAX_FILES = 6000;
const MAX_DEPTH = 8;
const MAX_SOURCE_SCAN = 800; // 源码级正则扫描最多读这么多文件

const LANGUAGE_BY_EXT = {
  '.mjs': 'node', '.cjs': 'node', '.js': 'node', '.jsx': 'node', '.ts': 'node', '.tsx': 'node', '.mts': 'node', '.cts': 'node',
  '.py': 'python', '.go': 'go', '.java': 'java', '.kt': 'java', '.kts': 'java',
  '.rb': 'ruby', '.php': 'php', '.rs': 'rust', '.cs': 'dotnet', '.fs': 'dotnet', '.vb': 'dotnet',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
  '.html': 'web', '.htm': 'web', '.css': 'web', '.scss': 'web', '.vue': 'web', '.svelte': 'web',
  '.c': 'native', '.cc': 'native', '.cpp': 'native', '.h': 'native', '.hpp': 'native', '.swift': 'native',
};

const MANIFEST_KINDS = [
  { file: 'package.json', ecosystem: 'node' },
  { file: 'requirements.txt', ecosystem: 'python' },
  { file: 'pyproject.toml', ecosystem: 'python' },
  { file: 'Pipfile', ecosystem: 'python' },
  { file: 'environment.yml', ecosystem: 'python' },
  { file: 'environment.yaml', ecosystem: 'python' },
  { file: 'setup.py', ecosystem: 'python' },
  { file: 'go.mod', ecosystem: 'go' },
  { file: 'pom.xml', ecosystem: 'java' },
  { file: 'build.gradle', ecosystem: 'java' },
  { file: 'build.gradle.kts', ecosystem: 'java' },
  { file: 'Gemfile', ecosystem: 'ruby' },
  { file: 'composer.json', ecosystem: 'php' },
  { file: 'Cargo.toml', ecosystem: 'rust' },
];

const ECOSYSTEM_LABELS = {
  node: 'Node.js', python: 'Python', go: 'Go', java: 'Java', ruby: 'Ruby',
  php: 'PHP', rust: 'Rust', dotnet: '.NET',
};

const HEALTH_HINTS = ['/health', '/healthz', '/healthcheck', '/ping', '/api/health', '/readyz', '/ready', '/livez', '/health/live', '/health/ready', '/actuator/health', '/status', '/api/healthz'];
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'go.sum', 'Cargo.lock', 'composer.lock', 'Gemfile.lock', 'requirements.lock'];

const EMPTY = { dependencies: {} };

// Node 依赖的前端/后端归类（启发式；确认页里全部可人工修改）。
// 规则：先看明确的框架名单；都不在名单里时按项目是否含前端源码判断（有 web 源码→前端，否则→后端）。
const FRONTEND_NODE_PACKAGES = new Set([
  'react', 'react-dom', 'vue', 'next', 'nuxt', 'svelte', '@angular/core', '@angular/common', '@angular/platform-browser',
  'vite', 'webpack', 'rollup', 'esbuild', 'parcel', 'tailwindcss', 'postcss', 'sass', 'less', 'stylus',
  'antd', '@mui/material', '@mui/icons-material', 'element-plus', 'naive-ui', 'vuetify', 'lucide-react',
  'pinia', 'vue-router', 'react-router', 'react-router-dom', 'redux', '@reduxjs/toolkit', 'zustand', 'mobx',
  'echarts', 'd3', 'chart.js', '@vitejs/plugin-react', '@vitejs/plugin-vue', 'typescript', 'tsx',
  'playwright', '@playwright/test', 'vitest', 'jest', 'cypress', 'eslint', 'prettier',
]);
const BACKEND_NODE_PACKAGES = new Set([
  'express', 'koa', 'fastify', '@nestjs/core', '@nestjs/common', '@hapi/hapi', 'restify', 'hapi',
  'socket.io', 'ws', 'prisma', '@prisma/client', 'sequelize', 'typeorm', 'mongoose', 'pg', 'mysql', 'mysql2',
  'sqlite3', 'better-sqlite3', 'redis', 'ioredis', 'jsonwebtoken', 'bcrypt', 'bcryptjs', 'cors', 'helmet',
  'multer', 'body-parser', 'nodemailer', 'node-fetch', 'undici', 'nodemon', 'pm2',
]);

function classifyNodePackages(packages, { hasWeb = false } = {}) {
  const frontend = [];
  const backend = [];
  for (const pkg of packages) {
    if (BACKEND_NODE_PACKAGES.has(pkg)) backend.push(pkg);
    else if (FRONTEND_NODE_PACKAGES.has(pkg) || pkg.startsWith('@types/')) frontend.push(pkg);
    else if (hasWeb) frontend.push(pkg);
    else backend.push(pkg);
  }
  return { frontend: [...new Set(frontend)].sort(), backend: [...new Set(backend)].sort() };
}

// ---------------------------------------------------------------- 工具

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}
async function readJsonSafe(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/') || path.basename(file);

/** 盘点：目录遍历 + 文件分类 + 跳过目录统计。 */
export async function inventory(root, { excludeDirs = [] } = {}) {
  const excluded = new Set(excludeDirs);
  const files = [];
  const skipped = new Map(); // 目录名 → 跳过的文件数（估算）
  const walk = async (dir, depth) => {
    if (files.length >= MAX_FILES || depth > MAX_DEPTH) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excluded.has(relative(root, full))) continue;
        if (SKIP_DIRS.has(entry.name)) {
          skipped.set(entry.name, (skipped.get(entry.name) || 0) + 1);
          continue;
        }
        if (entry.name.startsWith('.') && entry.name !== '.github' && entry.name !== '.gitlab') continue;
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  await walk(root, 0);

  const byLanguage = {};
  const byKind = { source: 0, manifest: 0, docker: 0, compose: 0, script: 0, config: 0, ci: 0, doc: 0, other: 0 };
  const manifests = [];
  const lockfiles = [];
  for (const file of files) {
    if (LOCKFILES.includes(path.basename(file))) lockfiles.push(relative(root, file));
    const base = path.basename(file);
    const rel = relative(root, file);
    const ext = path.extname(base).toLowerCase();
    const language = LANGUAGE_BY_EXT[ext];
    if (language) byLanguage[language] = (byLanguage[language] || 0) + 1;
    const manifestKind = MANIFEST_KINDS.find((item) => item.file === base)
      || (/^requirements.*\.txt$/i.test(base) ? { file: base, ecosystem: 'python' } : null)
      || (/\.(csproj|fsproj|vbproj|slnx?)$/i.test(base) ? { file: base, ecosystem: 'dotnet' } : null);
    if (manifestKind) { manifests.push({ file: rel, ecosystem: manifestKind.ecosystem, kind: base }); byKind.manifest += 1; continue; }
    if (/\.dockerignore$/i.test(base)) { byKind.config += 1; continue; }
    if (/^dockerfile(\..+)?$/i.test(base) || base === 'Containerfile') { byKind.docker += 1; continue; }
    if (/^(docker-)?compose(\.[a-z]+)?\.ya?ml$/i.test(base)) { byKind.compose += 1; continue; }
    if (ext === '.sh' || ext === '.bash' || (base.startsWith('Makefile')) || base === 'Procfile' || base === 'Procfile.dev') { byKind.script += 1; continue; }
    if (/^(\.env(\..+)?|.*\.ya?ml|.*\.toml|.*\.json|.*\.ini|.*\.conf|.*\.properties)$/i.test(base)) { byKind.config += 1; continue; }
    if (rel.startsWith('.github/') || rel.startsWith('.gitlab') || /^(jenkinsfile|\.gitlab-ci\.yml)$/i.test(base)) { byKind.ci += 1; continue; }
    if (ext === '.md' || ext === '.txt' || ext === '.rst') { byKind.doc += 1; continue; }
    if (language) { byKind.source += 1; continue; }
    byKind.other += 1;
  }
  return {
    files, manifests, lockfiles, byLanguage, byKind, skipped,
    total: files.length,
    truncated: files.length >= MAX_FILES,
  };
}

// ---------------------------------------------------------------- 依赖解析

function parseRequirements(text) {
  const names = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line || !/^[a-z0-9]/i.test(line) || /^(?:[^@\s]+[:/]|\S+\.(?:whl|tar\.gz|zip)\b)/i.test(line)) continue;
    const match = /^([A-Za-z0-9_.\-]+)(?:\[[^\]]*\])?/.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}
function parsePipfile(text) {
  const names = [];
  let section = '';
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const at = /^\[([^\]]+)\]$/.exec(line);
    if (at) { section = at[1].toLowerCase(); continue; }
    if (section !== 'packages' && section !== 'dev-packages') continue;
    const match = /^["']?([A-Za-z0-9_.\-]+)["']?\s*=/.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}
// 仅提取待确认的包名。安装阶段由 pip 读取原始清单，不能根据名称重建版本条件。
function namesFromStrings(text) {
  const names = [];
  for (const m of text.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|#[^\r\n]*/g)) {
    const name = (m[1] ?? m[2])?.trim().match(/^[a-z0-9][\w.-]*/i)?.[0];
    if (name) names.push(name);
  }
  return names;
}
function parsePyproject(text) {
  const names = new Set();
  let section = '';
  let reading = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]/.exec(line);
    if (header) { section = header[1]; reading = false; continue; }
    if (section === 'tool.poetry.dependencies') {
      const key = /^["']?([\w.-]+)["']?\s*=/.exec(line)?.[1];
      if (key && key !== 'python') names.add(key);
    } else if (section === 'project') {
      if (/^dependencies\s*=\s*\[/.test(line)) reading = true;
      if (!reading) continue;
      for (const name of namesFromStrings(line)) names.add(name);
      if (/\]\s*(?:#.*)?$/.test(line)) reading = false;
    }
  }
  return [...names];
}
/** conda environment.yml 的 dependencies 列表（只取包名，跳过 pip 子列表里的版本标记）。 */
function parseEnvironmentYml(text) {
  const names = [];
  let inDeps = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (/^dependencies:\s*$/.test(line)) { inDeps = true; continue; }
    if (inDeps && /^[A-Za-z_][A-Za-z0-9_.-]*\s*:/.test(raw) && !/^\s*-/.test(raw)) { inDeps = false; continue; }
    if (!inDeps || !line.startsWith('-')) continue;
    const m = /^-\s*([A-Za-z0-9_.-]+)/.exec(line);
    if (m && !['pip', 'python'].includes(m[1])) names.push(m[1]);
  }
  return [...new Set(names)];
}

/** setup.py 的 install_requires 列表。 */
function parseSetupPy(text) {
  const block = /install_requires\s*=\s*\[((?:"(?:\\.|[^"\\])*"|'[^']*'|[^"'\]])*)\]/.exec(text);
  return [...new Set(namesFromStrings(block?.[1] || ''))];
}

function parsePipInstallText(text) {
  const packages = [];
  const joined = String(text).replace(/\\\r?\n/g, ' ');
  for (const line of joined.split(/\r?\n/)) {
    const at = line.search(/pip\s+install/i);
    if (at < 0) continue;
    const rest = line.slice(at).replace(/^pip\s+install\s*/i, '');
    for (const raw of rest.split(/\s+/)) {
      const token = raw.replace(/^["']|["']$/g, '');
      if (!token || token.startsWith('-') || token === '&&' || token === ';' || token === '|') continue;
      if (/[\\/]/.test(token) || /\.(txt|whl|tar\.gz)$/i.test(token)) continue;
      const name = /^([A-Za-z0-9_.\-]+)/.exec(token)?.[1];
      if (name && /^[A-Za-z]/.test(name)) packages.push(name);
    }
  }
  return [...new Set(packages)];
}

// ---------------------------------------------------------------- 构建/启动/端口/健康/环境变量

function parseDockerfile(text) {
  const info = {
    args: {}, stages: [], froms: [], expose: [], cmd: null, entrypoint: null, workdir: null,
    systemPackages: [], systemByManager: { apt: [], apk: [], yum: [] },
    pipPackages: [], envKeys: [], healthcheck: null,
  };
  const stages = new Map();
  let env = new Map();
  let ownCmd = false;
  const expand = (value) => String(value)
    .replace(/\$\{([A-Z0-9_]+)(:-[^}]*)?\}/gi, (m, name, fallback) => env.get(name) ?? info.args[name] ?? (fallback ? fallback.slice(2) : m))
    .replace(/\$([A-Z0-9_]+)/gi, (m, name) => env.get(name) ?? info.args[name] ?? m);
  const joined = String(text).replace(/\\\r?\n/g, ' ');
  for (const raw of joined.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let m;
    // ARG 要累积（多个 ARG、ARG 在 FROM 前后都可能出现）
    if ((m = /^ARG\s+([A-Z0-9_]+)(?:=(.*))?$/i.exec(line))) {
      if (m[2] !== undefined) info.args[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
      continue;
    }
    // FROM 支持 --platform=... 与 AS 别名；取最后一个 stage 作为运行镜像
    if ((m = /^FROM\s+(--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line))) {
      // 依赖统计覆盖全部阶段，运行命令和端口只继承 FROM 指定的父阶段。
      const previous = info.stages.at(-1)?.as;
      if (previous) {
        const { baseImage, expose, cmd, entrypoint, workdir, healthcheck } = info;
        stages.set(previous.toLowerCase(), { baseImage, expose, cmd, entrypoint, workdir, healthcheck, env });
      }
      env = new Map();
      const image = expand(m[2]);
      const parent = stages.get(image.toLowerCase());
      env = new Map(parent?.env);
      ownCmd = false;
      Object.assign(info, {
        baseImage: parent?.baseImage ?? image, expose: [...(parent?.expose || [])],
        cmd: parent?.cmd ?? null, entrypoint: parent?.entrypoint ?? null,
        workdir: parent?.workdir ?? null, healthcheck: parent?.healthcheck ?? null,
      });
      info.stages.push({ image, as: m[3] || null });
      info.froms.push(image);
      continue;
    }
    if ((m = /^EXPOSE\s+(.+)$/i.exec(line))) {
      for (const token of expand(m[1]).split(/\s+/)) {
        const port = /^(\d+)(?:\/tcp)?$/i.exec(token);
        if (port) info.expose.push(Number(port[1]));
      }
      continue;
    }
    if ((m = /^CMD\s+(.+)$/i.exec(line))) { info.cmd = parseJsonArray(m[1]); ownCmd = true; continue; }
    if ((m = /^ENTRYPOINT\s+(.+)$/i.exec(line))) {
      info.entrypoint = parseJsonArray(m[1]);
      if (!ownCmd) info.cmd = null;
      continue;
    }
    if ((m = /^WORKDIR\s+(.+)$/i.exec(line))) { info.workdir = expand(m[1].trim()); continue; }
    if ((m = /^ENV\s+(.+)$/i.exec(line))) {
      const values = m[1].replace(/^([A-Za-z_]\w*)\s+/, '$1=');
      for (const part of values.split(/\s+/)) {
        const kv = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)/.exec(part);
        if (kv) {
          // 只要环境变量名和 EXPOSE 可用的数值。避免在报告里展开秘密或递归替换长文本。
          const value = expand(kv[2].replace(/^["']|["']$/g, ''));
          env.set(kv[1], /^\d{1,5}$/.test(value) ? value : null);
        }
      }
      continue;
    }
    if (/^HEALTHCHECK\s+NONE$/i.test(line)) { info.healthcheck = null; continue; }
    if ((m = /^HEALTHCHECK\b.*?\bCMD\b(.+)$/i.exec(line))) {
      // 取 URL 的 pathname：http://127.0.0.1:5320/health → /health
      const url = /https?:\/\/[^\s"'\\]+/.exec(m[1]);
      if (url) {
        try { info.healthcheck = new URL(url[0]).pathname || '/'; } catch { info.healthcheck = '/'; }
      } else info.healthcheck = 'tcp';
      continue;
    }
    let manager = null;
    if ((m = /(?:apt-get|apt)\b[^&;|]*?\binstall\b\s+(?:-\S+\s+)*([^&;|]+)/i.exec(line))) manager = 'apt';
    else if ((m = /apk\s+add\s+(?:-\S+\s+)*([^&;|]+)/i.exec(line))) manager = 'apk';
    else if ((m = /yum\s+install\s+(?:-\S+\s+)*([^&;|]+)/i.exec(line))) manager = 'yum';
    if (manager) {
      for (const pkg of m[1].trim().split(/\s+/)) {
        const clean = pkg.replace(/["'\\]/g, '');
        if (!clean || clean.startsWith('-')) continue;
        info.systemPackages.push(clean);
        info.systemByManager[manager].push(clean);
      }
      continue;
    }
    const pip = parsePipInstallText(line);
    if (pip.length) info.pipPackages.push(...pip);
  }
  for (const key of ['apt', 'apk', 'yum']) info.systemByManager[key] = [...new Set(info.systemByManager[key])];
  info.systemPackages = [...new Set(info.systemPackages)];
  info.pipPackages = [...new Set(info.pipPackages)];
  info.envKeys = [...env.keys()];
  info.baseImage ??= null;
  return info;
}
function parseJsonArray(text) {
  const value = String(text).trim();
  if (value.startsWith('[')) {
    try { const arr = JSON.parse(value); return arr.join(' '); } catch { /* 落到下面 */ }
  }
  return value.replace(/^["']|["']$/g, '');
}

function parseCompose(text) {
  const services = [];
  let inServices = false;
  let current = null;
  let inPorts = false;
  let inEnv = false;
  let inEnvFile = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const indent = raw.match(/^(\s*)/)[1].length;
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^services:\s*$/.test(line)) { inServices = true; continue; }
    if (indent === 0 && !/^services:/.test(line)) { inServices = false; current = null; continue; }
    if (!inServices) continue;
    if (indent === 2 && /^([A-Za-z0-9_.-]+):\s*$/.test(line)) { current = { name: line.replace(/:$/, ''), ports: [], env: [], envFiles: [] }; services.push(current); inPorts = false; inEnv = false; inEnvFile = false; continue; }
    if (!current) continue;
    if (indent === 4) {
      inPorts = /^ports:\s*$/.test(line);
      inEnv = /^environment:\s*$/.test(line);
      inEnvFile = /^env_file:\s*$/.test(line);
      if (/^image:\s*(.+)$/.test(line)) current.image = line.replace(/^image:\s*/, '').replace(/["']/g, '').trim();
      if (/^build:\s*(.+)$/.test(line)) current.build = line.replace(/^build:\s*/, '').trim();
      if (/^command:\s*(.+)$/.test(line)) current.command = line.replace(/^command:\s*/, '').replace(/^\[|\]$/g, '').replace(/["']/g, '').trim();
      if ((inEnvFile || inPorts) && /^-\s/.test(line)) {
        const value = line.replace(/^-\s*/, '').replace(/["']/g, '').trim();
        if (inEnvFile) current.envFiles.push(value); else current.ports.push(value);
      }
      continue;
    }
    if (indent >= 6 && inPorts && line.startsWith('-')) current.ports.push(line.replace(/^-\s*/, '').replace(/["']/g, '').trim());
    if (indent >= 6 && inEnvFile && line.startsWith('-')) current.envFiles.push(line.replace(/^-\s*/, '').replace(/["']/g, '').trim());
    // environment 支持两种写法：`- KEY=value` 与 `KEY: value`
    if (indent >= 6 && inEnv) {
      if (line.startsWith('-')) {
        const kv = /^-\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
        if (kv) current.env.push(kv[1]);
      } else {
        const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(line);
        if (kv) current.env.push(kv[1]);
      }
    }
  }
  return services;
}

function parseMakefileNames(text) {
  const names = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*#/.test(line) || line.startsWith('\t')) continue;
    const m = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(?!=)/.exec(line);
    if (m && !['.PHONY', '.DEFAULT', '.SUFFIXES', 'include', 'export', 'if', 'else', 'endif'].includes(m[1])) names.push(m[1]);
  }
  return names;
}

/** 源码级信号：端口、健康路径、环境变量（跨语言）。 */
async function scanSignals(root, sourceFiles) {
  const signals = { ports: [], health: [], envNames: new Set(), envFiles: [], envPort: null, scanned: 0, truncated: false };
  const tools = new Set();
  const loopback = new Set();
  const TEXT_EXT = /\.(mjs|cjs|js|jsx|ts|tsx|py|go|java|kt|rb|ru|php|rs|cs|fs|vb|sh|bash)$/i;
  const textFiles = sourceFiles.filter((file) => TEXT_EXT.test(file));
  const pick = textFiles.slice(0, MAX_SOURCE_SCAN);
  signals.scanned = pick.length;
  signals.truncated = textFiles.length > pick.length;

  for (const file of pick) {
    const base = path.basename(file);
    const text = await readFile(file, 'utf8').catch(() => '');
    if (!text) continue;
    const rel = relative(root, file);
    // 仅记录有限的工具名与监听变量名。不要把脚本内容或环境变量值放进报告。
    for (const m of text.matchAll(/\b(?:run|spawn|execFile)(?:Sync)?\(\s*['"](zip|unzip|pdftoppm|pdfinfo)['"]/g)) tools.add(m[1]);
    if (/\bwhich\(\s*['"](?:pdftoppm|pdfinfo)['"]/.test(text)) tools.add('pdftoppm');
    if (/\b(?:fonts-noto-cjk|Noto (?:Sans|Serif) CJK)\b/i.test(text)) tools.add('fonts-noto-cjk');
    for (const m of text.matchAll(/\bhost\s*:\s*process\.env\.((?:[A-Z_][A-Z_0-9]*_)?HOST)\s*(?:\|\||\?\?)\s*['"](?:127\.0\.0\.1|localhost)['"]/gi)) loopback.add(m[1]);
    // 端口：PORT || N、PORT = N、.listen(N)、port: N、--port N
    const portMatch = /(?:PORT\s*(?:\|\||=)\s*|\.listen\(\s*|port\s*[:=]\s*|--port\s+)(\d{2,5})\b/.exec(text)
      || /(?:InetSocketAddress\(\s*(?:["'][^"'\n]+["']\s*,\s*)?|TcpListener::bind\(\s*["'][^"'\n]+:|\.Run\(\s*"https?:\/\/[^"\n]+:)(\d{2,5})\b/.exec(text);
    if (portMatch) {
      const port = Number(portMatch[1]);
      if (port >= 80 && port <= 65535) signals.ports.push({ value: port, source: `${base} 里的端口`, file: rel });
    }
    // 健康路径：从路由字面量里找含 health/ready/live/ping/status 的路径（不限于固定清单）
    for (const m of text.matchAll(/['"`](\/[A-Za-z0-9_\-./]{0,60}?(?:health|ready|live|ping|status)[A-Za-z0-9_\-/]{0,40})['"`]/gi)) {
      let candidate = m[1].replace(/\/+$/, '') || '/';
      if (!candidate.startsWith('/')) candidate = `/${candidate}`;
      if (candidate.length > 80 || /[$.{}()\[\]*+?]/.test(candidate)) continue;
      signals.health.push({ path: candidate, file: rel });
    }
    // 只收集变量名，忽略默认值。
    for (const m of text.matchAll(/(?:\bENV\.fetch\(|\bENV\[|\bgetenv\(|\$_ENV\[|\benv::var(?:_os)?\(|\bEnvironment\.GetEnvironmentVariable\()\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/process\.env\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/import\.meta\.env\.([A-Z][A-Z0-9_]{2,})/g)) signals.envNames.add(m[1]);
    // 解构：const { A, B = 'x', C: alias } = process.env
    for (const m of text.matchAll(/(?:const|let|var)\s*\{([^}]{1,400})\}\s*=\s*process\.env/g)) {
      for (const part of m[1].split(',')) {
        const name = /^\s*([A-Z][A-Z0-9_]{2,})\b/.exec(part)?.[1];
        if (name) signals.envNames.add(name);
      }
    }
    for (const m of text.matchAll(/os\.environ(?:\.get)?[\[(]\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/os\.getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/os\.Getenv\(\s*"([A-Z][A-Z0-9_]{2,})"/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/os\.LookupEnv\(\s*"([A-Z][A-Z0-9_]{2,})"/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/System\.getenv\(\s*"([A-Z][A-Z0-9_]{2,})"/g)) signals.envNames.add(m[1]);
    for (const m of text.matchAll(/@Value\(\s*"\$\{([A-Z][A-Z0-9_]{2,})/g)) signals.envNames.add(m[1]);
  }
  // .env 样例文件里的变量名（只取名字）；PORT 单独作为端口线索
  const envFiles = (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && /^\.env(\..+)?$/i.test(entry.name) && !/\.(local|production|prod)$/i.test(entry.name))
    .map((entry) => entry.name);
  for (const name of envFiles) {
    const text = await readFile(path.join(root, name), 'utf8').catch(() => '');
    for (const m of text.matchAll(/^([A-Z][A-Z0-9_]{2,})\s*=/gm)) signals.envNames.add(m[1]);
    const port = /^PORT\s*=\s*(\d{2,5})\s*$/m.exec(text);
    if (port && !signals.envPort) signals.envPort = { value: Number(port[1]), source: `.env 的 PORT（${name}）`, file: name };
  }
  signals.envFiles = envFiles;
  signals.tools = [...tools];
  signals.loopback = [...loopback];
  const ignore = new Set(['NODE_ENV', 'PATH', 'HOME', 'PWD', 'PORT', 'HOST', 'TZ', 'DEBUG', 'CI', 'PYTHONUNBUFFERED']);
  signals.envNames = [...signals.envNames].filter((name) => !ignore.has(name)).sort();
  return signals;
}

// 只分析盘点过的普通文件。既不执行 package.json 命令，也不沿脚本参数读取任意路径。
async function nodeRuntimeHints(root, pkg, inventoryResult) {
  const files = new Set(inventoryResult.files);
  const scripts = pkg.scripts || {};
  const localScript = /^node\s+(?:\.\/)?((?:[\w-]+\/)*[\w.-]+\.[cm]?js)$/;
  const scriptBody = async (command) => {
    const local = localScript.exec(command || '');
    if (!local) return String(command || '');
    const file = path.join(root, local[1]);
    return files.has(file) ? readFile(file, 'utf8').catch(() => '') : '';
  };
  const dev = /(?:--watch(?:-path)?\b|\bnodemon\b|\bvite(?:\/bin\/vite\.js)?(?:\s|$|['"])|\b(?:next|nuxt|tsx)\s+(?:dev|watch)\b|\b(?:npm run|pnpm|yarn)\s+dev\b)/;
  // Only switch away from start if the alternate entry exists. Avoid
  // treating comments or a missing preview script as evidence of a dev server.
  const serveEntry = /^(?:node|tsx|ts-node)\s+(?:--tsconfig\s+[\w./-]+\s+)?(?:\.\/)?((?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s)(?:\s|$)/.exec(scripts.serve || '');
  const code = (body) => body.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  const serve = Boolean(scripts.start && serveEntry && files.has(path.join(root, serveEntry[1])) &&
    dev.test(code(await scriptBody(scripts.start))) && !dev.test(scripts.serve) &&
    !dev.test(code(await readFile(path.join(root, serveEntry[1]), 'utf8').catch(() => ''))));
  const python = [];
  let chromium = false;
  const setup = Object.entries(scripts).filter(([name]) => /^setup:[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name));
  for (const [name, command] of setup.slice(0, 32)) {
    const body = await scriptBody(command);
    if (pkg.dependencies?.playwright && /^setup:(?:browser|playwright|chromium)$/.test(name)) {
      const direct = /^(?:npx\s+)?playwright\s+install\s+(?:--with-deps\s+)?chromium\s*$/;
      const wrapper = /playwright\/cli\.js['"][^\n]{0,120}['"]install['"][^\n]{0,80}['"]chromium['"]/;
      if (direct.test(command) || (localScript.test(command) && wrapper.test(body) && !/\b(?:firefox|webkit)\b/.test(body))) chromium = true;
    }
    // 只委托明确管理某个子目录的 venv 脚本。根清单及其他工具继续独立处理。
    if (!localScript.test(command) || !/\bpython3?\b/.test(body) || !/\bvenv\b/.test(body) || !/\bpip\b/.test(body) ||
        !/\binstall\b/.test(body) || !body.includes('requirements.txt')) continue;
    const dirs = new Set(Array.from(body.matchAll(/['"](?:\.\/)?((?:vendor|tools)\/[\w.-]+)(?:\/requirements\.txt)?['"]/g), (m) => m[1]));
    const matches = inventoryResult.manifests.filter(({ file }) => path.posix.basename(file) === 'requirements.txt' && dirs.has(path.posix.dirname(file)));
    if (matches.length !== 1) continue;
    const manifest = matches[0].file;
    const tool = path.posix.basename(path.posix.dirname(manifest));
    if ([tool, 'python', 'venv'].includes(name.slice(6))) python.push({ name, manifest });
  }
  return { serve, chromium, python: python.filter((p) => python.filter((q) => q.manifest === p.manifest).length === 1) };
}

// ---------------------------------------------------------------- 生态与依赖

async function detectEcosystems(root, inventoryResult) {
  const { manifests } = inventoryResult;
  const byEco = new Map();
  for (const manifest of manifests) {
    if (!byEco.has(manifest.ecosystem)) byEco.set(manifest.ecosystem, { id: manifest.ecosystem, label: ECOSYSTEM_LABELS[manifest.ecosystem] || manifest.ecosystem, manifests: [], packages: [], parsed: false, notes: [] });
    const eco = byEco.get(manifest.ecosystem);
    const abs = path.join(root, manifest.file);
    const text = await readFile(abs, 'utf8').catch(() => '');
    let packages = [];
    let parsed = false;
    let note = null;
    try {
      if (manifest.ecosystem === 'node') {
        const pkg = JSON.parse(text);
        packages = [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})];
        if (manifest.file === 'package.json') {
          eco.runtime = await nodeRuntimeHints(root, pkg, inventoryResult);
          const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
          eco.needsSource = Boolean(pkg.workspaces)
            || ['binding.gyp', '.npmrc'].some((name) => inventoryResult.files.includes(path.join(root, name)))
            || Object.values(deps).some((spec) => /^(?:file:|link:|workspace:|\.\.?\/)/.test(spec))
            || Object.keys(pkg.scripts || {}).some((key) => /^(preinstall|install|postinstall|prepublish|preprepare|prepare|postprepare)$/.test(key));
        }
        parsed = true;
        if (pkg.workspaces) note = '检测到 workspaces（monorepo）';
      } else if (manifest.ecosystem === 'python') {
        if (/^requirements.*\.txt$/i.test(manifest.kind)) {
          packages = parseRequirements(text);
          // 约束、递归清单和本地包依赖完整源码树。纯版本约束可单独缓存安装层。
          if (manifest.file === 'requirements.txt') {
            eco.needsSource = text.split(/\r?\n/).some((line) => /^\s*(?:-|\.|\/)|[/\\@]|\.(?:whl|tar\.gz|zip)\b/.test(line.split('#')[0]));
          }
        } else if (manifest.kind === 'Pipfile') packages = parsePipfile(text);
        else if (manifest.kind === 'pyproject.toml') packages = parsePyproject(text);
        else if (/^environment\.ya?ml$/.test(manifest.kind)) packages = parseEnvironmentYml(text);
        else if (manifest.kind === 'setup.py') packages = parseSetupPy(text);
        parsed = packages.length > 0 || ['requirements.txt', 'Pipfile', 'pyproject.toml'].includes(manifest.kind);
        if (!parsed) note = `${manifest.kind} 里没解析出依赖`;
      } else if (manifest.ecosystem === 'go') {
        if (manifest.file === 'go.mod') eco.needsSource = /=>\s+\.\.?\//.test(text);
        // 依赖：require 块/单行里的模块路径；模块名本身不是依赖
        const requires = [...text.matchAll(/^\s*(?:require\s+)?([A-Za-z0-9_.\-]+\.[A-Za-z]{2,}\/[^\s]+)\s+v[0-9]/gm)].map((m) => m[1]);
        packages = [...new Set(requires)];
        parsed = true;
      } else if (manifest.ecosystem === 'java') {
        packages = manifest.kind === 'pom.xml'
          ? [...text.matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/g)]
            .map((m) => /<artifactId>\s*([^<]+?)\s*<\/artifactId>/.exec(m[1])?.[1]).filter(Boolean)
          : [...text.matchAll(/\b(?:implementation|api|compileOnly|runtimeOnly|testImplementation)\s*\(?\s*['"]([^:'"]+:[^:'"]+)/g)].map((m) => m[1]);
        parsed = true;
      } else if (manifest.ecosystem === 'ruby') {
        packages = [...text.matchAll(/^\s*gem\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
        parsed = true;
      } else if (manifest.ecosystem === 'php') {
        const data = JSON.parse(text);
        packages = [...Object.keys(data.require || {}), ...Object.keys(data['require-dev'] || {})];
        parsed = true;
      } else if (manifest.ecosystem === 'rust') {
        let dependencies = false;
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.trim();
          if (line.startsWith('[')) {
            const table = /^\[(?:.*\.)?(?:(?:dev|build)-)?dependencies(?:\.([\w-]+))?\]/.exec(line);
            dependencies = Boolean(table && !table[1]);
            if (table?.[1]) packages.push(table[1]);
          } else if (dependencies) {
            const name = /^["']?([\w-]+)["']?\s*=/.exec(line)?.[1];
            if (name) packages.push(name);
          }
        }
        parsed = true;
      } else if (manifest.ecosystem === 'dotnet') {
        packages = [...text.matchAll(/PackageReference\s+Include="([^"]+)"/g)].map((m) => m[1]);
        parsed = true;
      }
    } catch { parsed = false; note = `${manifest.kind} 解析失败`; }
    eco.manifests.push({ file: manifest.file, kind: manifest.kind, packages, parsed });
    for (const pkg of packages) eco.packages.push(pkg);
    if (note) eco.notes.push(note);
    if (parsed) eco.parsed = true;
  }
  return [...byEco.values()];
}

// ---------------------------------------------------------------- 主入口

/**
 * 完整分析一个代码目录。
 * @param {string} sourceDir 已解包的源码目录
 * @returns {Promise<object>} 分析报告（facts 由 scanSource 从这里推导）
 */
export async function analyzeProject(sourceDir, options = {}) {
  const info = await stat(sourceDir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`不是目录：${sourceDir}`);

  const inventoryResult = await inventory(sourceDir, options);
  const { files, manifests, byLanguage, byKind, skipped } = inventoryResult;

  // Dockerfile / compose / scripts
  const dockerfiles = [];
  for (const file of files) {
    const base = path.basename(file);
    if (/\.dockerignore$/i.test(base) || (!/^dockerfile(\..+)?$/i.test(base) && base !== 'Containerfile')) continue;
    const text = await readFile(file, 'utf8').catch(() => '');
    dockerfiles.push({ file: relative(sourceDir, file), ...parseDockerfile(text), text });
  }
  const composeFiles = [];
  for (const file of files) {
    const base = path.basename(file);
    if (!/^(docker-)?compose(\.[a-z]+)?\.ya?ml$/i.test(base)) continue;
    const text = await readFile(file, 'utf8').catch(() => '');
    composeFiles.push({ file: relative(sourceDir, file), services: parseCompose(text) });
  }
  const procfile = {};
  const makefiles = [];
  for (const file of files) {
    const base = path.basename(file);
    if (/^Procfile(\.dev)?$/i.test(base)) {
      for (const line of (await readFile(file, 'utf8').catch(() => '')).split(/\r?\n/)) {
        const m = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line);
        if (m) procfile[m[1]] = { value: m[2].trim(), file: relative(sourceDir, file) };
      }
    }
    if (/^Makefile$/i.test(base)) {
      const targets = parseMakefileNames(await readFile(file, 'utf8').catch(() => ''));
      if (targets.length) makefiles.push({ file: relative(sourceDir, file), targets });
    }
  }

  // 生态与依赖
  const ecosystems = await detectEcosystems(sourceDir, inventoryResult);

  // 没有 Python 清单（或清单里没解析出包）时，从 Dockerfile 的 pip install 兜底
  const dockerPip = [...new Set(dockerfiles.flatMap((item) => item.pipPackages))];
  if (dockerPip.length) {
    let pythonEco = ecosystems.find((eco) => eco.id === 'python');
    if (!pythonEco) {
      pythonEco = { id: 'python', label: 'Python', manifests: [], packages: [], parsed: true, notes: [], fromDockerfile: true };
      ecosystems.push(pythonEco);
    }
    if (pythonEco.packages.length === 0) {
      pythonEco.packages.push(...dockerPip);
      pythonEco.fromDockerfile = true;
    }
  }
  const python = ecosystems.find((eco) => eco.id === 'python') || { packages: [], manifests: [] };
  // 依赖分层：前端依赖（Node 前端包/构建工具）与后端依赖（Node 后端包 + 其它生态的包）
  const nodeEco = ecosystems.find((eco) => eco.id === 'node');
  const hasWeb = (byLanguage.web || 0) > 0
    || files.some((file) => /(^|\/)(frontend|web|client|ui|public)(\/|$)|(^|\/)index\.html?$/i.test(relative(sourceDir, file)));
  const nodeSplit = classifyNodePackages(nodeEco?.packages || [], { hasWeb });
  const backendSet = new Set(nodeSplit.backend);
  for (const eco of ecosystems) {
    if (eco.id === 'node') continue;
    for (const pkg of eco.packages) backendSet.add(pkg);
  }
  const backendPackages = [...backendSet].sort();
  const otherEcoLabels = ecosystems.filter((eco) => eco.id !== 'node').map((eco) => eco.label);
  const systemPackages = new Map(); // pkg → 来源文件列表
  const systemByManager = { apt: new Set(), apk: new Set(), yum: new Set() };
  const addSystem = (proto, sourceFile) => {
    for (const pkg of proto.systemPackages) {
      if (!systemPackages.has(pkg)) systemPackages.set(pkg, []);
      systemPackages.get(pkg).push(sourceFile);
      for (const manager of ['apt', 'apk', 'yum']) if (proto.systemByManager?.[manager]?.includes(pkg)) systemByManager[manager].add(pkg);
    }
  };
  for (const dockerfile of dockerfiles) addSystem(dockerfile, dockerfile.file);
  // 没有 Dockerfile 时，从 shell 脚本里找 apt/apk 安装
  if (systemPackages.size === 0) {
    for (const file of files) {
      if (!/\.(sh|bash)$/i.test(file)) continue;
      const text = await readFile(file, 'utf8').catch(() => '');
      addSystem(parseDockerfile(`FROM x\n${text}`), relative(sourceDir, file));
    }
  }

  // 源码信号（端口/健康/环境变量）
  const signals = await scanSignals(sourceDir, files);

  // 端口/健康候选（Dockerfile / compose 优先级高于源码）
  const ports = [];
  for (const dockerfile of dockerfiles) for (const port of dockerfile.expose) ports.push({ value: port, source: `Dockerfile 的 EXPOSE（${dockerfile.file}）`, file: dockerfile.file });
  for (const compose of composeFiles) {
    for (const service of compose.services) {
      for (const mapping of service.ports) {
        const m = /:(\d+)\s*$/.exec(mapping) || /^(\d+)/.exec(mapping);
        if (m) ports.push({ value: Number(m[2] || m[1]), source: `compose 端口映射（${compose.file}）`, file: compose.file });
      }
    }
  }
  if (signals.envPort) ports.push(signals.envPort);
  for (const item of signals.ports) ports.push(item);

  // 健康检查候选：Dockerfile HEALTHCHECK 优先；其次按「规范度」排序的路由候选
  const health = [];
  const seenHealth = new Set();
  const pushHealth = (item) => {
    if (!item || seenHealth.has(item.path)) return;
    seenHealth.add(item.path);
    health.push(item);
  };
  for (const dockerfile of dockerfiles) if (dockerfile.healthcheck && dockerfile.healthcheck !== 'tcp') pushHealth({ path: dockerfile.healthcheck, file: dockerfile.file });
  const healthByPath = new Map();
  for (const item of signals.health) if (!healthByPath.has(item.path)) healthByPath.set(item.path, item.file);
  const rank = (value) => { const at = HEALTH_HINTS.indexOf(value); return at >= 0 ? at : 100; };
  for (const [value, file] of [...healthByPath.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))) {
    pushHealth({ path: value, file });
  }

  // 环境变量：源码 + Dockerfile ENV + compose environment + .env* 样例
  const envNames = new Set(signals.envNames);
  for (const dockerfile of dockerfiles) for (const key of dockerfile.envKeys) envNames.add(key);
  for (const compose of composeFiles) for (const service of compose.services) for (const key of service.env) envNames.add(key);
  // 这些是构建/运行时通用变量，不是项目自己要确认的配置
  const IGNORE_ENV = new Set(['NODE_ENV', 'PATH', 'HOME', 'PWD', 'PORT', 'HOST', 'TZ', 'DEBUG', 'CI', 'PYTHONUNBUFFERED', 'PLAYWRIGHT_BROWSERS_PATH', 'DEBIAN_FRONTEND', 'LANG', 'LC_ALL', 'TMPDIR']);
  const envNamesList = [...envNames].filter((name) => !IGNORE_ENV.has(name)).sort();

  // 命令线索
  const commands = { start: [], build: [], install: [] };
  const addCommand = (bucket, value, source) => { if (value && !commands[bucket].some((item) => item.value === value)) commands[bucket].push({ value, source }); };
  for (const dockerfile of dockerfiles) {
    if (dockerfile.cmd) addCommand('start', dockerfile.cmd, `Dockerfile 的 CMD（${dockerfile.file}）`);
    if (dockerfile.entrypoint) addCommand('start', dockerfile.entrypoint, `Dockerfile 的 ENTRYPOINT（${dockerfile.file}）`);
  }
  for (const compose of composeFiles) for (const service of compose.services) if (service.command) addCommand('start', service.command, `compose 的 command（${compose.file}）`);
  for (const [name, item] of Object.entries(procfile)) addCommand('start', item.value, `Procfile 的 ${name}`);
  for (const pkg of ecosystems.find((eco) => eco.id === 'node')?.manifests || []) {
    const data = await readJsonSafe(path.join(sourceDir, pkg.file));
    for (const [name, command] of Object.entries(data?.scripts || {})) {
      if (name === 'start' || name === 'serve') addCommand('start', command, `${pkg.file} 的 ${name} 脚本`);
      if (name === 'build') addCommand('build', command, `${pkg.file} 的 build 脚本`);
    }
  }

  // 覆盖报告
  const unparsed = [];
  for (const eco of ecosystems) {
    for (const manifest of eco.manifests) {
      if (!manifest.parsed) unparsed.push({ file: manifest.file, reason: `${eco.label} 依赖未解析` });
    }
    for (const note of eco.notes) unparsed.push({ ecosystem: eco.label, reason: note });
  }
  const languages = Object.entries(byLanguage).sort((a, b) => b[1] - a[1]).map(([language, count]) => ({ language, count }));
  const limitations = [];
  if (inventoryResult.truncated) limitations.push(`文件数超过 ${MAX_FILES}，只盘点了前 ${MAX_FILES} 个`);
  if (signals.truncated) limitations.push(`源码级扫描（端口/健康/环境变量）只读了前 ${MAX_SOURCE_SCAN} 个文件（共 ${signals.scanned + (signals.truncated ? 1 : 0)} 个候选）`);
  if (dockerfiles.length === 0) limitations.push('没有 Dockerfile：构建方式由工具按技术栈推断');
  if (skipped.size) limitations.push(`跳过目录：${[...skipped.keys()].join('、')}（依赖/产物/缓存不算项目源码）`);
  const coverage = {
    scannedFiles: files.length,
    scannedDirs: skipped.size + 1,
    byKind,
    languages,
    ecosystems: ecosystems.map((eco) => ({ id: eco.id, label: eco.label, manifests: eco.manifests.length, parsed: eco.parsed })),
    manifests: manifests.length,
    lockfiles: inventoryResult.lockfiles,
    signalsScanned: signals.scanned,
    unparsed,
    limitations,
    truncated: inventoryResult.truncated,
  };

  return {
    root: sourceDir,
    files: { total: files.length, byKind, byLanguage, skipped: Object.fromEntries(skipped) },
    ecosystems,
    dependencies: {
      node: { needsSource: Boolean(nodeEco?.needsSource), runtime: nodeEco?.runtime },
      go: { needsSource: Boolean(ecosystems.find((eco) => eco.id === 'go')?.needsSource) },
      python: { packages: [...new Set(python.packages)], manifests: python.manifests.map((m) => m.file), needsSource: Boolean(python.needsSource) },
      frontend: { packages: nodeSplit.frontend, source: nodeSplit.frontend.length ? 'package.json 依赖（前端包/构建工具）' : '' },
      backend: {
        packages: backendPackages,
        source: [
          nodeSplit.backend.length ? `Node 后端依赖 ${nodeSplit.backend.length} 个` : '',
          otherEcoLabels.length ? `其他生态：${otherEcoLabels.join('、')}` : '',
        ].filter(Boolean).join('；'),
      },
      system: {
        packages: [...systemPackages.keys()],
        sources: [...new Set([...systemPackages.values()].flat())],
        byManager: { apt: [...systemByManager.apt], apk: [...systemByManager.apk], yum: [...systemByManager.yum] },
      },
    },
    lockfiles: inventoryResult.lockfiles,
    dockerfiles: dockerfiles.map(({ text, ...rest }) => rest),
    compose: composeFiles,
    procfile,
    makefiles,
    commands,
    signals: { ports, health, envNames: envNamesList, envFiles: signals.envFiles, scanned: signals.scanned, truncated: signals.truncated,
      tools: signals.tools, loopback: signals.loopback },
    coverage,
  };
}
