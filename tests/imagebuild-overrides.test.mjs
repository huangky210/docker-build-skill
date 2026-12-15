// 多语言 / 前后端依赖分层 / 全字段人工覆盖（--set、Web API、Dockerfile 生效）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, renderPlan, FIELDS } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';
import { startBuildServer } from '../skills/docker-build/src/imagebuild/web.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOLCHAIN, 'bin', 'toolchain.mjs');

async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'ovr-'));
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
  return new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { cwd: TOOLCHAIN, env, timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, out: `${stdout}${stderr}` })));
}
const parsePlan = (stdout) => JSON.parse(stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1));

const NODE_APP = {
  'package.json': { name: 'lang-demo', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
  'src/server.mjs': "import http from 'node:http'; const PORT = 6950; http.createServer((q,s)=>{ if(q.url==='/health') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT);\n",
};

test('多语言：Node + Python 项目语言为「Node.js + Python」；单一语言/其它生态也正确', async () => {
  const multi = await project({
    ...NODE_APP,
    'vendor/api/requirements.txt': 'fastapi>=0.110\nuvicorn>=0.29\n',
  });
  const javaOnly = await project({
    'pom.xml': '<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>',
    'src/main/java/App.java': 'public class App {}',
  });
  try {
    const scan = await scanSource(multi);
    assert.equal(scan.stackLabel, 'Node.js + Python');
    assert.deepEqual(scan.languages, ['Node.js', 'Python']);

    const plan = buildPlan({ scan, overrides: {}, sourceLabel: multi });
    assert.equal(plan.value('stackLabel'), 'Node.js + Python');
    assert.deepEqual(plan.languages, ['Node.js', 'Python']);
    assert.match(renderPlan(plan), /Node\.js \+ Python/);

    const plain = await scanSource(path.join(TOOLCHAIN, 'examples', 'hello-api'));
    assert.equal(plain.stackLabel, 'Node.js');
    assert.deepEqual(plain.languages, ['Node.js']);

    const java = await scanSource(javaOnly);
    assert.equal(java.stackLabel, 'Java');
    assert.deepEqual(java.languages, ['Java']);

    // 人工改语言：可写成多个，统一成 "A + B"
    const edited = buildPlan({ scan, overrides: { stackLabel: 'Node.js, Go, Python' }, sourceLabel: multi });
    assert.equal(edited.value('stackLabel'), 'Node.js + Go + Python');
    assert.ok(edited.edited.includes('stackLabel'));
  } finally {
    await rm(multi, { recursive: true, force: true });
    await rm(javaOnly, { recursive: true, force: true });
  }
});

test('依赖分层：前端依赖 / 后端依赖包按生态与包用途归类（可人工修正）', async () => {
  const fullstack = await project({
    'package.json': {
      name: 'fullstack-demo', version: '1.0.0', type: 'module',
      scripts: { start: 'node src/server.mjs' },
      dependencies: { react: '^18', 'react-dom': '^18', express: '^4', pg: '^8', dotenv: '^16' },
      devDependencies: { vite: '^5', typescript: '^5', '@types/node': '^20' },
    },
    'public/index.html': '<html><body><div id="root"></div></body></html>',
    'src/server.mjs': "import http from 'node:http'; http.createServer((q,s)=>s.end('ok')).listen(6951);\n",
    'vendor/api/requirements.txt': 'fastapi>=0.110\nuvicorn>=0.29\n',
  });
  const backendOnly = await project({
    'package.json': { name: 'api-only', version: '1.0.0', scripts: { start: 'node server.js' }, dependencies: { express: '^4', pg: '^8' } },
    'server.js': "require('http').createServer((q,s)=>s.end('ok')).listen(6952);\n",
  });
  try {
    const plan = buildPlan({ scan: await scanSource(fullstack), overrides: {}, sourceLabel: fullstack });
    const frontend = plan.value('frontendDeps');
    for (const pkg of ['react', 'react-dom', 'vite', 'typescript', '@types/node']) assert.ok(frontend.includes(pkg), `前端依赖漏了 ${pkg}`);
    assert.ok(!frontend.includes('express') && !frontend.includes('pg'), '后端包不应进前端依赖');
    const backend = plan.value('backendPackages');
    for (const pkg of ['express', 'pg', 'fastapi', 'uvicorn']) assert.ok(backend.includes(pkg), `后端依赖漏了 ${pkg}`);
    assert.ok(!backend.includes('react'), '前端包不应进后端依赖');
    assert.deepEqual(plan.value('pythonPackages'), ['fastapi', 'uvicorn']);
    assert.match(plan.value('backendDeps'), /已核查：存在后端依赖/);

    // 纯 Node 后端（没有前端源码）：npm 包归后端，前端依赖为空（可跳过）
    const api = buildPlan({ scan: await scanSource(backendOnly), overrides: {}, sourceLabel: backendOnly });
    assert.deepEqual(api.value('backendPackages'), ['express', 'pg']);
    assert.equal(api.value('frontendDeps'), null);
    // 人工改依赖清单：前后端都能覆盖
    const edited = buildPlan({ scan: await scanSource(backendOnly), overrides: { frontendDeps: 'react, vite', backendPackages: ['express', 'redis'] }, sourceLabel: backendOnly });
    assert.deepEqual(edited.value('frontendDeps'), ['react', 'vite']);
    assert.deepEqual(edited.value('backendPackages'), ['express', 'redis']);
  } finally {
    await rm(fullstack, { recursive: true, force: true });
    await rm(backendOnly, { recursive: true, force: true });
  }
});

test('所有字段都可人工覆盖：--dry-run --json 全量 overridable；--set 可改任意字段', async () => {
  const root = await project(NODE_APP);
  try {
    const base = await runCli(['build', root, '--dry-run', '--json']);
    assert.equal(base.code, 0, base.out);
    const basePlan = parsePlan(base.stdout);
    assert.ok(basePlan.items.every((item) => item.overridable === true), '所有字段都应 overridable');
    // 每个字段都能用 --set 覆盖（构造一轮全部字段的覆盖）
    const sets = [
      'stackLabel=Node.js + Python', 'scanCoverage=人工核对：扫描 2 个文件', 'installCommand=npm install --no-audit',
      'frontendDeps=react, vite', 'backendPackages=express, redis', 'pythonPackages=fastapi, uvicorn',
      'systemPackages=curl, jq', 'envNames=API_KEY, SECRET', 'backendDeps=人工核查：有后端依赖',
      'baseImage=node:22-bookworm', 'buildCommand=npm run build', 'startCommand=node src/server.mjs',
      'port=6950', 'healthPath=/api/health', 'platform=linux/arm64', 'tag=custom:9.9', 'testCommand=node --version',
    ].flatMap((pair) => ['--set', pair]);
    const all = await runCli(['build', root, '--dry-run', '--json', ...sets]);
    assert.equal(all.code, 0, all.out);
    const edited = parsePlan(all.stdout);
    for (const item of edited.items) {
      if (item.key === 'source') { assert.match(item.source, /命令行/); continue; } // 源码路径由输入/--set source 决定
      assert.equal(item.source, '命令行指定', `${item.key} 应显示为人工指定`);
      assert.ok(edited.edited.includes(item.key), `${item.key} 应计入 edited`);
    }
    assert.equal(edited.items.find((i) => i.key === 'stackLabel').value, 'Node.js + Python');
    assert.deepEqual(edited.items.find((i) => i.key === 'frontendDeps').value, ['react', 'vite']);
    assert.deepEqual(edited.items.find((i) => i.key === 'backendPackages').value, ['express', 'redis']);
    assert.deepEqual(edited.items.find((i) => i.key === 'pythonPackages').value, ['fastapi', 'uvicorn']);
    assert.deepEqual(edited.items.find((i) => i.key === 'systemPackages').value, ['curl', 'jq']);
    assert.deepEqual(edited.items.find((i) => i.key === 'envNames').value, ['API_KEY', 'SECRET']);
    assert.equal(edited.items.find((i) => i.key === 'port').value, 6950);
    assert.equal(edited.items.find((i) => i.key === 'healthPath').value, '/api/health');
    assert.equal(edited.items.find((i) => i.key === 'platform').value, 'linux/arm64');
    assert.equal(edited.items.find((i) => i.key === 'tag').value, 'custom:9.9');
    assert.equal(edited.items.find((i) => i.key === 'source').value, edited.source);

    // --set source=<路径>：换成新源码重新扫描
    const other = await project({ 'package.json': { name: 'other', version: '1.0.0', scripts: { start: 'node main.js' } }, 'main.js': 'console.log(1)' });
    try {
      const switched = await runCli(['build', root, '--dry-run', '--json', '--set', `source=${other}`]);
      assert.equal(switched.code, 0, switched.out);
      const switchedPlan = parsePlan(switched.stdout);
      assert.equal(switchedPlan.source, other);
      assert.equal(switchedPlan.stackLabel, 'Node.js');
      assert.match(switchedPlan.items.find((i) => i.key === 'scanCoverage').value, /已扫描 2 个文件/);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('生成的 Dockerfile 会采用人工改过的依赖/系统包/Python 包', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    // 人工补充：Python 依赖 + 系统包（默认 alpine 基础镜像）
    const added = buildPlan({
      scan,
      overrides: {
        stackLabel: 'Node.js + Python',
        pythonPackages: ['fastapi', 'uvicorn'],
        systemPackages: ['curl', 'jq'],
      },
      sourceLabel: root,
    });
    const text = renderDockerfile(added, { lockfiles: [] });
    assert.match(text, /RUN apk add --no-cache curl jq python3 py3-pip/, '人工加的系统包与 Python 运行时应安装');
    assert.match(text, /RUN python3 -m pip install --no-cache-dir fastapi uvicorn/, '人工加的 Python 包应 pip 安装');
    assert.ok(!/COPY [^\n]*requirements\.txt/.test(text), '没有清单时不应自动 COPY requirements');
    assert.ok(text.includes('CMD ["sh", "-c", "npm run start"]'));

    // 清空人工清单 → 不再安装
    const cleared = buildPlan({ scan, overrides: { pythonPackages: [], systemPackages: [] }, sourceLabel: root });
    const clearedText = renderDockerfile(cleared, { lockfiles: [] });
    assert.ok(!clearedText.includes('pip install'), '清空 Python 依赖后不应再 pip 安装');
    assert.ok(!clearedText.includes('apt-get install') && !clearedText.includes('apk add'), '清空系统依赖后不应再装包');

    // 跨发行版：人工填的 apt 包名在 alpine 下自动翻译；在 debian 基础镜像下按 apt 安装
    const alpine = buildPlan({ scan, overrides: { baseImage: 'node:22-alpine', systemPackages: ['python3-pip', 'curl'] }, sourceLabel: root });
    assert.match(renderDockerfile(alpine, { lockfiles: [] }), /RUN apk add --no-cache py3-pip curl/);
    const debian = buildPlan({ scan, overrides: { baseImage: 'node:22-bookworm', systemPackages: ['python3-pip', 'curl'] }, sourceLabel: root });
    assert.match(renderDockerfile(debian, { lockfiles: [] }), /RUN apt-get update && apt-get install -y --no-install-recommends python3-pip curl/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Python 主栈：人工改 Python 依赖后以人工清单为准（不再自动套 requirements.txt）', async () => {
  const root = await project({
    'requirements.txt': 'fastapi>=0.110\nuvicorn>=0.29\n',
    'app.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
  });
  try {
    const scan = await scanSource(root);
    assert.equal(scan.stackLabel, 'Python');
    const auto = buildPlan({ scan, overrides: {}, sourceLabel: root });
    const autoText = renderDockerfile(auto, { lockfiles: [] });
    assert.ok(autoText.includes('COPY requirements.txt ./'), '默认按 requirements.txt 安装');

    const edited = buildPlan({ scan, overrides: { pythonPackages: ['gunicorn', 'uvicorn'] }, sourceLabel: root });
    const editedText = renderDockerfile(edited, { lockfiles: [] });
    assert.match(editedText, /RUN python3 -m pip install --no-cache-dir gunicorn uvicorn/);
    assert.ok(!editedText.includes('pip install --no-cache-dir -r requirements.txt'), '人工清单优先，不应再跑 requirements.txt 安装');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Web 计划接口：带前后端依赖/多语言/全部可改字段；能按任意覆盖生成计划', async () => {
  const root = await project({
    ...NODE_APP,
    'package.json': { ...NODE_APP['package.json'], dependencies: { react: '^18', express: '^4' } },
    'public/index.html': '<html></html>',
    'vendor/api/requirements.txt': 'fastapi>=0.110\n',
  });
  const started = await startBuildServer({ port: 0 });
  try {
    const response = await fetch(`${started.url}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: root }),
    });
    const data = await response.json();
    assert.equal(data.ok, true);
    const plan = data.plan;
    assert.equal(plan.stackLabel, 'Node.js + Python');
    assert.deepEqual(plan.languages, ['Node.js', 'Python']);
    assert.deepEqual(plan.items.find((i) => i.key === 'frontendDeps').value, ['react']);
    assert.ok(plan.items.find((i) => i.key === 'backendPackages').value.includes('express'));
    assert.ok(plan.items.find((i) => i.key === 'backendPackages').value.includes('fastapi'));
    assert.ok(plan.items.every((item) => item.overridable === true), 'Web payload 里所有字段都可改');
    for (const key of ['installCommand', 'frontendDeps', 'backendPackages', 'pythonPackages', 'systemPackages', 'envNames', 'backendDeps', 'buildCommand', 'testCommand']) {
      assert.ok(plan.items.some((i) => i.key === key), `缺字段 ${key}`);
    }
    // /api/plan 也接受覆盖（用于「改了源码/字段后重新扫描」的验证）
    const editedResponse = await fetch(`${started.url}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: root, overrides: { stackLabel: 'Node.js + Go', frontendDeps: 'vue, pinia', pythonPackages: 'flask' } }),
    });
    const edited = (await editedResponse.json()).plan;
    assert.equal(edited.stackLabel, 'Node.js + Go');
    assert.deepEqual(edited.items.find((i) => i.key === 'frontendDeps').value, ['vue', 'pinia']);
    assert.deepEqual(edited.items.find((i) => i.key === 'pythonPackages').value, ['flask']);
    assert.deepEqual(edited.edited.sort(), ['frontendDeps', 'pythonPackages', 'stackLabel']);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('Web 页面：支持折叠依赖面板、语言多选 chips、所有字段输入可编辑', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(path.join(TOOLCHAIN, 'skills', 'docker-build', 'web-build', 'app.js'), 'utf8');
  assert.match(app, /DEPS_PANELS/, '缺少前后端依赖面板配置');
  assert.match(app, /<details class="dep-panel"/, '依赖面板应为可折叠的 details');
  assert.match(app, /前端依赖/, '缺前端依赖面板');
  assert.match(app, /后端依赖/, '缺后端依赖面板');
  assert.match(app, /data-lang=/, '缺语言多选 chips');
  assert.match(app, /LANGUAGE_OPTIONS/, '缺语言候选');
  assert.match(app, /item\.overridable !== false/, '所有字段默认可编辑');
  assert.match(app, /const LIST_KEYS = \[[^\]]*'frontendDeps'[^\]]*'backendPackages'/, '列表字段应包含前端/后端依赖');
  assert.match(app, /normalizeForCompare/, '需要按「与扫描结果的差异」收集人工修改');
  assert.match(app, /overrides\.source/, '源码字段修改后应走新路径');
  // 每个 FIELDS 定义的字段在页面里都应能渲染成输入控件（由通用 data-key 渲染）
  const planSrc = await readFile(path.join(TOOLCHAIN, 'skills', 'docker-build', 'src', 'imagebuild', 'plan.mjs'), 'utf8');
  const fieldKeys = [...planSrc.matchAll(/\{ key: '([a-zA-Z]+)', group:/g)].map((m) => m[1]);
  assert.equal(fieldKeys.length, FIELDS.length, 'FIELDS 数量应与源码一致');
  for (const key of fieldKeys) assert.ok(FIELDS.some((f) => f.key === key), `FIELDS 缺少 ${key}`);
});
