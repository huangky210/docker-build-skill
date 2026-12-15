// 扫描完善 + 上下游衔接的专项测试：
//   - Dockerfile 解析（ARG 累积 / 多阶段 / --platform / 包管理器归类）
//   - 子目录栈（monorepo）：栈根识别、inspect、构建上下文
//   - 环境变量与健康路径的泛化识别
//   - 生成 Dockerfile 时安装扫描到的系统包与 Python 依赖
//   - 测试容器注入运行时 env
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../skills/docker-build/src/imagebuild/analyze.mjs';
import { scanSource, prepareSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile, detectLockfiles } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOLCHAIN, 'bin', 'toolchain.mjs');

const dockerReady = () => new Promise((resolve) => execFile('docker', ['info'], { timeout: 20000 }, (error) => resolve(!error)));
const skip = (await dockerReady()) ? false : 'Docker 不可用';

async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'deep-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}
function runCli(args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
  return new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { cwd: TOOLCHAIN, env, timeout: 600000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, out: `${stdout}${stderr}` })));
}

const NODE_APP = {
  'package.json': { name: 'deep-demo', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
  'src/server.mjs': "import http from 'node:http'; const PORT = process.env.PORT || 6600; http.createServer((q,s)=>{ if(q.url==='/health') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT);\n",
};

test('Dockerfile 解析：多 ARG 累积、--platform、AS 多阶段、包管理器归类', async () => {
  const root = await project({
    Dockerfile: [
      'ARG NODE_IMAGE=node:22-bookworm',
      'ARG APP_DIR=/app',
      'FROM ${NODE_IMAGE} AS build',
      'ARG NODE_IMAGE=node:22-bookworm',
      'RUN apt-get update && apt-get install -y --no-install-recommends build-essential',
      'FROM --platform=$TARGETPLATFORM node:22-alpine AS runtime',
      'RUN apk add --no-cache python3 py3-pip',
      'WORKDIR ${APP_DIR}',
      'EXPOSE 8080',
      'CMD ["node", "server.js"]',
    ].join('\n'),
    'server.js': 'console.log(1)',
  });
  try {
    const analysis = await analyzeProject(root);
    const df = analysis.dockerfiles[0];
    assert.deepEqual(df.stages.map((stage) => stage.as), ['build', 'runtime'], '应识别多阶段与 AS 别名');
    assert.deepEqual(df.froms, ['node:22-bookworm', 'node:22-alpine'], 'ARG 要能累积并展开，--platform 不能当成镜像名');
    assert.equal(df.baseImage, 'node:22-alpine', '取最后一个 stage 作为运行镜像');
    assert.deepEqual(df.systemByManager.apt, ['build-essential']);
    assert.deepEqual(df.systemByManager.apk, ['python3', 'py3-pip']);
    assert.equal(df.healthcheck, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('子目录栈（monorepo）：栈根识别、inspect、计划与生成 Dockerfile 都对', async () => {
  const root = await project({
    'README.md': '# monorepo',
    'services/api/requirements.txt': 'fastapi>=0.110\nuvicorn>=0.29\n',
    'services/api/app.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/health")\ndef health():\n    return {"ok": True}\n',
  });
  try {
    const scan = await scanSource(root);
    assert.equal(scan.stack, 'python', '根目录没有标记时应从分析结果识别到 Python');
    assert.equal(scan.stackRoot, 'services/api', '栈根应指向子目录');
    assert.equal(scan.facts.installCommand.value, 'pip install --no-cache-dir -r requirements.txt');
    assert.match(scan.facts.startCommand.value, /uvicorn app:app/, 'inspect 要在栈根里找入口，而不是项目根');
    assert.equal(scan.facts.port.value, 8080, 'FastAPI 项目没有端口线索时用默认值');
    assert.equal(scan.facts.healthPath.value, '/health');

    const plan = buildPlan({ scan, overrides: {}, sourceLabel: root });
    assert.equal(plan.stackRoot, 'services/api');
    assert.deepEqual(validatePlan(plan), [], '子目录栈不应因缺必填而卡住');
    const text = renderDockerfile(plan, { lockfiles: await detectLockfiles(path.join(root, 'services/api')) });
    assert.match(text, /COPY requirements\.txt \.\//, '上下文是栈根，requirements.txt 就在根');
    assert.match(text, /CMD \["sh", "-c", "uvicorn app:app --host 0\.0\.0\.0 --port 8080"\]/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('子目录 Node 项目：生成 Dockerfile 用子目录做上下文并构建成功', { skip }, async () => {
  const root = await project({
    'README.md': '# repo',
    'apps/web/package.json': { name: 'web-app', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'apps/web/src/server.mjs': "import http from 'node:http'; const PORT = process.env.PORT || 6700; http.createServer((q,s)=>{ if(q.url==='/health') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT, () => console.log('up'));\n",
  });
  const tag = `tc-deep-subdir-${process.pid}:1`;
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(result.code, 0, result.out);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'), result.stdout.lastIndexOf('}') + 1));
    assert.equal(report.ok, true);
    assert.equal(report.smoke.ok, true);
    assert.match(report.dockerfile || '', /COPY package\.json \.\//, '应自动生成 Dockerfile 并以子目录为上下文');
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('环境变量泛化：JS 解构 / import.meta.env / Go LookupEnv / Java @Value / .env', async () => {
  const root = await project({
    ...NODE_APP,
    'src/config.mjs': "const { FROM_DESTRUCTURE, WITH_DEFAULT = 'x' } = process.env;\nexport const v = import.meta.env.VITE_API_URL;\n",
    'go/main.go': 'package main\nimport "os"\nfunc main(){ v, _ := os.LookupEnv("GO_LOOKUP"); _ = v }\n',
    'java/App.java': 'class App { @Value("${JAVA_PROP:default}") String v; }',
    '.env': 'PORT=7777\nFROM_DOTENV=1\n',
  });
  try {
    const scan = await scanSource(root);
    for (const name of ['FROM_DESTRUCTURE', 'WITH_DEFAULT', 'VITE_API_URL', 'GO_LOOKUP', 'JAVA_PROP', 'FROM_DOTENV']) {
      assert.ok(scan.facts.envNames.value.includes(name), `漏了环境变量 ${name}`);
    }
    assert.equal(scan.facts.port.value, 7777, '.env 里的 PORT 应作为端口线索');
    assert.match(scan.facts.port.source, /\.env/);
    // 只收名字，不出现值
    assert.ok(!scan.facts.envNames.value.some((name) => /7777|default/.test(name)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('健康路径泛化：路由字面量识别 + 按规范度排序', async () => {
  const root = await project({
    ...NODE_APP,
    'src/routes.mjs': `export const routes = ['/ping', '/healthz', '/api/ready', '/custom-status'];`,
  });
  try {
    const scan = await scanSource(root);
    // /health 规范度最高（来自 server.mjs），即使 routes.mjs 里还有 /healthz、/ping 等候选
    assert.equal(scan.facts.healthPath.value, '/health', '/health 应优先于 /healthz、/ping、/api/ready');
    assert.match(scan.facts.healthPath.source, /server\.mjs/);
    const paths = scan.analysis.signals.health.map((item) => item.path);
    for (const candidate of ['/health', '/healthz', '/ping', '/api/ready', '/custom-status']) {
      assert.ok(paths.includes(candidate), `信号里应包含路由 ${candidate}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('compose：environment 的 map 写法与 env_file', async () => {
  const root = await project({
    'compose.yaml': [
      'services:',
      '  api:',
      '    build: .',
      '    ports:',
      '      - "3000:3000"',
      '    environment:',
      '      MAP_SECRET: abc',
      '      MAP_TOKEN: def',
      '    env_file:',
      '      - .env.production',
      '    command: node server.js',
    ].join('\n'),
    'server.js': 'console.log(1)',
  });
  try {
    const analysis = await analyzeProject(root);
    const api = analysis.compose[0].services[0];
    assert.deepEqual(api.env.sort(), ['MAP_SECRET', 'MAP_TOKEN']);
    assert.deepEqual(api.envFiles, ['.env.production']);
    const scan = await scanSource(root);
    assert.ok(scan.facts.envNames.value.includes('MAP_SECRET'));
    assert.equal(scan.facts.port.value, 3000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Python 清单：environment.yml 与 setup.py 也能解析', async () => {
  const root = await project({
    'conda/environment.yml': 'name: demo\ndependencies:\n  - python=3.11\n  - numpy=1.26\n  - pandas\n  - pip\n  - pip:\n      - requests\n',
    'pkg/setup.py': "from setuptools import setup\nsetup(name='x', install_requires=['flask>=2.0', 'sqlalchemy>=2.0'])\n",
    'main.py': 'print(1)',
  });
  try {
    const scan = await scanSource(root);
    const packages = scan.facts.pythonPackages.value;
    for (const pkg of ['numpy', 'pandas', 'requests', 'flask', 'sqlalchemy']) {
      assert.ok(packages.includes(pkg), `漏了 Python 包 ${pkg}`);
    }
    assert.deepEqual(scan.analysis.coverage.unparsed, [], '已解析的清单不应报未解析');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('跨发行版系统包：apt-only 自动选 Debian 基础镜像；显式 alpine 时映射常见包并标注无法翻译的包', async () => {
  const root = await project({
    ...NODE_APP,
    'scripts/setup.sh': '#!/bin/sh\napt-get update && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg libgl1 fonts-noto-cjk && rm -rf /var/lib/apt/lists/*\n',
    'vendor/py/requirements.txt': 'fastapi>=0.110\nuvicorn>=0.29\n',
  });
  try {
    const scan = await scanSource(root);
    // 检测到 apt 系统包且没有 apk 包：Node 默认基础镜像应从 alpine 换成 Debian 系
    assert.equal(scan.facts.baseImage.value, 'node:22-bookworm');
    assert.match(scan.facts.baseImage.source, /apt 系统包/);

    const defaultText = renderDockerfile(buildPlan({ scan, overrides: {}, sourceLabel: root }), { lockfiles: [] });
    assert.match(defaultText, /FROM node:22-bookworm AS deps/);
    assert.match(defaultText, /RUN apt-get update && apt-get install -y --no-install-recommends .*ffmpeg.*libgl1.*fonts-noto-cjk/, 'apt 包应直接安装');
    assert.match(defaultText, /COPY \. \.[\s\S]*RUN cd \.\/vendor\/py && python3 -m pip install --no-cache-dir -r requirements\.txt/);
    assert.doesNotMatch(defaultText, /\/tmp\/req-/, '原地安装，保留清单对同目录文件的相对引用');
    assert.match(defaultText, /ENV PIP_BREAK_SYSTEM_PACKAGES=1/);
    assert.ok(!defaultText.includes('apk add'), 'debian 上不应生成 apk');
    assert.ok(!defaultText.includes('无法自动翻译'), '全部装上了就不该有未安装提醒');

    // 用户显式指定 alpine：常见包自动翻译（python3-pip→py3-pip），翻译不了的（libgl1/fonts-noto-cjk）写进注释
    const alpineText = renderDockerfile(buildPlan({ scan, overrides: { baseImage: 'node:22-alpine' }, sourceLabel: root }), { lockfiles: [] });
    assert.match(alpineText, /RUN apk add --no-cache python3 py3-pip ffmpeg/, '常见包应翻译成 apk 包名');
    assert.match(alpineText, /# 注意：以下系统包未在 alpine 基础镜像上安装（无法自动翻译）：.*libgl1.*fonts-noto-cjk/, '翻译不了的包要明说');
    assert.ok(!alpineText.includes('apt-get install'), 'alpine 上不应生成 apt-get');
    assert.match(alpineText, /RUN cd \.\/vendor\/py && python3 -m pip install --no-cache-dir -r requirements\.txt/);

    // 只有 apk 包时不改基础镜像
    const apkRoot = await project({
      ...NODE_APP,
      'scripts/setup.sh': '#!/bin/sh\napk add --no-cache curl jq\n',
    });
    try {
      const apkScan = await scanSource(apkRoot);
      assert.equal(apkScan.facts.baseImage.value, 'node:22-alpine', 'apk 包与 alpine 基础镜像匹配，不需要换');
      const apkText = renderDockerfile(buildPlan({ scan: apkScan, overrides: {}, sourceLabel: apkRoot }), { lockfiles: [] });
      assert.match(apkText, /RUN apk add --no-cache curl jq/);
    } finally {
      await rm(apkRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Go：apt 系统包时运行时改用 Debian 系；apk 时保持 alpine', async () => {
  const goApp = {
    'go.mod': 'module demo\ngo 1.22\n',
    'main.go': 'package main\nfunc main(){}\n',
  };
  const aptRoot = await project({ ...goApp, 'scripts/setup.sh': 'apt-get install -y curl ffmpeg\n' });
  const apkRoot = await project({ ...goApp, 'scripts/setup.sh': 'apk add --no-cache curl\n' });
  try {
    const aptText = renderDockerfile(buildPlan({ scan: await scanSource(aptRoot), overrides: {}, sourceLabel: aptRoot }), { lockfiles: [] });
    assert.match(aptText, /FROM debian:bookworm-slim/);
    assert.match(aptText, /apt-get install -y --no-install-recommends curl ffmpeg/);
    assert.ok(!aptText.includes('FROM alpine:3.20'), 'apt 包不应在 alpine 运行时里装');

    const apkText = renderDockerfile(buildPlan({ scan: await scanSource(apkRoot), overrides: {}, sourceLabel: apkRoot }), { lockfiles: [] });
    assert.match(apkText, /FROM alpine:3.20/);
    assert.match(apkText, /apk add --no-cache curl ca-certificates tzdata/);
  } finally {
    await rm(aptRoot, { recursive: true, force: true });
    await rm(apkRoot, { recursive: true, force: true });
  }
});

test('构建上下文：合并源码 .dockerignore（不覆盖），并排除自动生成的 Dockerfile.auto', async () => {
  const { stageContext, mergeDockerignore } = await import('../skills/docker-build/src/imagebuild/dockerfile.mjs');
  const root = await project({
    ...NODE_APP,
    '.dockerignore': '# 项目自己的规则\nsecret-data\n*.snap\nnode_modules\n',
    'secret-data/token.txt': 'do-not-ship',
  });
  try {
    const merged = mergeDockerignore('node_modules\n.env\n', 'secret-data\n*.snap\nnode_modules\n');
    assert.equal((merged.match(/^node_modules$/gm) || []).length, 1, '重复规则应去重');
    assert.match(merged, /secret-data/);
    assert.match(merged, /\*\.snap/);
    assert.match(merged, /来自源码里的 \.dockerignore/);

    const staged = await stageContext({ sourceDir: root, dockerfileText: 'FROM node:22-alpine\nCMD ["node","src/server.mjs"]\n' });
    try {
      const ignore = await (await import('node:fs/promises')).readFile(path.join(staged.context, '.dockerignore'), 'utf8');
      assert.match(ignore, /secret-data/, '用户规则应保留');
      assert.match(ignore, /Dockerfile\.auto/, '自动生成的 Dockerfile 不进构建上下文');
      assert.match(ignore, /node_modules/, '默认规则仍在');
    } finally {
      await staged.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('测试命令会注入运行时 env（--env-file），但不进镜像', { skip }, async () => {
  const root = await project({
    'package.json': { name: 'env-test', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs', test: 'node scripts/test.mjs' } },
    'src/server.mjs': "import http from 'node:http'; const PORT = process.env.PORT || 6800; http.createServer((q,s)=>{ if(q.url==='/health') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT);\n",
    'scripts/test.mjs': "if (!process.env.TEST_TOKEN) { console.error('缺 TEST_TOKEN'); process.exit(1); } console.log('tests ok');\n",
    'smoke.env': 'TEST_TOKEN=secret\n',
  });
  const tag = `tc-deep-testenv-${process.pid}:1`;
  const envFile = path.join(root, 'smoke.env');
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--env-file', envFile, '--test', 'npm test', '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(result.code, 0, result.out);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'), result.stdout.lastIndexOf('}') + 1));
    assert.equal(report.test.code, 0, '测试容器要拿到运行时 env');
    // 镜像里不能带上 env 值
    const inspect = await new Promise((resolve) => execFile('docker', ['image', 'inspect', '--format', '{{json .Config.Env}}', tag], (error, stdout) => resolve(String(stdout))));
    assert.ok(!inspect.includes('TEST_TOKEN'), '运行时 env 不能写进镜像');
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('压缩包输入支持 tar.bz2 / tar.xz', async () => {
  const root = await project({ ...NODE_APP });
  const archiveDir = await mkdtemp(path.join(tmpdir(), 'deep-arch-'));
  try {
    for (const [flag, ext] of [['-cjf', 'tar.bz2'], ['-cJf', 'tar.xz']]) {
      const archive = path.join(archiveDir, `src.${ext}`);
      await new Promise((resolve, reject) => execFile('tar', [flag, archive, '-C', root, '.'], (error) => (error ? reject(error) : resolve())));
      const prepared = await prepareSource(archive);
      try {
        const scan = await scanSource(prepared.dir);
        assert.equal(scan.stack, 'node', `${ext} 压缩包应能正常扫描`);
      } finally {
        await prepared.cleanup();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(archiveDir, { recursive: true, force: true });
  }
});
