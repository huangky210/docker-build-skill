// 扫描源码，产出打镜像所需的全部事实。
//
// 本文件只做「把分析报告翻译成结论字段」，盘点与识别逻辑都在 analyze.mjs：
//   - 根目录语言栈识别（兼容已有行为）
//   - 依赖环境（Python / 系统包 / 其他后端生态）
//   - 端口、健康检查、环境变量、构建/启动命令
//   - 覆盖报告（扫了多少、识别了什么、没解析什么、有哪些局限）
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { exists } from '../lib/fs.mjs';
import { readJson, readJson as readJsonSafe } from '../lib/fs.mjs';
import { analyzeProject } from './analyze.mjs';

const fact = (value, source, confidence = 'high') => ({ value, source, confidence });

async function existsAny(dir, names) {
  for (const name of names) if (await exists(path.join(dir, name))) return name;
  return null;
}

function dockerfileFrom(text) {
  const args = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const arg = /^\s*ARG\s+([A-Z0-9_]+)\s*=\s*(.+?)\s*$/i.exec(line);
    if (arg) args.set(arg[1], arg[2].replace(/^["']|["']$/g, ''));
    const from = /^\s*FROM\s+(\S+)/i.exec(line);
    if (from) return from[1].replace(/\$\{([A-Z0-9_]+)\}/gi, (match, name) => args.get(name) ?? match);
  }
  return null;
}

/** 各语言栈的推断规则（自动生成 Dockerfile 用）。 */
const STACKS = {
  node: {
    label: 'Node.js',
    markers: ['package.json'],
    base: (major) => `node:${major}-alpine`,
    async inspect(dir) {
      const pkg = (await readJsonSafe(path.join(dir, 'package.json'))) || {};
      const scripts = pkg.scripts || {};
      const manager = (await existsAny(dir, ['pnpm-lock.yaml'])) ? 'pnpm'
        : (await existsAny(dir, ['yarn.lock'])) ? 'yarn'
        : (await existsAny(dir, ['package-lock.json'])) ? 'npm' : 'npm';
      const install = { npm: 'npm ci --no-audit --no-fund', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile' }[manager];
      return {
        manager,
        versionHint: pkg.engines?.node ? Number(String(pkg.engines.node).replace(/\D+/g, '').slice(0, 2)) || 22 : 22,
        install: (await exists(path.join(dir, 'package-lock.json'))) || manager !== 'npm' ? install : 'npm install --no-audit --no-fund',
        build: scripts.build ? `${manager === 'npm' ? 'npm run' : manager} build` : null,
        buildFrom: scripts.build ? 'package.json 的 build 脚本' : null,
        start: scripts.start ? `${manager === 'npm' ? 'npm run' : manager} start`
          : scripts.serve ? `${manager === 'npm' ? 'npm run' : manager} serve`
          : null,
        startFrom: scripts.start ? 'package.json 的 start 脚本' : scripts.serve ? 'package.json 的 serve 脚本' : null,
        test: scripts.test && !/no test specified/.test(scripts.test) ? `${manager === 'npm' ? 'npm test' : `${manager} test`}` : null,
        testFrom: scripts.test ? 'package.json 的 test 脚本' : null,
        entry: pkg.main || null,
        name: pkg.name || null,
        version: pkg.version || null,
      };
    },
  },
  python: {
    label: 'Python',
    markers: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py', 'main.py', 'app.py'],
    base: () => 'python:3.12-slim',
    async inspect(dir) {
      const reqs = await readFile(path.join(dir, 'requirements.txt'), 'utf8').catch(() => '');
      const entry = await existsAny(dir, ['main.py', 'app.py', 'manage.py', 'server.py']);
      const isFastapi = /fastapi|uvicorn/i.test(reqs);
      const isFlask = /flask/i.test(reqs);
      return {
        manager: 'pip',
        versionHint: 3.12,
        install: (await exists(path.join(dir, 'requirements.txt'))) ? 'pip install --no-cache-dir -r requirements.txt' : null,
        build: null,
        start: entry ? (isFastapi ? `uvicorn ${entry.replace(/\.py$/, '')}:app --host 0.0.0.0` : `python ${entry}`) : null,
        startFrom: entry ? `找到入口 ${entry}` : null,
        test: (await exists(path.join(dir, 'tests'))) ? 'pytest -q' : null,
        testFrom: (await exists(path.join(dir, 'tests'))) ? '有 tests/ 目录' : null,
        entry,
        framework: isFastapi ? 'fastapi' : isFlask ? 'flask' : null,
      };
    },
  },
  go: {
    label: 'Go',
    markers: ['go.mod'],
    base: () => 'golang:1.22-alpine',
    async inspect(dir) {
      const mod = await readFile(path.join(dir, 'go.mod'), 'utf8').catch(() => '');
      const moduleName = /^module\s+(\S+)/m.exec(mod)?.[1] || null;
      return {
        manager: 'go',
        versionHint: 1.22,
        install: 'go mod download',
        build: 'go build -o /app/server .',
        start: '/app/server',
        startFrom: 'go build 产物',
        test: 'go test ./...',
        testFrom: 'Go 项目惯例',
        moduleName,
      };
    },
  },
  static: {
    label: '静态站点',
    markers: ['index.html'],
    base: () => 'nginx:alpine',
    async inspect() {
      return {
        manager: null, versionHint: null,
        install: null, build: null,
        start: null, startFrom: '使用 nginx 默认配置',
        test: null,
        static: true,
      };
    },
  },
};

/** 支持的自动生成栈；其它生态（Java/Ruby/PHP/Rust/.NET）只识别、不自动生成。 */
const SUPPORTED_ECOSYSTEMS = new Set(['node', 'python', 'go']);

/**
 * 识别语言栈：
 *   1) 优先根目录的标记文件（保持原有行为，例如根 package.json 就是 Node 项目）；
 *   2) 根目录没有时，从完整分析报告里找（支持 monorepo / 后端在子目录的情况）；
 *   3) 只有不支持的生态时，返回 unknown 并给出原因。
 */
async function detectStack(dir, analysis) {
  const scores = [];
  for (const [id, stack] of Object.entries(STACKS)) {
    const hits = [];
    for (const marker of stack.markers) if (await exists(path.join(dir, marker))) hits.push(marker);
    if (hits.length) scores.push({ id, stack, hits, source: `找到 ${hits.join('、')}`, score: hits.length + 10, rootDir: dir });
  }
  if (scores.length) {
    scores.sort((a, b) => b.score - a.score);
    return scores[0];
  }
  // 根目录没有标记：看分析结果（子目录里的生态）
  const supported = analysis.ecosystems.filter((eco) => SUPPORTED_ECOSYSTEMS.has(eco.id));
  if (supported.length) {
    supported.sort((a, b) => b.packages.length - a.packages.length || b.manifests.length - a.manifests.length);
    const primary = supported[0];
    const stack = STACKS[primary.id];
    const manifests = primary.manifests.map((item) => item.file);
    // 清单可能在子目录里：取它们目录的公共父目录作为「栈根」，构建和推断都在这里做
    const dirs = manifests.map((file) => path.dirname(path.join(dir, file))).filter((value) => value);
    let rootDir = dirs[0] || dir;
    while (rootDir !== dir && !dirs.every((value) => value === rootDir || value.startsWith(rootDir + path.sep))) rootDir = path.dirname(rootDir);
    if (!dirs.every((value) => value === rootDir || value.startsWith(rootDir + path.sep))) rootDir = dir;
    return { id: primary.id, stack, hits: manifests, source: `分析发现 ${primary.label}（${manifests.join('、')}）`, score: 5, fromAnalysis: true, rootDir };
  }
  return null;
}

/**
 * 从分析报告推导「后端依赖核查」结论。
 * 口径：主栈之外的依赖生态算「后端依赖」；主栈本身是 Python/Go 时单独说明。
 */
function backendSummary(primaryStack, analysis) {
  const others = analysis.ecosystems.filter((eco) => eco.id !== primaryStack);
  const describe = (eco) => {
    const files = eco.manifests.map((item) => item.file).join('、');
    return `${eco.label} ${eco.packages.length} 个包（${files}）`;
  };
  if (others.length) {
    return `已核查：存在后端依赖 — ${others.map(describe).join('；')}`;
  }
  if (primaryStack === 'node') return '已核查，无后端依赖（未发现 Node 之外的后端依赖清单）';
  if (primaryStack === 'static') return '已核查，无后端依赖';
  if (['python', 'go', 'ruby', 'php', 'rust', 'java', 'dotnet'].includes(primaryStack)) {
    const own = analysis.ecosystems.find((eco) => eco.id === primaryStack);
    return `已核查：主栈 ${own?.label || primaryStack}（${own?.packages.length || 0} 个包），无其他后端依赖`;
  }
  return '已核查，无后端依赖';
}

/**
 * 扫描源码，返回打镜像所需的全部事实。
 * @param {string} sourceDir 代码目录（已解包的）
 */
export async function scanSource(sourceDir) {
  const info = await stat(sourceDir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`不是目录：${sourceDir}`);

  const facts = {};
  const notes = [];
  const analysis = await analyzeProject(sourceDir);
  const hasDockerfile = await exists(path.join(sourceDir, 'Dockerfile'));

  // ① 语言栈
  const detected = await detectStack(sourceDir, analysis);
  if (detected) {
    facts.stack = fact(detected.id, detected.source, 'high');
  } else {
    const unsupported = analysis.ecosystems.filter((eco) => !SUPPORTED_ECOSYSTEMS.has(eco.id));
    if (unsupported.length) {
      const labels = unsupported.map((eco) => `${eco.label}（${eco.manifests.map((m) => m.file).join('、')}）`).join('；');
      notes.push(`检测到 ${labels}，但自动生成 Dockerfile 目前只支持 Node / Python / Go / 静态站点：请提供 Dockerfile，或用 --base 和 --start 指定构建方式`);
      facts.stack = fact('unknown', `检测到不支持的生态：${unsupported.map((eco) => eco.label).join('、')}`, 'low');
    } else {
      notes.push(hasDockerfile
        ? '只找到 Dockerfile，没有识别出语言栈（会直接用你的 Dockerfile）'
        : '没识别出语言栈：没有 package.json / requirements.txt / go.mod / index.html');
      facts.stack = fact(hasDockerfile ? 'dockerfile' : 'unknown', hasDockerfile ? '目录里有 Dockerfile' : '未识别', hasDockerfile ? 'high' : 'low');
    }
  }

  const stackId = facts.stack.value;
  const stack = STACKS[stackId];
  // 栈根：根目录有标记就是项目根；子目录发现的栈（如 monorepo 的 services/api）在各自主目录里 inspect
  const stackDir = detected?.rootDir || sourceDir;
  const stackRoot = path.relative(sourceDir, stackDir).split(path.sep).join('/');
  const inspected = stack ? await stack.inspect(stackDir) : {};

  // ② 基础镜像
  if (detected) {
    const version = inspected.versionHint;
    facts.baseImage = version
      ? fact(stack.base(version), inspected.versionFrom || `${stack.label} 推断${version ? `（${version}）` : ''}`, 'medium')
      : fact(stack.base(), `${stack.label} 默认`, 'medium');
  }

  // 默认 Node 镜像走 alpine；若扫描到 apt 系系统包（来自脚本、且没有 Dockerfile），
  // 换成 Debian 系基础镜像，apt 包才能真的装上（映射不了的包仍会在 Dockerfile 里标明）。
  const systemManagers = analysis.dependencies.system.byManager;
  if (detected && !hasDockerfile && stackId === 'node' && systemManagers.apt.length > 0 && systemManagers.apk.length === 0) {
    const major = inspected.versionHint || 22;
    facts.baseImage = fact(`node:${major}-bookworm`, `Node.js 推断（${major}）+ 检测到 apt 系统包，选 Debian 系基础镜像便于安装`, 'medium');
  }

  // ③ 依赖安装 / 编译 / 启动 / 测试
  facts.installCommand = inspected.install ? fact(inspected.install, '锁文件/依赖声明', 'high') : fact(null, '未找到依赖声明', 'low');
  facts.buildCommand = inspected.build ? fact(inspected.build, inspected.buildFrom || '构建脚本', 'medium')
    : (analysis.commands.build[0] ? fact(analysis.commands.build[0].value, analysis.commands.build[0].source, 'medium') : fact(null, '没有编译步骤', 'high'));
  facts.startCommand = inspected.start ? fact(inspected.start, inspected.startFrom || '入口文件', 'medium')
    : (analysis.commands.start[0] ? fact(analysis.commands.start[0].value, analysis.commands.start[0].source, 'medium') : fact(null, '未能推断启动命令', 'low'));
  facts.testCommand = inspected.test ? fact(inspected.test, inspected.testFrom || '测试目录', 'medium') : fact(null, '没有测试命令', 'low');

  // ④ 基础镜像以 Dockerfile 的 FROM 为准（有 Dockerfile 时）
  const dockerfileText = await readFile(path.join(sourceDir, 'Dockerfile'), 'utf8').catch(() => '');
  const from = dockerfileFrom(dockerfileText);
  if (from) facts.baseImage = fact(from, '你的 Dockerfile 的 FROM（构建时以它为准）', 'high');

  // ⑤ 端口：Dockerfile EXPOSE > compose > 源码扫描（analysis.signals.ports 已按此顺序）
  const firstPort = analysis.signals.ports[0];
  if (firstPort) facts.port = fact(firstPort.value, firstPort.source, firstPort.source.includes('EXPOSE') ? 'high' : 'medium');
  else if (inspected.static) facts.port = fact(80, 'nginx 默认', 'high');
  else facts.port = fact(8080, '常见默认值', 'low');

  // ⑥ 健康检查：Dockerfile HEALTHCHECK > 源码路由（按规范度择优）
  // 所有候选都带出去（plan.healthCandidates / JSON / Web 可选），推荐值仍取规范度最高的那个
  const healthCandidates = analysis.signals.health.map((item) => ({ path: item.path, file: item.file }));
  const firstHealth = healthCandidates[0];
  if (firstHealth) {
    const suffix = healthCandidates.length > 1 ? `（共 ${healthCandidates.length} 个候选，可用 --health 指定）` : '';
    facts.healthPath = fact(firstHealth.path, `${firstHealth.file} 里有这个路由${suffix}`, 'high');
  } else if (inspected.static) facts.healthPath = fact('/', '静态站点：首页即健康页', 'high');
  else facts.healthPath = fact(null, '没找到健康检查路由（会改用 TCP 探活）', 'low');

  // ⑦ 运行时环境变量（只要名字，不要值）
  facts.envNames = fact(analysis.signals.envNames, analysis.signals.envNames.length ? '源码 / Dockerfile / compose / .env 样例里读到的变量名' : '没有发现运行时环境变量', 'medium');

  // ⑦b 语言：主栈 + 分析到的其它生态（多语言项目一并列出，可人工修改）
  const primaryLabel = stack?.label || (stackId === 'dockerfile' ? '已有 Dockerfile' : '');
  let languageLabels = [];
  if (primaryLabel === '已有 Dockerfile') languageLabels = ['已有 Dockerfile'];
  else {
    languageLabels = [...new Set([primaryLabel, ...analysis.ecosystems.map((eco) => eco.label)].filter(Boolean))];
    if (!languageLabels.length) languageLabels = ['未知'];
  }
  const stackLabel = languageLabels.join(' + ');

  // ⑧ 依赖环境：Python / 系统包 / 其他后端生态
  const py = analysis.dependencies.python;
  const pyFiles = py.manifests;
  if (py.packages.length) {
    const source = pyFiles.length ? `${pyFiles.join('、')}` : 'Dockerfile 的 pip install';
    facts.pythonPackages = fact(py.packages, source, 'high');
  } else {
    facts.pythonPackages = fact(null, pyFiles.length ? '有 Python 清单但没解析出包名' : '未发现 Python 依赖清单', 'low');
  }
  facts.systemPackages = analysis.dependencies.system.packages.length
    ? fact(analysis.dependencies.system.packages, `Dockerfile/脚本里的 apt / apk / yum install（${analysis.dependencies.system.sources.join('、')}）`, 'high')
    : fact(null, '没有发现系统包安装', 'low');
  facts.backendDeps = fact(backendSummary(stackId, analysis), '依赖生态核查（analyzeProject）', 'high');

  // 依赖分层：前端依赖 / 后端依赖包（全部可人工修改）
  const frontendDeps = analysis.dependencies.frontend?.packages || [];
  const backendPackages = analysis.dependencies.backend?.packages || [];
  facts.frontendDeps = frontendDeps.length
    ? fact(frontendDeps, analysis.dependencies.frontend.source || 'package.json 依赖', 'high')
    : fact(null, '未发现前端依赖包', 'low');
  facts.backendPackages = backendPackages.length
    ? fact(backendPackages, analysis.dependencies.backend.source || '后端依赖清单', 'high')
    : fact(null, '未发现后端依赖包', 'low');

  // ⑨ 扫描覆盖：说清扫了什么、没解析什么，避免「没有输出」被当成「没有」
  const coverage = analysis.coverage;
  const languageText = coverage.languages.slice(0, 4).map((item) => `${item.language} ${item.count}`).join('、') || '无';
  const unparsedText = coverage.unparsed.length
    ? `；未解析：${coverage.unparsed.map((item) => `${item.file || item.ecosystem}（${item.reason}）`).join('、')}`
    : '；无未解析项';
  facts.scanCoverage = fact(
    `已扫描 ${coverage.scannedFiles} 个文件（源码 ${analysis.files.byKind.source}；${languageText}）${unparsedText}`,
    '项目盘点（analyzeProject）',
    'high',
  );
  for (const item of coverage.limitations) notes.push(`覆盖说明：${item}`);
  for (const item of coverage.unparsed) notes.push(`未解析：${item.file || item.ecosystem}（${item.reason}）`);

  // ⑩ 单文件应用（Python/Go 常见）：入口不在根目录时提示
  if (inspected.entry) facts.entry = fact(inspected.entry, '入口文件');

  return {
    sourceDir,
    stack: stackId,
    stackLabel,
    languages: languageLabels,
    hasDockerfile,
    stackRoot,
    healthCandidates,
    facts,
    notes,
    analysis,
    // 顺带给出镜像名建议
    suggestedTag: suggestedTag(inspected),
  };
}

function suggestedTag(inspected) {
  const raw = String(inspected.name || 'app');
  const name = raw.replace(/^@/, '').replace(/[/_\s]+/g, '-').toLowerCase().replace(/[^a-z0-9.-]/g, '');
  return `${name || 'app'}:${inspected.version ? String(inspected.version).replace(/[^0-9a-zA-Z.-]/g, '') : 'latest'}`;
}

/**
 * 如果是压缩包，先解出来。
 * @returns {{dir: string, cleanup: () => Promise<void>, archive: string|null}}
 */
export async function prepareSource(input) {
  const abs = path.resolve(input);
  if (!(await exists(abs))) throw new Error(`路径不存在：${input}`);
  const info = await stat(abs);
  if (info.isDirectory()) return { dir: abs, cleanup: async () => {}, archive: null };

  if (!/\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i.test(abs)) {
    throw new Error(`既不是目录也不是支持的压缩包（.zip/.tar/.tar.gz/.tgz/.tar.bz2/.tar.xz）：${input}`);
  }
  const { mkdtemp, readdir, cp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-src-'));
  const { runCommand } = await import('../runtime.mjs');
  const extract = /\.zip$/i.test(abs)
    ? { command: 'unzip', args: ['-q', abs, '-d', dir] }
    : { command: 'tar', args: ['-xf', abs, '-C', dir] };
  const result = await runCommand({ ...extract, timeoutMs: 300000 });
  if (result.code !== 0) {
    await cp(abs, path.join(dir, path.basename(abs))).catch(() => {});
    throw new Error(`解压失败：${result.tail.split('\n').slice(-2).join(' ')}`);
  }
  // 压缩包里如果只有一层目录，就进那层
  const entries = (await readdir(dir, { withFileTypes: true })).filter((entry) => !entry.name.startsWith('.'));
  if (entries.length === 1 && entries[0].isDirectory()) {
    return { dir: path.join(dir, entries[0].name), cleanup: async () => { await rm(dir, { recursive: true, force: true }); }, archive: abs };
  }
  return { dir, cleanup: async () => { await rm(dir, { recursive: true, force: true }); }, archive: abs };
}
