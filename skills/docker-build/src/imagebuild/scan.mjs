import { mavenChildren, pomText } from './maven.mjs';
import { npmWorkspace } from './workspaces.mjs';
import { templates } from './templates.mjs';
// 扫描源码，产出打镜像所需的全部事实。
//
// 本文件只做「把分析报告翻译成结论字段」，盘点与识别逻辑都在 analyze.mjs：
//   - 根目录语言栈识别（兼容已有行为）
//   - 依赖环境（Python / 系统包 / 其他后端生态）
//   - 端口、健康检查、环境变量、构建/启动命令
//   - 覆盖报告（扫了多少、识别了什么、没解析什么、有哪些局限）
import path from 'node:path';
import { readFile, stat, readdir } from 'node:fs/promises';
import { exists, readJson } from '../lib/fs.mjs';
import { analyzeProject, inventory } from './analyze.mjs';
import { pythonInstallCommand } from './python.mjs';

const fact = (value, source, confidence = 'high') => ({ value, source, confidence });

async function existsAny(dir, names) {
  for (const name of names) if (await exists(path.join(dir, name))) return name;
  return null;
}

const PYTHON_ENTRIES = ['main.py', 'app.py', 'server.py', 'manage.py', 'api.py', 'app/main.py', 'src/main.py'];
const PYTHON_APP = /^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=\s*(?:fastapi\.|flask\.)?(FastAPI|Flask)\s*\(/m;
const asPosix = (name) => name.split(path.sep).join('/');
const relativeDir = (root, file) => path.posix.dirname(asPosix(path.relative(root, file)));

async function pythonEntry(dir, excludeDirs = []) {
  let fallback;
  for (const file of PYTHON_ENTRIES) {
    if (excludeDirs.some((excluded) => file.startsWith(excluded + '/'))) continue;
    const source = await readFile(path.join(dir, file), 'utf8').catch(() => null);
    if (source === null) continue;
    const app = PYTHON_APP.exec(source);
    if (app) return { file, app: app[1], framework: app[2] };
    fallback ||= { file };
  }
  return fallback || {};
}

async function hasGoMain(dir, files) {
  for (const file of files) {
    if (!file.endsWith('.go') || file.endsWith('_test.go')) continue;
    const src = await readFile(path.join(dir, file), 'utf8').catch(() => '');
    if (/^\s*package\s+main\b/m.test(src)) return true;
  }
  return false;
}

// 清单目录不一定是服务。已有父项目时，仅把有独立运行线索的子目录拆出来。
// 没有父项目时，仍应允许用户为各份清单独立补充启动命令。
async function serviceRoots(root) {
  const { files, manifests, truncated } = await inventory(root);
  const folders = new Map();
  const dirsWithManifests = new Set(manifests.map((m) => path.posix.dirname(m.file)));
  const pythonDirs = new Set(manifests.filter((m) => m.ecosystem === 'python').map((m) => path.posix.dirname(m.file)));
  for (const file of files) {
    const dir = relativeDir(root, file);
    if (!folders.has(dir)) folders.set(dir, new Set());
    folders.get(dir).add(path.basename(file));
  }
  // public/ and bin/ are part of the application, not standalone services.
  for (const [dir, names] of folders) {
    const leaf = path.posix.basename(dir);
    if ((leaf === 'public' && (names.has('index.php') || names.has('router.php'))) ||
        (leaf === 'bin' && names.has('rails'))) {
      if (names.has('Dockerfile') || dirsWithManifests.has(dir)) continue;
      const parent = path.posix.dirname(dir);
      if (!folders.has(parent)) folders.set(parent, new Set());
      for (const file of names) folders.get(parent).add(leaf + '/' + file);
    }
  }
  // A declared reactor member can also have e.g. a frontend package.json.
  // Keep its POM in the parent context even when it has its own start script.
  const mavenMembers = new Set();
  for (const [dir, entries] of folders) {
    if (!entries.has('pom.xml') || entries.has('Dockerfile')) continue;
    const xml = pomText(await readFile(path.join(root, dir, 'pom.xml'), 'utf8'));
    if (!/<packaging>\s*pom\s*<\/packaging>/.test(xml)) continue;
    // Unsupported dynamic paths are rejected when that reactor is selected.
    let members;
    try { members = mavenChildren(xml); } catch { continue; }
    for (const member of members) mavenMembers.add(path.posix.join(dir, member));
  }
  const roots = [];
  const nodeWorkspaces = new Set();
  const nestedUnder = (parents, dir) => parents.some((parent) => parent === '.' || dir.startsWith(parent + '/'));
  const candidates = [...folders.keys()].sort((a, b) => a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b));
  for (const dir of candidates) {
    const names = folders.get(dir);
    if (mavenMembers.has(dir) && names.has('pom.xml')) continue;
    const nested = nestedUnder(roots.filter((parent) => !nodeWorkspaces.has(parent)), dir);
    const standalone = !nested && (dirsWithManifests.has(dir) || names.has('index.html') ||
      [...PYTHON_ENTRIES, ...templates.ruby.markers, ...templates.php.markers].some((f) => names.has(f)) ||
      [...names].some((name) => name.endsWith('.java')));
    let service = names.has('Dockerfile') || standalone;
    if (!service && names.has('package.json')) {
      const pkg = await readJson(path.join(root, dir, 'package.json')).catch(() => null);
      service = Boolean(pkg?.scripts?.start || pkg?.scripts?.serve);
    }
    // replace 指向的本地 Go 库也可能有 go.mod，不能把它从父服务上下文剔除。
    if (!service && names.has('go.mod')) service = await hasGoMain(path.join(root, dir), names);
    if (!service && pythonDirs.has(dir)) {
      const entry = await pythonEntry(path.join(root, dir));
      service = Boolean(entry.app);
    }
    if (service) {
      roots.push(dir);
      if (names.has('package.json') && !names.has('Dockerfile')) {
        const pkg = await readJson(path.join(root, dir, 'package.json')).catch(() => null);
        if (pkg?.workspaces && !pkg.scripts?.start && !pkg.scripts?.serve) nodeWorkspaces.add(dir);
      }
    }
  }
  // 无启动入口的 workspace 根清单通常只管理子包，避免把它当成可运行的服务。
  for (const parent of nodeWorkspaces) {
    if (roots.some((dir) => dir !== parent && nestedUnder([parent], dir))) roots.splice(roots.indexOf(parent), 1);
  }
  return { services: roots.length ? roots : ['.'], truncated };
}

async function selectService(root, service, workspace) {
  let { services, truncated } = await serviceRoots(root);
  if (workspace) {
    services = ['.', ...services.filter((dir) => dir !== '.' && !workspace.members.includes(dir))];
  }
  if (service !== undefined && service !== null && typeof service !== 'string') throw new Error('服务名必须是相对目录');
  const selected = service?.trim().replace(/\\/g, '/').replace(/\/$/, '').replace(/^\.\//, '');
  if (service?.trim() && (!selected || !services.includes(selected))) {
    throw new Error(`未找到服务 ${service}。可选目录 ${services.join('、')}`);
  }
  const chosen = selected || (services.length === 1 ? services[0] : null);
  const stackRoot = chosen === '.' || !chosen ? '' : chosen;
  const excludeDirs = services
    .filter((dir) => dir !== '.' && dir !== chosen && (!stackRoot || dir.startsWith(stackRoot + '/')))
    .map((dir) => stackRoot ? dir.slice(stackRoot.length + 1) : dir);
  return { services, service: chosen, needsService: !chosen, stackRoot, excludeDirs, truncated };
}

/** 各语言栈的推断规则（自动生成 Dockerfile 用）。 */
const STACKS = {
  node: {
    label: 'Node.js',
    markers: ['package.json'],
    base: (major) => `node:${major}-alpine`,
    async inspect(dir) {
      const pkg = await readJson(path.join(dir, 'package.json')).catch(() => null) || {};
      const scripts = pkg.scripts || {};
      const declared = /^(pnpm|yarn|npm)@/.exec(pkg.packageManager || '')?.[1];
      const locks = { pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock', npm: 'package-lock.json' };
      const lock = await existsAny(dir, Object.values(locks));
      const manager = declared || Object.keys(locks).find((key) => locks[key] === lock) || 'npm';
      const locked = await exists(path.join(dir, locks[manager]))
        || (manager === 'npm' && await exists(path.join(dir, 'npm-shrinkwrap.json')));
      const modernYarn = /^yarn@(?:[2-9]|\d{2,})\./.test(pkg.packageManager || '') || await exists(path.join(dir, '.yarnrc.yml'));
      const install = {
        npm: locked ? 'npm ci --no-audit --no-fund' : 'npm install --no-audit --no-fund',
        pnpm: locked ? 'pnpm install --frozen-lockfile' : 'pnpm install',
        yarn: 'yarn install' + (locked ? modernYarn ? ' --immutable' : ' --frozen-lockfile' : ''),
      }[manager];
      return {
        manager,
        versionHint: Number(/\d+/.exec(pkg.engines?.node || '')?.[0]) || 22,
        install,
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
    markers: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py', 'environment.yml', 'environment.yaml', 'main.py', 'app.py', 'manage.py', 'server.py', 'api.py'],
    base: () => 'python:3.12-slim',
    async inspect(dir, analysis, excludeDirs) {
      const { file, app, framework } = await pythonEntry(dir, excludeDirs);
      const moduleName = file?.replace(/\.py$/, '').replaceAll('/', '.');
      const server = framework === 'FastAPI' ? `uvicorn ${moduleName}:${app} --host 0.0.0.0`
        : framework === 'Flask' ? `flask --app ${moduleName}:${app} run --host 0.0.0.0`
        : null;
      const manifests = analysis.dependencies.python.manifests.filter((item) => !item.includes('/'));
      if (analysis.lockfiles.includes('Pipfile.lock')) manifests.push('Pipfile.lock');
      const install = pythonInstallCommand(manifests);
      const hasTests = await exists(path.join(dir, 'tests'));
      return {
        manager: 'pip',
        versionHint: '3.12',
        install,
        needsInstall: manifests.length > 0 && !install,
        build: null,
        start: file ? server || `python ${file}` : null,
        startFrom: file ? `找到入口 ${file}${framework ? ' (' + framework + ')' : ''}` : null,
        test: hasTests ? 'pytest -q' : null,
        testFrom: hasTests ? '有 tests/ 目录' : null,
        entry: file,
        server,
      };
    },
  },
  go: {
    label: 'Go',
    markers: ['go.mod'],
    base: (version) => `golang:${version}-alpine`,
    async inspect(dir) {
      const mod = await readFile(path.join(dir, 'go.mod'), 'utf8').catch(() => '');
      const moduleName = /^module\s+(\S+)/m.exec(mod)?.[1] || null;
      const toolchain = /^\s*toolchain\s+go(\d+\.\d+)\b/m.exec(mod)?.[1];
      const go = /^\s*go\s+(\d+\.\d+)\b/m.exec(mod)?.[1];
      return {
        manager: 'go',
        versionHint: toolchain || go || '1.22',
        versionFrom: toolchain ? 'go.mod 的 toolchain 版本' : go ? 'go.mod 的 go 版本' : 'Go 默认版本',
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
  ...templates,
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

/** 已选服务只按自己的根清单推断。子目录解析出的依赖不参与主栈判定。 */
async function detectStack(dir, analysis) {
  const scores = [];
  for (const [id, stack] of Object.entries(STACKS)) {
    const hits = [];
    for (const marker of stack.markers) if (await exists(path.join(dir, marker))) hits.push(marker);
    if (id === 'dotnet') {
      const project = analysis.ecosystems.find((e) => e.id === id)?.manifests.find((m) => !m.file.includes('/'));
      if (project) hits.push(project.file);
    }
    if (id === 'java' && !hits.length) {
      const source = (await readdir(dir, { withFileTypes: true })).find((item) => item.isFile() && item.name.endsWith('.java'));
      if (source) hits.push(source.name);
    }
    if (id === 'python' && !hits.length) {
      const manifest = analysis.dependencies.python.manifests.find((item) => !item.includes('/'));
      if (manifest) hits.push(manifest);
    }
    if (hits.length) scores.push({ id, stack, source: `找到 ${hits.join('、')}`, score: hits.length });
  }
  // A front-end package.json alongside a server project often only builds assets.
  const node = scores.find((entry) => entry.id === 'node');
  if (node && scores.some((entry) => templates[entry.id])) {
    const pkg = await readJson(path.join(dir, 'package.json')).catch(() => null);
    if (!pkg?.scripts?.start && !pkg?.scripts?.serve) node.score = 0;
  }
  return scores.sort((a, b) => b.score - a.score)[0];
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

// 开发入口、工具安装和浏览器初始化仅适用于自动生成的独立 Node 服务。
function nodeRuntime(analysis, inspected, notes) {
  const hints = analysis.dependencies.node.runtime;
  if (!hints) return null;
  const runner = inspected.manager === 'npm' ? 'npm run' : inspected.manager;
  if (hints.serve) {
    inspected.start = runner + ' serve';
    inspected.startFrom = 'start 含开发服务器或监听重启，serve 提供独立服务入口';
  }
  if (analysis.signals.loopback.length) {
    notes.push('源码中有服务默认仅监听本机。请核对运行时变量 ' + analysis.signals.loopback.join('、') + '，需要容器端口映射时可通过 --runtime-env-file 设置为 0.0.0.0。');
  }
  const { python, chromium } = hints;
  if (!python.length && !chromium) return null;
  const apt = new Set();
  if (python.length) {
    for (const pkg of ['python3', 'python3-venv', 'python3-pip', 'git', 'curl']) apt.add(pkg);
    const packages = analysis.dependencies.python.packages;
    if (packages.some((p) => /^(opencv(?:-contrib)?-python|paddleocr)$/i.test(p))) {
      for (const pkg of ['libgl1', 'libglib2.0-0', 'libgomp1']) apt.add(pkg);
    }
  }
  for (const tool of analysis.signals.tools) {
    apt.add(['pdftoppm', 'pdfinfo'].includes(tool) ? 'poppler-utils' : tool);
  }
  const system = analysis.dependencies.system;
  system.byManager.apt = [...new Set([...system.byManager.apt, ...apt])];
  system.packages = [...new Set([...system.packages, ...apt])];
  if (apt.size) system.sources.push('Node 工具脚本与依赖');
  return { python, chromium, runner };
}

/**
 * 扫描源码，返回打镜像所需的全部事实。
 * @param {string} sourceDir 代码目录（已解包的）
 * @param {{service?: string}} [options] 相对服务目录，根目录为点号
 */
export async function scanSource(sourceDir, { service, module } = {}) {
  const info = await stat(sourceDir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`不是目录：${sourceDir}`);

  const facts = {};
  const notes = [];
  const atRoot = !service || service === '.' || service === './';
  const workspace = atRoot && !await exists(path.join(sourceDir, 'Dockerfile')) && !await exists(path.join(sourceDir, 'pom.xml'))
    ? await npmWorkspace(sourceDir, module) : null;
  const selection = await selectService(sourceDir, service || (module && workspace ? '.' : undefined), workspace);
  const { stackRoot, services, needsService, excludeDirs } = selection;
  const stackDir = path.join(sourceDir, stackRoot);
  const analysis = await analyzeProject(stackDir, { excludeDirs });
  const dockerfile = analysis.dockerfiles.find((file) => file.file === 'Dockerfile');
  const hasDockerfile = !needsService && Boolean(dockerfile);
  if (selection.truncated) notes.push('服务目录盘点达到文件数上限，可能遗漏服务。可直接传入目标目录。');
  if (needsService) notes.push(`发现多个服务，请用 --service 选择目录（${services.join('、')}），再确认参数。`);
  if (excludeDirs.length && !needsService) {
    notes.push(`其他服务不参与扫描（${excludeDirs.join('、')}）。` + (hasDockerfile
      ? '自有 Dockerfile 的上下文仍按 .dockerignore 控制。' : '生成镜像时也排除这些目录。'));
  }

  // ① 语言栈
  const detected = !needsService && await detectStack(stackDir, analysis);
  if (needsService) {
    facts.stack = fact('multiple', '待选择服务');
  } else if (hasDockerfile && (!detected || templates[detected.id])) {
    facts.stack = fact('dockerfile', '按源码 Dockerfile 构建');
    if (!detected && !analysis.ecosystems.length) notes.push('只找到 Dockerfile，没有识别出语言栈（会直接用你的 Dockerfile）');
  } else if (detected) {
    facts.stack = fact(detected.id, detected.source, 'high');
  } else {
    notes.push('没识别出语言栈，请检查服务入口和依赖清单，或用 --base 和 --start 指定构建方式。');
    facts.stack = fact('unknown', '未识别', 'low');
  }

  const stackId = facts.stack.value;
  const stack = STACKS[stackId];
  if (module !== undefined && (hasDockerfile || !needsService && stackId !== 'java' && !(workspace && stackId === 'node'))) {
    throw new Error('--module 仅适用于自动生成的 Maven 或 npm workspaces 项目');
  }
  const inspected = stack ? await stack.inspect(stackDir, analysis, excludeDirs, { module }) : {};
  const runtime = !hasDockerfile && !workspace && stackId === 'node' ? nodeRuntime(analysis, inspected, notes) : null;
  if (workspace && stackId === 'node') {
    Object.assign(inspected, workspace, { startFrom: 'npm workspace', buildFrom: 'npm workspace', testFrom: 'npm workspace' });
    notes.push(...workspace.notes);
  }
  if (inspected.module) {
    // Sibling applications often expose a different port or health endpoint.
    // Analyze before per-path deduplication, including deeply nested packages.
    const prefix = inspected.module + '/';
    const target = await analyzeProject(path.join(stackDir, inspected.module), {
      excludeDirs: excludeDirs.filter((d) => d.startsWith(prefix)).map((d) => d.slice(prefix.length)),
    });
    for (const key of ['ports', 'health']) {
      analysis.signals[key] = target.signals[key].map((i) => ({ ...i, file: prefix + i.file }));
    }
  }

  // ② 基础镜像
  const templateMeta = !hasDockerfile && templates[stackId] ? inspected : null;
  if (templateMeta) {
    notes.push(...(inspected.notes || []));
    facts.baseImage = fact(inspected.baseImage, inspected.versionFrom || stack.label + ' 构建环境', 'medium');
  } else if (stack) {
    const version = inspected.versionHint;
    facts.baseImage = version
      ? fact(stack.base(version), inspected.versionFrom || `${stack.label} 推断${version ? `（${version}）` : ''}`, 'medium')
      : fact(stack.base(), `${stack.label} 默认`, 'medium');
  }

  // 默认 Node 镜像走 alpine；若扫描到 apt 系系统包（来自脚本、且没有 Dockerfile），
  // 换成 Debian 系基础镜像，apt 包才能真的装上（映射不了的包仍会在 Dockerfile 里标明）。
  const systemManagers = analysis.dependencies.system.byManager;
  if (runtime || detected && !hasDockerfile && stackId === 'node' && systemManagers.apt.length > 0 && systemManagers.apk.length === 0) {
    const major = inspected.versionHint || 22;
    const reason = runtime ? '项目有独立 Python 环境或 Playwright 浏览器安装步骤' : '检测到 apt 系统包';
    facts.baseImage = fact(`node:${major}-bookworm`, `Node.js 推断（${major}）+ ${reason}，选 Debian 系基础镜像便于安装`, 'medium');
  }

  // ③ 依赖安装 / 编译 / 启动 / 测试
  facts.installCommand = inspected.install ? fact(inspected.install, '锁文件/依赖声明', 'high') : fact(null, '未找到依赖声明', 'low');
  facts.buildCommand = inspected.build ? fact(inspected.build, inspected.buildFrom || '构建脚本', 'medium')
    : (!workspace && !templateMeta && analysis.commands.build[0] ? fact(analysis.commands.build[0].value, analysis.commands.build[0].source, 'medium') : fact(null, '没有编译步骤', 'high'));
  facts.startCommand = inspected.start ? fact(inspected.start, inspected.startFrom || '入口文件', 'medium')
    : (!workspace && !templateMeta && analysis.commands.start[0] ? fact(analysis.commands.start[0].value, analysis.commands.start[0].source, 'medium') : fact(null, '未能推断启动命令', 'low'));
  facts.testCommand = inspected.test ? fact(inspected.test, inspected.testFrom || '测试目录', 'medium') : fact(null, '没有测试命令', 'low');

  // 使用已有 Dockerfile 时优先展示最终镜像命令，避免把推断的启动脚本当成实际命令。
  if (hasDockerfile) {
    facts.baseImage = fact(dockerfile.baseImage, 'Dockerfile 最终构建阶段 FROM');
    const command = [dockerfile.entrypoint, dockerfile.cmd].filter(Boolean).join(' ');
    facts.startCommand = fact(command || null, command ? 'Dockerfile 的 ENTRYPOINT / CMD' : '沿用基础镜像的默认命令');
    facts.installCommand = fact(null, '由 Dockerfile 控制');
    facts.buildCommand = fact(null, '由 Dockerfile 控制');
  }

  // ⑤ 端口：Dockerfile EXPOSE > compose > 源码扫描（analysis.signals.ports 已按此顺序）
  const firstPort = analysis.signals.ports.find((item) => item.file === 'Dockerfile') || analysis.signals.ports[0];
  if (firstPort) facts.port = fact(firstPort.value, firstPort.source, firstPort.source.includes('EXPOSE') ? 'high' : 'medium');
  else if (inspected.port) facts.port = fact(inspected.port, stack.label + ' 服务端口', 'medium');
  else if (inspected.static) facts.port = fact(80, 'nginx 默认', 'high');
  else facts.port = fact(8080, '常见默认值', 'low');

  if (inspected.server && !hasDockerfile) {
    facts.startCommand.value = `${inspected.server} --port ${facts.port.value}`;
  }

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
  const languageLabels = needsService ? ['待选择服务']
    : [...new Set([stack?.label || detected?.stack?.label, ...analysis.ecosystems.map((eco) => eco.label)].filter(Boolean))];
  if (!languageLabels.length) languageLabels.push(hasDockerfile ? '已有 Dockerfile' : '未知');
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
    ? fact(analysis.dependencies.system.packages, `${runtime ? '推断系统包' : 'Dockerfile/脚本里的 apt / apk / yum install'}（${analysis.dependencies.system.sources.join('、')}）`, runtime ? 'medium' : 'high')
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
    nodeRuntime: runtime,
    templateMeta,
    module: inspected.module || null, modules: inspected.modules || [],
    manager: inspected.manager,
    stackLabel,
    languages: languageLabels,
    hasDockerfile,
    stackRoot,
    service: selection.service, services, needsService,
    excludeDirs: hasDockerfile ? [] : excludeDirs,
    pythonServer: hasDockerfile ? null : inspected.server,
    needsInstall: !hasDockerfile && Boolean(inspected.needsInstall),
    healthCandidates,
    facts,
    notes,
    analysis,
    // 顺带给出镜像名建议
    suggestedTag: suggestedTag({ ...inspected, name: inspected.module || inspected.name || stackRoot }),
  };
}

function suggestedTag(inspected) {
  const raw = String(inspected.name || 'app');
  const name = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 255).replace(/^-|-$/g, '');
  const version = String(inspected.version || '').replace(/[^0-9a-zA-Z._-]/g, '').replace(/^[.-]+/, '').slice(0, 128);
  return `${name || 'app'}:${version || 'latest'}`;
}

/**
 * 如果是压缩包，先解出来。
 * @returns {{dir: string, cleanup: () => Promise<void>, archive: string|null}}
 */
export async function prepareSource(input, { signal, keepArchiveRoot = false } = {}) {
  const abs = path.resolve(input);
  if (!(await exists(abs))) throw new Error(`路径不存在：${input}`);
  const info = await stat(abs);
  if (info.isDirectory()) return { dir: abs, cleanup: async () => {}, archive: null };

  if (!/\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i.test(abs)) {
    throw new Error(`既不是目录也不是支持的压缩包（.zip/.tar/.tar.gz/.tgz/.tar.bz2/.tar.xz）：${input}`);
  }
  const { mkdtemp, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-src-'));
  const { runCommand } = await import('../runtime.mjs');
  // On Windows, Git Bash's GNU tar treats C: as a remote host. Prefer
  // the native libarchive tar for both tar and zip, even inside a Bash shell.
  const nativeTar = process.platform === 'win32' && process.env.SystemRoot &&
    path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  const tar = nativeTar && await exists(nativeTar) ? nativeTar : 'tar';
  const extract = tar === 'tar' && /\.zip$/i.test(abs)
    ? { command: 'unzip', args: ['-q', abs, '-d', dir] }
    : { command: tar, args: ['-xf', abs, '-C', dir] };
  try {
    const result = await runCommand({ ...extract, timeoutMs: 300000, signal });
    if (result.code !== 0) throw new Error(`解压失败：${result.tail.split('\n').slice(-2).join(' ')}`);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  // 压缩包里如果只有一层目录，就进那层
  const entries = (await readdir(dir, { withFileTypes: true })).filter((entry) => !entry.name.startsWith('.'));
  if (!keepArchiveRoot && entries.length === 1 && entries[0].isDirectory()) {
    return { dir: path.join(dir, entries[0].name), cleanup: async () => { await rm(dir, { recursive: true, force: true }); }, archive: abs };
  }
  return { dir, cleanup: async () => { await rm(dir, { recursive: true, force: true }); }, archive: abs };
}
