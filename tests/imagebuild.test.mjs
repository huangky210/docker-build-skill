// 自动打镜像：扫描 → 计划 → 生成 Dockerfile → 构建/冒烟/测试。
// 这是工具现在的核心路径（给一个代码目录就能出镜像），所以覆盖得细一些。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanSource, prepareSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan, renderPlan, FIELDS } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile, DEFAULT_DOCKERIGNORE, detectLockfiles } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOLCHAIN, 'bin', 'toolchain.mjs');

function cli(args, options = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: TOOLCHAIN, env, timeout: options.timeout || 900000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: `${stdout}${stderr}` }));
  });
}

async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'img-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}

const NODE_APP = {
  'package.json': { name: 'demo-svc', version: '1.2.3', type: 'module', scripts: { start: 'node src/server.mjs', test: 'node --test' } },
  'src/server.mjs': "import http from 'node:http';\nconst PORT = process.env.PORT || 6100;\nhttp.createServer((q,s)=>{ if (q.url==='/healthz') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT);\n",
};

test('扫描 Node 项目：栈、端口、健康检查、启动/测试命令', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    assert.equal(scan.stack, 'node');
    assert.equal(scan.facts.port.value, 6100);
    assert.match(scan.facts.port.source, /server\.mjs/);
    assert.equal(scan.facts.healthPath.value, '/healthz');
    assert.equal(scan.facts.startCommand.value, 'npm run start');
    assert.equal(scan.facts.testCommand.value, 'npm test');
    assert.match(scan.facts.baseImage.value, /^node:\d+-alpine$/);
    assert.equal(scan.suggestedTag, 'demo-svc:1.2.3');
    assert.equal(scan.hasDockerfile, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('扫描 Python / Go / 静态站 / 未知', async () => {
  const python = await project({ 'requirements.txt': 'fastapi\nuvicorn\n', 'main.py': 'print(1)' });
  const go = await project({ 'go.mod': 'module demo\n', 'main.go': 'package main' });
  const stat = await project({ 'index.html': '<html></html>' });
  const unknown = await project({ 'readme.txt': 'hi' });
  try {
    assert.equal((await scanSource(python)).stack, 'python');
    assert.match((await scanSource(python)).facts.baseImage.value, /^python:/);
    assert.match((await scanSource(go)).facts.baseImage.value, /^golang:/);
    const staticScan = await scanSource(stat);
    assert.equal(staticScan.stack, 'static');
    assert.match(staticScan.facts.baseImage.value, /^nginx:/);
    const unknownScan = await scanSource(unknown);
    assert.equal(unknownScan.stack, 'unknown');
    assert.ok(unknownScan.notes.some((note) => /没识别出语言栈/.test(note)));
  } finally {
    for (const dir of [python, go, stat, unknown]) await rm(dir, { recursive: true, force: true });
  }
});

test('扫描优先用 Dockerfile 的 EXPOSE 与 FROM', async () => {
  const root = await project({
    ...NODE_APP,
    Dockerfile: 'ARG BASE=node:20-bookworm\nFROM ${BASE}\nEXPOSE 7777\n',
  });
  try {
    const scan = await scanSource(root);
    assert.equal(scan.hasDockerfile, true);
    assert.equal(scan.facts.port.value, 7777, 'EXPOSE 优先于源码里的端口');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('计划：推测值标 confirm、缺必填标 missing、用户覆盖后变 ok', async () => {
  const root = await project({ 'readme.txt': 'nothing' });
  try {
    const scan = await scanSource(root);
    let plan = buildPlan({ scan, overrides: {}, sourceLabel: root });
    // 未知栈：启动命令推不出来 → missing
    const start = plan.items.find((item) => item.key === 'startCommand');
    assert.equal(start.status, 'missing');
    assert.ok(plan.blockers.length > 0);
    // 平台永远是推测 → confirm
    const platform = plan.items.find((item) => item.key === 'platform');
    assert.equal(platform.status, 'confirm');

    plan = buildPlan({ scan, overrides: { startCommand: 'node app.js', baseImage: 'node:22-slim' }, sourceLabel: root });
    assert.equal(plan.items.find((item) => item.key === 'startCommand').status, 'ok');
    assert.equal(plan.items.find((item) => item.key === 'baseImage').source, '命令行指定');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('计划校验：端口/平台/镜像名不合法要拦下', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    const bad = buildPlan({ scan, overrides: { port: '99999', platform: 'windows/x64', tag: 'Bad Tag!' }, sourceLabel: root });
    const errors = validatePlan(bad);
    assert.ok(errors.some((error) => /端口/.test(error)));
    assert.ok(errors.some((error) => /平台/.test(error)));
    assert.ok(errors.some((error) => /镜像名/.test(error)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('计划渲染：每项都显示值与来源，缺项汇总', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    const plan = buildPlan({ scan, overrides: {}, sourceLabel: '/tmp/demo' });
    const text = renderPlan(plan);
    for (const def of FIELDS) assert.ok(text.includes(def.label), `计划里缺字段：${def.label}`);
    assert.match(text, /npm run start/);
    assert.match(text, /← package\.json 的 start 脚本/, '要标出来源');
    assert.match(text, /需确认 \d+ 项/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('生成 Dockerfile：Node 多阶段、没有依赖也能建（node_modules 兜底）', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    const plan = buildPlan({ scan, overrides: {}, sourceLabel: root });
    const text = renderDockerfile(plan, { lockfiles: await detectLockfiles(root) });
    assert.match(text, /FROM node:\d+-alpine AS deps/);
    assert.match(text, /npm install/);
    assert.match(text, /RUN mkdir -p \/app\/node_modules/, '没有依赖时 npm 不建目录，COPY 会失败');
    assert.match(text, /COPY --from=deps/);
    assert.match(text, /EXPOSE 6100/);
    assert.match(text, /CMD \["sh", "-c", "npm run start"\]/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('生成 Dockerfile：Python / Go / 静态各用对的底座', async () => {
  const python = await project({ 'requirements.txt': 'flask\n', 'app.py': 'x' });
  const go = await project({ 'go.mod': 'module demo\n', 'main.go': 'package main' });
  const stat = await project({ 'index.html': '<html></html>' });
  try {
    for (const [dir, pattern] of [[python, /FROM python:/], [go, /FROM golang:/], [stat, /FROM nginx:/]]) {
      const scan = await scanSource(dir);
      const plan = buildPlan({ scan, overrides: {}, sourceLabel: dir });
      const text = renderDockerfile(plan, { lockfiles: await detectLockfiles(dir) });
      assert.match(text, pattern);
      assert.match(text, /EXPOSE \d+/);
    }
  } finally {
    for (const dir of [python, go, stat]) await rm(dir, { recursive: true, force: true });
  }
});

test('.dockerignore 排除不该进镜像的东西', () => {
  for (const name of ['node_modules', '.git', 'dist', '.env', '*.log']) {
    assert.ok(DEFAULT_DOCKERIGNORE.includes(name), `.dockerignore 应包含 ${name}`);
  }
});

test('压缩包输入也能扫（zip / tar.gz）', async () => {
  const root = await project(NODE_APP);
  const archiveDir = await mkdtemp(path.join(tmpdir(), 'img-arc-'));
  try {
    const tar = path.join(archiveDir, 'src.tar.gz');
    await new Promise((resolve, reject) => {
      execFile('tar', ['-czf', tar, '-C', root, '.'], (error) => (error ? reject(error) : resolve()));
    });
    const prepared = await prepareSource(tar);
    try {
      const scan = await scanSource(prepared.dir);
      assert.equal(scan.stack, 'node');
      assert.equal(scan.facts.port.value, 6100);
    } finally {
      await prepared.cleanup();
    }
    assert.equal(await prepareSource(root).then((item) => item.archive), null, '目录输入没有 archive');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(archiveDir, { recursive: true, force: true });
  }
});

test('CLI --dry-run 只扫描不构建，退出码 0', async () => {
  const root = await project(NODE_APP);
  try {
    const result = await cli(['build', root, '--dry-run']);
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /打镜像需要这些信息/);
    assert.match(result.out, /--dry-run/);
    assert.match(result.out, /npm run start/);
    assert.ok(!/构建完成/.test(result.out), 'dry-run 不应真的构建');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI 必填项缺失且非交互时退出码 2，并说清缺什么', async () => {
  const root = await project({ 'readme.txt': 'nothing' });
  try {
    const result = await cli(['build', root, '--yes']);
    assert.equal(result.code, 2, result.out);
    assert.match(result.out, /必须提供|没能识别语言栈/);
    assert.match(result.out, /--base|--start/, '要告诉人用哪个参数补');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('端到端：没有 Dockerfile 的 Node 项目，自动生成并构建成功、冒烟通过', async (t) => {
  const dockerOk = await new Promise((resolve) => execFile('docker', ['info'], { timeout: 20000 }, (error) => resolve(!error)));
  if (!dockerOk) return t.skip('Docker 不可用');
  const root = await project(NODE_APP);
  const tag = `tc-e2e-${process.pid}:1`;
  try {
    const result = await cli(['build', root, '--yes', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    try {
      assert.equal(result.code, 0, result.out);
      assert.match(result.out, /自动生成 Dockerfile/);
      assert.match(result.out, /构建完成/);
      assert.match(result.out, /冒烟通过/);
      assert.match(result.out, /镜像：/);
    } finally {
      await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('--dry-run --json：stdout 是纯 JSON，供 agent 解析', async () => {
  const root = await project(NODE_APP);
  try {
    const result = await cli(['build', root, '--dry-run', '--json']);
    assert.equal(result.code, 0, result.out);
    // stdout 里必须只有 JSON（人读信息走 stderr）
    const jsonStart = result.out.indexOf('{');
    const parsed = JSON.parse(result.out.slice(jsonStart, result.out.lastIndexOf('}') + 1));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.stack, 'node');
    assert.ok(Array.isArray(parsed.items));
    for (const item of parsed.items) {
      assert.ok(['ok', 'confirm', 'missing', 'skip'].includes(item.status), `未知状态：${item.status}`);
      assert.ok('source' in item && 'label' in item);
    }
    assert.ok(parsed.toConfirm.length > 0, '平台/镜像名这类推测项要出现在 toConfirm');
    assert.equal(parsed.missing.length, 0, '这个项目不该有缺必填');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('中断：abortBuild 幂等，且能清理登记的资源', async () => {
  const { abortBuild, activeResources } = await import('../skills/docker-build/src/imagebuild/build.mjs');
  // 没有活跃资源时调用不应该抛
  await abortBuild();
  await abortBuild();
  const resources = activeResources();
  assert.equal(resources.container, null);
  assert.equal(resources.cleanup, null);
});

test('Dockerfile 的 FROM 优先于栈推断（自定义底座的场景）', async () => {
  const root = await project({
    ...NODE_APP,
    Dockerfile: 'ARG NODE_BASE_IMAGE=node:22-bookworm\nFROM ${NODE_BASE_IMAGE}\nEXPOSE 5320\n',
  });
  try {
    const scan = await scanSource(root);
    assert.equal(scan.facts.baseImage.value, 'node:22-bookworm', '要看 Dockerfile 的 FROM，不是栈默认值');
    assert.match(scan.facts.baseImage.source, /Dockerfile/);
    assert.equal(scan.facts.port.value, 5320);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
