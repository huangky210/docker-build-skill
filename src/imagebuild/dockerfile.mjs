// 从计划生成 Dockerfile 与 .dockerignore。
// 只在「用户没有 Dockerfile」或「明确要求重新生成」时使用。
import path from 'node:path';
import { mkdir, cp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { exists } from '../lib/fs.mjs';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'output', 'coverage', '.cache', '__pycache__', '.venv', 'venv', 'target', '.next', '.nuxt', '.DS_Store', '.env', '.env.local']);

/** `RUN` 一条 shell 命令，处理好引号。 */
const run = (command) => `RUN sh -c ${JSON.stringify(command)}`;

/** 命令行数组形式，避免 docker 的 shell 拆词问题。 */
function jsonCmd(command) {
  return `CMD ["sh", "-c", ${JSON.stringify(command)}]`;
}

/** 基础镜像属于哪个包管理器家族。 */
function baseFamily(base) {
  const value = String(base || '').toLowerCase();
  if (/alpine|musl/.test(value)) return 'alpine';
  if (/(debian|bookworm|bullseye|buster|slim|ubuntu)/.test(value)) return 'debian';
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
  if (family === 'alpine') return `RUN apk add --no-cache ${packages.join(' ')}`;
  if (family === 'debian') return `RUN apt-get update && apt-get install -y --no-install-recommends ${packages.join(' ')} && rm -rf /var/lib/apt/lists/*`;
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

/** Python 清单相对构建上下文根目录的路径（上下文 = 栈根）。 */
function pythonRequirements(plan, stackRoot = '') {
  const root = stackRoot || '';
  const out = [];
  for (const manifest of plan.pythonManifests || []) {
    const rel = path.posix.relative(root, manifest);
    if (!rel || rel.startsWith('..') || rel === 'requirements.txt') continue;
    out.push(rel);
  }
  return [...new Set(out)];
}

/**
 * 渲染 Dockerfile。
 * @param {object} plan buildPlan() 的结果
 */
export function renderDockerfile(plan, { lockfiles = [] } = {}) {
  const v = (key) => plan.value(key);
  const has = (name) => lockfiles.includes(name);
  const base = v('baseImage');
  const port = v('port');
  const stack = plan.stack;
  const family = baseFamily(base);
  const stackRoot = plan.stackRoot || '';
  const pythonPackages = v('pythonPackages') || [];
  const lines = [];
  const stackLabel = plan.items.find((item) => item.key === 'stackLabel')?.value || plan.stack;
  lines.push(`# 由 docker-build 自动生成（${new Date().toISOString().slice(0, 19)}Z）`);
  lines.push(`# 类型：${stackLabel}；如需完全自控，请在源码里放一个 Dockerfile 并重新扫描。`);
  if (pythonPackages.length && stack !== 'python') {
    lines.push(`# 检测到 Python 依赖 ${pythonPackages.length} 个（${(plan.pythonManifests || []).join('、') || 'Dockerfile pip install'}），会按下面的步骤安装。`);
  }

  if (stack === 'node') {
    const install = v('installCommand');
    const build = v('buildCommand');
    const start = v('startCommand') || 'npm start';
    const manager = /pnpm/.test(String(install)) ? 'pnpm' : /yarn/.test(String(install)) ? 'yarn' : 'npm';
    lines.push(`FROM ${base} AS deps`);
    lines.push('WORKDIR /app');
    if (manager !== 'npm') lines.push(`RUN corepack enable`);
    lines.push('COPY package.json ./');
    for (const name of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
      if (has(name)) lines.push(`COPY ${name} ./`);
    }
    if (install) lines.push(run(install));
    // 没有依赖时 npm 不会创建 node_modules，下一阶段 COPY 会失败
    lines.push('RUN mkdir -p /app/node_modules');
    lines.push('');
    lines.push(`FROM ${base}`);
    lines.push('WORKDIR /app');
    lines.push('ENV NODE_ENV=production');
    lines.push('COPY --from=deps /app/node_modules ./node_modules');
    lines.push('COPY . .');
    // 扫描到的系统包 + Python 依赖（monorepo 里 Node 前端 + Python 后端的情况）
    const requirements = pythonRequirements(plan, stackRoot);
    const pythonEdited = Boolean(plan.pythonEdited);
    // 人工改过 Python 依赖：以人工清单为准；否则 requirements 清单优先，没有清单时按包名列表装
    const useManifests = requirements.length > 0 && !pythonEdited;
    const pythonNeeded = pythonPackages.length > 0 || useManifests;
    const pythonExtras = pythonNeeded
      ? (family === 'alpine' ? ['python3', 'py3-pip'] : family === 'debian' ? ['python3', 'python3-pip'] : [])
      : [];
    const sys = systemInstall(plan, family, pythonExtras);
    const note = uninstallableNote(plan, family);
    if (note) lines.push(note);
    if (sys) lines.push(sys);
    if (pythonNeeded) {
      lines.push('ENV PIP_BREAK_SYSTEM_PACKAGES=1');
      if (useManifests) {
        requirements.forEach((file, index) => {
          lines.push(`COPY ${file} /tmp/req-${index}.txt`);
          lines.push(`RUN python3 -m pip install --no-cache-dir -r /tmp/req-${index}.txt`);
        });
      } else if (pythonPackages.length) {
        lines.push(`RUN python3 -m pip install --no-cache-dir ${pythonPackages.join(' ')}`);
      }
    }
    if (build) lines.push(run(build));
    lines.push(`EXPOSE ${port}`);
    lines.push(jsonCmd(start));
    return lines.join('\n') + '\n';
  }

  if (stack === 'python') {
    const install = v('installCommand');
    const start = v('startCommand') || 'python main.py';
    const pythonPackages = v('pythonPackages') || [];
    const pythonEdited = Boolean(plan.pythonEdited);
    lines.push(`FROM ${base}`);
    lines.push('WORKDIR /app');
    lines.push('ENV PYTHONUNBUFFERED=1');
    const note = uninstallableNote(plan, family);
    if (note) lines.push(note);
    const sys = systemInstall(plan, family);
    if (sys) lines.push(sys);
    if (pythonEdited) {
      // 人工改过 Python 依赖：以人工清单为准（不再自动套 requirements.txt）
      if (pythonPackages.length) {
        lines.push('ENV PIP_BREAK_SYSTEM_PACKAGES=1');
        lines.push(`RUN python3 -m pip install --no-cache-dir ${pythonPackages.join(' ')}`);
      }
    } else {
      if (install) {
        lines.push('COPY requirements.txt ./');
        lines.push('ENV PIP_BREAK_SYSTEM_PACKAGES=1');
        lines.push(run(install));
      }
      // 根 requirements.txt 之外的 Python 清单（如 vendor 里的）也装上
      const extras = pythonRequirements(plan, stackRoot);
      if (extras.length) {
        lines.push('ENV PIP_BREAK_SYSTEM_PACKAGES=1');
        extras.forEach((file, index) => {
          lines.push(`COPY ${file} /tmp/req-${index}.txt`);
          lines.push(`RUN python3 -m pip install --no-cache-dir -r /tmp/req-${index}.txt`);
        });
      }
    }
    lines.push('COPY . .');
    lines.push(`EXPOSE ${port}`);
    lines.push(jsonCmd(start));
    return lines.join('\n') + '\n';
  }

  if (stack === 'go') {
    const start = v('startCommand') || '/app/server';
    const manager = plan.systemByManager || {};
    const aptOnly = !plan.systemEdited && (manager.apt?.length || 0) > 0 && (manager.apk?.length || 0) === 0;
    lines.push(`FROM ${base} AS build`);
    lines.push('WORKDIR /app');
    const buildSys = systemInstall(plan, family);
    if (buildSys) lines.push(buildSys);
    const buildNote = uninstallableNote(plan, family);
    if (buildNote) lines.push(buildNote);
    lines.push('COPY go.mod ./');
    if (has('go.sum')) lines.push('COPY go.sum ./');
    lines.push(run('go mod download'));
    lines.push('COPY . .');
    lines.push(run(v('buildCommand') || 'go build -o /app/server .'));
    lines.push('');
    // 运行时镜像：默认 alpine；只有 apt 系统包时改用 debian，便于真的把包装上
    const runtimeBase = aptOnly ? 'debian:bookworm-slim' : 'alpine:3.20';
    const runtimeFamily = aptOnly ? 'debian' : 'alpine';
    lines.push(`FROM ${runtimeBase}`);
    const runtimeSys = systemInstall(plan, runtimeFamily, ['ca-certificates', 'tzdata']);
    if (runtimeSys) lines.push(runtimeSys);
    const runtimeNote = uninstallableNote(plan, runtimeFamily);
    if (runtimeNote) lines.push(runtimeNote);
    lines.push('WORKDIR /app');
    lines.push('COPY --from=build /app/server /app/server');
    lines.push(`EXPOSE ${port}`);
    lines.push(`CMD ["${start}"]`);
    return lines.join('\n') + '\n';
  }

  if (stack === 'static') {
    lines.push(`FROM ${base}`);
    const note = uninstallableNote(plan, family);
    if (note) lines.push(note);
    const sys = systemInstall(plan, family);
    if (sys) lines.push(sys);
    lines.push('COPY . /usr/share/nginx/html/');
    lines.push(`EXPOSE ${port}`);
    return lines.join('\n') + '\n';
  }

  // 未知栈：只能靠用户给全
  lines.push(`FROM ${base}`);
  lines.push('WORKDIR /app');
  const note = uninstallableNote(plan, family);
  if (note) lines.push(note);
  const sys = systemInstall(plan, family);
  if (sys) lines.push(sys);
  lines.push('COPY . .');
  const install = v('installCommand');
  if (install) lines.push(run(install));
  const build = v('buildCommand');
  if (build) lines.push(run(build));
  lines.push(`EXPOSE ${port}`);
  lines.push(jsonCmd(v('startCommand') || 'echo "no start command"'));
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
  const added = extra.filter((line) => !seen.has(line));
  if (added.length) lines.push('', '# 以下来自源码里的 .dockerignore', ...added);
  return lines.join('\n') + '\n';
}

/**
 * 把源码复制到一个临时构建上下文，顺便写入 Dockerfile / .dockerignore。
 * 不碰用户目录：只读源码，所有生成物都在临时目录里。
 */
export async function stageContext({ sourceDir, dockerfileText }) {
  const context = path.join(await mkdtempSafe(), 'context');
  await mkdir(context, { recursive: true });
  await cp(sourceDir, context, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const name = path.basename(src);
      return !SKIP.has(name);
    },
  });
  // 合并用户 .dockerignore：默认排除项 + 用户自己的规则（保留用户规则，不丢）
  const userIgnore = await readFile(path.join(sourceDir, '.dockerignore'), 'utf8').catch(() => '');
  const merged = mergeDockerignore(DEFAULT_DOCKERIGNORE, userIgnore);
  await writeFile(path.join(context, '.dockerignore'), merged);
  const dockerfilePath = path.join(context, 'Dockerfile.auto');
  await writeFile(dockerfilePath, dockerfileText);
  return { context, dockerfilePath, cleanup: async () => { await rm(path.dirname(context), { recursive: true, force: true }); } };
}

async function mkdtempSafe() {
  const { mkdtemp } = await import('node:fs/promises');
  return mkdtemp(path.join(tmpdir(), 'tc-ctx-'));
}

/** 源码里实际存在哪些锁文件（给 Dockerfile 生成用）。 */
export async function detectLockfiles(sourceDir) {
  const names = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'go.sum', 'requirements.txt', 'pyproject.toml'];
  const found = [];
  for (const name of names) if (await exists(path.join(sourceDir, name))) found.push(name);
  return found;
}
