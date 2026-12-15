import { secretRun } from './inputs.mjs';
import { templates } from './templates.mjs';
// 从计划生成 Dockerfile 与 .dockerignore。
// 只在「用户没有 Dockerfile」或「明确要求重新生成」时使用。
import path from 'node:path';
import { mkdir, cp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { exists } from '../lib/fs.mjs';
import { pythonInstallCommand } from './python.mjs';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'output', 'coverage', '.cache', '__pycache__', '.venv', 'venv', 'target', '.next', '.nuxt', '.DS_Store']);

/** `RUN` 一条 shell 命令，处理好引号。 */
const run = (command) => 'RUN ' + JSON.stringify(['sh', '-c', command]);

/** 命令行数组形式，避免 docker 的 shell 拆词问题。 */
function jsonCmd(command) {
  return `CMD ["sh", "-c", ${JSON.stringify(command)}]`;
}

/** 基础镜像属于哪个包管理器家族。 */
export function baseFamily(base) {
  const value = String(base || '').toLowerCase();
  if (/alpine|musl/.test(value)) return 'alpine';
  if (/(debian|bookworm|bullseye|buster|trixie|slim|ubuntu)/.test(value) || /(?:^|\/)(?:node|python|golang):[\d.]+$/.test(value)) return 'debian';
  if (/(?:^|\/)(?:eclipse-temurin:\d+-(?:jdk|jre)|maven:[\d.]+-eclipse-temurin-\d+|gradle:[\d.]+-jdk\d+)$/.test(value)) return 'debian';
  return 'unknown';
}

// 常见包名对照：只收把握大的映射；映射不了的包不会硬装，而是在 Dockerfile 里写明。
const APT_TO_APK = {
  'build-essential': 'build-base',
  'python3-pip': 'py3-pip',
  'python3-dev': 'python3-dev',
  'python3': 'python3',
  'libglib2.0-0': 'glib',
  'libgomp1': 'libgomp',
  'pkg-config': 'pkgconfig',
  'libssl-dev': 'openssl-dev',
  'ca-certificates': 'ca-certificates',
  'tzdata': 'tzdata',
  'git': 'git',
  'curl': 'curl',
  'ffmpeg': 'ffmpeg',
  'poppler-utils': 'poppler-utils',
};
const APK_TO_APT = {
  'build-base': 'build-essential',
  'py3-pip': 'python3-pip',
  'python3-dev': 'python3-dev',
  'python3': 'python3',
  'glib': 'libglib2.0-0',
  'libgomp': 'libgomp1',
  'pkgconfig': 'pkg-config',
  'openssl-dev': 'libssl-dev',
  'ca-certificates': 'ca-certificates',
  'tzdata': 'tzdata',
  'git': 'git',
  'curl': 'curl',
  'ffmpeg': 'ffmpeg',
  'poppler-utils': 'poppler-utils',
};

/** 把扫描到的系统包翻译成目标基础镜像的包管理器能装的名字；装不了的单独列出来。 */
function translateSystem(plan, family) {
  const manager = plan.systemByManager || { apt: [], apk: [], yum: [] };
  const install = [];
  const skipped = [];
  if (family === 'alpine') {
    install.push(...(manager.apk || []));
    for (const pkg of manager.apt || []) {
      const mapped = APT_TO_APK[pkg];
      if (mapped) install.push(mapped); else skipped.push({ pkg, from: 'apt' });
    }
    for (const pkg of manager.yum || []) skipped.push({ pkg, from: 'yum' });
  } else if (family === 'debian') {
    install.push(...(manager.apt || []));
    for (const pkg of manager.apk || []) {
      const mapped = APK_TO_APT[pkg];
      if (mapped) install.push(mapped); else skipped.push({ pkg, from: 'apk' });
    }
    for (const pkg of manager.yum || []) skipped.push({ pkg, from: 'yum' });
  } else {
    for (const [from, list] of Object.entries(manager)) for (const pkg of list || []) skipped.push({ pkg, from });
  }
  return { install: [...new Set(install)], skipped };
}

/** 人工改过 systemPackages 时以人工清单为准（按目标镜像翻译常见包名，其余原样装）；否则用扫描结果。 */
function effectiveSystem(plan, family) {
  if (!plan.systemEdited) return translateSystem(plan, family);
  const edited = plan.value('systemPackages') || [];
  if (family === 'alpine') return { install: [...new Set(edited.map((pkg) => APT_TO_APK[pkg] || pkg))], skipped: [] };
  if (family === 'debian') return { install: [...new Set(edited.map((pkg) => APK_TO_APT[pkg] || pkg))], skipped: [] };
  return { install: [], skipped: edited.map((pkg) => ({ pkg, from: 'edited' })) };
}

function systemInstall(plan, family, extras = []) {
  const { install } = effectiveSystem(plan, family);
  const packages = [...new Set([...install, ...extras])];
  if (!packages.length) return null;
  if (family === 'alpine') return `RUN apk add --no-cache ${packages.map(shellWord).join(' ')}`;
  if (family === 'debian') return `RUN apt-get update && apt-get install -y --no-install-recommends ${packages.map(shellWord).join(' ')} && rm -rf /var/lib/apt/lists/*`;
  return null;
}

/** 说清楚哪些包没装（无法翻译 / 包管理器不匹配），避免「以为装了」。 */
function uninstallableNote(plan, family) {
  const { skipped } = effectiveSystem(plan, family);
  if (!skipped.length) return null;
  const origin = family === 'alpine' ? 'apt' : family === 'debian' ? 'apk' : '';
  const names = skipped.map((item) => `${item.pkg}${item.from !== origin ? `（${item.from}）` : ''}`).join(' ');
  return `# 注意：以下系统包未在 ${family} 基础镜像上安装（无法自动翻译）：${names}`;
}

export function systemPackageNote(plan) {
  return uninstallableNote(plan, baseFamily(plan.value('baseImage')))?.replace(/^# 注意：/, '') || null;
}

/** 文件名、包名和版本约束按单个参数传递，比较符和 extras 不应被 shell 展开。 */
function shellWord(word) {
  if (/[\0\r\n]/.test(word)) throw new Error('包名或路径不能换行');
  if (/^[a-zA-Z0-9_+@./:=~-]+$/.test(word)) return word;
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

function pythonOverrides(names) {
  if (!names.length) return null;
  if (names.some((item) => item.startsWith('-'))) throw new Error('Python 清单只能填包名或版本约束，安装参数请用 --install');
  return 'RUN python3 -m pip install --no-cache-dir ' + names.map(shellWord).join(' ');
}

// 一个目录只选一种安装方式。直接在清单所在目录运行，保留嵌套 -r/-c 和本地路径语义。
function auxiliaryPython(plan, lines) {
  const groups = new Map();
  for (const file of plan.pythonManifests || []) {
    const dir = path.posix.dirname(file);
    if (dir === '.' && plan.stack === 'python') continue;
    if (dir !== '.' && plan.pythonNeedsSource) continue;
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(path.posix.basename(file));
  }
  for (const [dir, files] of groups) {
    if (plan.pythonLocks?.includes(path.posix.join(dir, 'Pipfile.lock'))) files.push('Pipfile.lock');
    const install = pythonInstallCommand(files);
    if (!install) {
      lines.push(`# 未自动安装 ${shellWord(dir)} 中的 Python 清单，请选择对应环境或使用自有 Dockerfile`);
      continue;
    }
    // Node 系统包安装的 pip 命令可能只叫 pip3，统一通过 Python 模块调用。
    const cd = dir === '.' ? '' : `cd ${shellWord('./' + dir)} && `;
    lines.push('RUN ' + cd + install.replace(/^pip /, 'python3 -m pip '));
  }
}

function systemSteps(plan, family, extras = []) {
  return [uninstallableNote(plan, family), systemInstall(plan, family, extras)].filter(Boolean);
}

function nodeDockerfile(plan, lockfiles, family, lines, installRun) {
  const v = (key) => plan.value(key);
  const install = v('installCommand');
  const compile = v('buildCommand');
  const start = v('startCommand') || 'npm start';
  const py = v('pythonPackages') || [];
  const needPython = py.length > 0 || (!plan.pythonEdited && plan.pythonManifests?.length > 0);
  const extras = needPython
    ? (family === 'alpine' ? ['python3', 'py3-pip'] : family === 'debian' ? ['python3', 'python3-pip'] : [])
    : [];
  const toolchain = systemSteps(plan, family, extras);
  const corepack = [install, compile, start, v('testCommand')].some((cmd) => /\b(pnpm|yarn)\b/.test(cmd));
  if (corepack) {
    // 两个阶段都需要 shim，包管理器下载缓存随 /app 从安装阶段复制过去。
    toolchain.push('ENV COREPACK_HOME=/app/.corepack',
      'RUN (command -v corepack >/dev/null || npm install --global corepack) && corepack enable');
  }
  const base = `FROM ${v('baseImage')}`;
  lines.push(base + ' AS deps', 'WORKDIR /app', ...toolchain);
  // 工作区、本地依赖、安装脚本和自定义命令需要完整源码，普通 npm 工程复用锁文件层。
  const whole = corepack || plan.edited?.includes('installCommand') || plan.nodeNeedsSource;
  if (whole) {
    lines.push('COPY . .');
  } else {
    lines.push('COPY package.json ./');
    for (const name of ['package-lock.json', 'npm-shrinkwrap.json']) {
      if (lockfiles.includes(name)) lines.push(`COPY ${name} ./`);
    }
  }
  if (install) lines.push(installRun(install));
  lines.push('RUN mkdir -p /app/node_modules', '', base, 'WORKDIR /app', ...toolchain);
  // workspace 的本地链接、Yarn PnP 及 postinstall 生成物不能只复制 node_modules。
  lines.push(whole ? 'COPY --from=deps /app/ ./' : 'COPY --from=deps /app/node_modules ./node_modules');
  if (!whole) lines.push('COPY . .');
  if (needPython) {
    lines.push('ENV PIP_BREAK_SYSTEM_PACKAGES=1');
    if (plan.pythonEdited || !plan.pythonManifests?.length) lines.push(pythonOverrides(py));
    else auxiliaryPython(plan, lines);
  }
  if (compile) lines.push(run(compile));
  lines.push('ENV NODE_ENV=production', `ENV PORT=${v('port')}`, `EXPOSE ${v('port')}`, jsonCmd(start));
}

function pythonDockerfile(plan, family, lines, installRun) {
  const v = (key) => plan.value(key);
  const install = v('installCommand');
  lines.push(`FROM ${v('baseImage')}`, 'WORKDIR /app', 'ENV PYTHONUNBUFFERED=1', ...systemSteps(plan, family));
  // 单一 requirements.txt 且未引用本地依赖时，才可复用依赖层。
  const cacheable = !plan.pythonEdited && !plan.pythonNeedsSource &&
    install === 'pip install --no-cache-dir -r requirements.txt' && !plan.edited?.includes('installCommand');
  if (cacheable) lines.push('COPY requirements.txt ./', installRun(install));
  lines.push('COPY . .');
  if (plan.pythonEdited) {
    const override = pythonOverrides(v('pythonPackages') || []);
    if (override) lines.push(override);
  } else {
    if (install && !cacheable) lines.push(installRun(install));
    // 纯版本清单之外还可能有独立工具。主清单已有相对引用时不能跨目录重复安装。
    if (!install || cacheable) auxiliaryPython(plan, lines);
  }
  if (v('buildCommand')) lines.push(run(v('buildCommand')));
  lines.push(`ENV PORT=${v('port')}`, `EXPOSE ${v('port')}`, jsonCmd(v('startCommand') || 'python main.py'));
}

/** 根据已确认的计划渲染镜像，保留原始清单和用户覆盖。 */
export function renderDockerfile(plan, { lockfiles = [], secretIds = [] } = {}) {
  const installRun = (command) => secretRun(run(command), secretIds);
  const v = (key) => plan.value(key);
  const base = v('baseImage');
  const port = v('port');
  const family = baseFamily(base);
  const label = String(v('stackLabel') || plan.stack).replace(/[\r\n]/g, ' ');
  const lines = ['# 由 docker-build 自动生成', `# 类型：${label}；如需完全自控，请在源码里放一个 Dockerfile 并重新扫描。`];

  if (templates[plan.stack]) {
    templates[plan.stack].render({ plan, meta: plan.templateMeta, lines, run, buildRun: installRun, jsonCmd, systemSteps, family });
  } else if (plan.stack === 'node') {
    nodeDockerfile(plan, lockfiles, family, lines, installRun);
  } else if (plan.stack === 'python') {
    pythonDockerfile(plan, family, lines, installRun);
  } else if (plan.stack === 'go') {
    // build 是测试容器的显式目标，保留 Go、源码、模块和测试数据。
    const manager = plan.systemByManager || {};
    const aptOnly = !plan.systemEdited && manager.apt?.length && !manager.apk?.length;
    const useDebian = aptOnly || family === 'debian';
    const minimal = !v('systemPackages')?.length &&
      !plan.edited?.some((key) => key === 'buildCommand' || key === 'startCommand') &&
      v('startCommand') === '/app/server';
    lines.push(`FROM ${base} AS build`, 'WORKDIR /app', ...systemSteps(plan, family));
    if (minimal) lines.push('ENV CGO_ENABLED=0 GOFLAGS=-tags=timetzdata');
    const install = v('installCommand');
    if (install === 'go mod download' && !plan.goNeedsSource) {
      lines.push('COPY go.mod ./');
      if (lockfiles.includes('go.sum')) lines.push('COPY go.sum ./');
      lines.push(run(install), 'COPY . .');
    } else {
      lines.push('COPY . .');
      if (install) lines.push(run(install));
    }
    lines.push(run(v('buildCommand') || 'go build -o /app/server .'));
    if (minimal) {
      lines.push('', 'FROM scratch',
        'COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt');
    } else {
      lines.push('', useDebian ? 'FROM debian:bookworm-slim' : 'FROM alpine:3.20');
      lines.push(...systemSteps(plan, useDebian ? 'debian' : 'alpine', ['ca-certificates', 'tzdata']));
    }
    lines.push('WORKDIR /app', 'COPY --from=build /app/server /app/server', `ENV PORT=${port}`, `EXPOSE ${port}`);
    const start = v('startCommand') || '/app/server';
    lines.push(start === '/app/server' ? 'CMD ["/app/server"]' : jsonCmd(start));
  } else if (plan.stack === 'static') {
    lines.push(`FROM ${base}`, ...systemSteps(plan, family), 'WORKDIR /usr/share/nginx/html', 'COPY . /usr/share/nginx/html/');
    if (v('installCommand')) lines.push(run(v('installCommand')));
    if (v('buildCommand')) lines.push(run(v('buildCommand')));
    if (Number(port) !== 80) {
      lines.push(`RUN printf '%s\\n' 'server { listen ${port}; server_name _; root /usr/share/nginx/html; index index.html; }' > /etc/nginx/conf.d/default.conf`);
    }
    lines.push(`EXPOSE ${port}`);
    if (v('startCommand')) lines.push(jsonCmd(v('startCommand')));
  } else {
    lines.push(`FROM ${base}`, 'WORKDIR /app', ...systemSteps(plan, family), 'COPY . .');
    if (v('installCommand')) lines.push(run(v('installCommand')));
    if (v('buildCommand')) lines.push(run(v('buildCommand')));
    lines.push(`EXPOSE ${port}`, jsonCmd(v('startCommand')));
  }
  return lines.join('\n') + '\n';
}

export const DEFAULT_DOCKERIGNORE = [
  'node_modules', '.git', '.gitignore', 'dist', 'build', 'out', 'output', 'coverage',
  '.cache', '__pycache__', '.venv', 'venv', 'target', '.next', '.nuxt', '.DS_Store',
  '*.log', '.env', '.env.*', '*.tar', '*.tar.gz', '*.zip',
  'Dockerfile', 'Dockerfile.auto', '.dockerignore',
].join('\n') + '\n';

/** 默认排除项 + 用户自己的 .dockerignore（去重、保留用户原规则）。 */
export function mergeDockerignore(baseText, userText) {
  const seen = new Set();
  const lines = [];
  for (const line of String(baseText).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    lines.push(trimmed);
  }
  const extra = String(userText || '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  // 最后一个匹配规则胜出。用户规则中有反向模式时不得按文本全局去重。
  const added = extra.some((line) => line.startsWith('!')) ? extra : extra.filter((line) => !seen.has(line));
  if (added.length) lines.push('', '# 以下来自源码里的 .dockerignore', ...added);
  return lines.join('\n') + '\n';
}

// stat 跟随符号链接。用设备号和 inode 识别同一个文件的别名，无需读取 env 内容。
async function fileInfo(file) {
  try {
    return await stat(file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// 只对能直接定位的 COPY 本地输入给出预检提示。变量、通配、跨阶段和 heredoc 交给 Docker 解释。
async function missingCopyNotes(context, text) {
  const notes = new Set();
  for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const match = /^\s*COPY\s+(.+)$/i.exec(line);
    if (!match || /(?:^|\s)--from(?:=|\s)|<<|\$/.test(match[1])) continue;
    const args = match[1].replace(/^(?:--[\w-]+(?:=\S+)?\s+)+/, '').trim();
    let parts;
    if (args.startsWith('[')) {
      try { parts = JSON.parse(args); } catch { continue; }
    } else {
      if (/['"\\]/.test(args)) continue;
      parts = args.split(/\s+/);
    }
    if (!Array.isArray(parts)) continue;
    for (const input of parts.slice(0, -1)) {
      if (typeof input !== 'string' || /[*?\[\]\\]/.test(input) || input.split('/').includes('..')) continue;
      const file = path.join(context, input.replace(/^\/+/, ''));
      if (!await exists(file)) notes.add(`COPY 缺少输入 ${input}，请检查构建根目录、生成产物和忽略规则`);
    }
  }
  return [...notes];
}

/** 只读复制源码。未提供生成文本时沿用源码的 Dockerfile。 */
export async function stageContext({ sourceDir, dockerfileText, envFile = null, secretFiles = [], excludeDirs = [] }) {
  const own = dockerfileText == null;
  const excluded = new Set(excludeDirs);
  const env = envFile ? await fileInfo(envFile) : null;
  if (envFile && !env?.isFile()) throw new Error(`env 文件不存在或不是文件：${envFile}`);
  if (env?.ino === 0n) throw new Error('无法确认运行时 env 文件身份，已停止构建');
  const protectedFiles = env ? [env] : [];
  for (const file of secretFiles) {
    const info = await fileInfo(file);
    if (!info?.isFile() || !info.ino) throw new Error('无法核对构建凭据文件，已停止构建');
    protectedFiles.push(info);
  }
  const isProtected = async (file) => {
    const info = await fileInfo(file);
    return info && protectedFiles.some((p) => info.dev === p.dev && info.ino === p.ino);
  };
  const original = path.join(sourceDir, 'Dockerfile');
  const ignore = path.join(sourceDir, '.dockerignore');
  if (protectedFiles.length && (await isProtected(original) || await isProtected(ignore) || (own && await isProtected(original + '.dockerignore')))) {
    throw new Error('运行时 env 文件或构建凭据与 Dockerfile 或 .dockerignore 冲突，请分开存放');
  }
  const text = dockerfileText ?? await readFile(original, 'utf8');
  // 使用项目原生 Dockerfile 名称，让 Docker 自动遵循 Dockerfile.dockerignore 优先级。
  const userIgnore = await readFile(ignore, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const merged = own ? userIgnore : mergeDockerignore(DEFAULT_DOCKERIGNORE, userIgnore ?? '');
  const root = await mkdtempSafe();
  const context = path.join(root, 'context');
  const dockerfilePath = path.join(context, own ? 'Dockerfile' : 'Dockerfile.auto');
  const ignorePath = path.join(context, '.dockerignore');
  const cleanup = () => rm(root, { recursive: true, force: true });
  try {
    await mkdir(context);
    await cp(sourceDir, context, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      filter: async (src, dest) => {
        if (dest === context) return true;
        if (dest === dockerfilePath || dest === ignorePath) return false;
        if (!own && dest === dockerfilePath + '.dockerignore') return false;
        if (excluded.has(path.relative(context, dest).split(path.sep).join('/'))) return false;
        const name = path.basename(src);
        // 首次构建可能尚未指定 env。复制前排除，避免被 .dockerignore 的反向规则重新纳入。
        if (name === '.git' || (!own && SKIP.has(name)) || /\.env$|^\.env\./i.test(name)) return false;
        if (!own && /^(?:\.m2|\.gradle)$/i.test(name)) return false;
        if (!own && /^(?:\.npmrc|\.pypirc|pip\.conf|pip\.ini|\.netrc|_netrc)$/i.test(name)) return false;
        return !protectedFiles.length || !(await isProtected(src));
      },
    });
    if (merged !== null) await writeFile(ignorePath, merged, { flag: 'wx' });
    await writeFile(dockerfilePath, text, { flag: 'wx' });
    const notes = own ? await missingCopyNotes(context, text) : [];
    return { context, dockerfilePath, cleanup, notes };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function mkdtempSafe() {
  const { mkdtemp } = await import('node:fs/promises');
  return mkdtemp(path.join(tmpdir(), 'tc-ctx-'));
}

/** 源码里实际存在哪些锁文件（给 Dockerfile 生成用）。 */
export async function detectLockfiles(sourceDir) {
  const names = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'go.sum', 'requirements.txt', 'pyproject.toml'];
  const found = [];
  for (const name of names) if (await exists(path.join(sourceDir, name))) found.push(name);
  return found;
}
