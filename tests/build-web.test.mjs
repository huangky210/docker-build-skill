// Web 端（tc build-serve）与 CLI 同一套语义：
//   扫描（不构建）→ 一次性确认/补充 → 构建+冒烟 → 失败停下询问 → 可中断。
// 这里测 HTTP 契约与状态机；浏览器交互另有一组 CDP 用例。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBuildServer } from '../skills/docker-build/src/imagebuild/web.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const dockerReady = () => new Promise((resolve) => execFile('docker', ['info'], { timeout: 20000 }, (error) => resolve(!error)));
const skip = (await dockerReady()) ? false : 'Docker 不可用';

async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'webbuild-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}

/** 一个最小的 Node 服务：/health 200。 */
const APP = {
  'package.json': { name: 'web-demo', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
  'src/server.mjs': `import http from 'node:http';
const PORT = Number(process.env.PORT || 6400);
http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"ok":true}'); }
  res.writeHead(404).end();
}).listen(PORT, () => console.log('up on ' + PORT));
`,
};
/** 需要环境变量才能启动的服务。 */
const ENV_APP = {
  'package.json': { name: 'web-env', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
  'src/server.mjs': `import http from 'node:http';
if (!process.env.API_KEY) { console.error('以下环境变量必须填写：API_KEY'); console.error('npm error code 1'); console.error('npm error command failed'); process.exit(1); }
http.createServer((req, res) => res.end('ok')).listen(6500);
`,
};

async function waitJob(base, jobId, timeout = 300000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const job = await (await fetch(`${base}/api/jobs/${jobId}`)).json();
    if (job.status !== 'running') return job;
    await sleep(400);
  }
  throw new Error('任务超时');
}

test('Web 静态页与 API 基本契约', async () => {
  const started = await startBuildServer({ port: 0 });
  try {
    const page = await fetch(`${started.url}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    for (const id of ['source', 'scan', 'plan-list', 'build', 'cancel', 'decide']) {
      assert.ok(html.includes(`id="${id}"`), `页面缺元素 #${id}`);
    }
    assert.equal((await fetch(`${started.url}/app.js`)).status, 200);
    // 未知路径
    assert.equal((await fetch(`${started.url}/api/nope`)).status, 404);
    // 非本机 Origin 拒绝（能跑 docker 的接口不能暴露到外网）
    const blocked = await fetch(`${started.url}/api/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ path: '/tmp' }),
    });
    assert.equal(blocked.status, 403);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
  }
});

test('扫描 API：返回计划与待确认项，不构建', async () => {
  const root = await project(APP);
  const started = await startBuildServer({ port: 0 });
  try {
    const response = await fetch(`${started.url}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: root }),
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.plan.stack, 'node');
    assert.ok(data.plan.items.length >= 8);
    assert.ok(data.plan.toConfirm.length > 0, '平台/镜像名等必须让人确认');
    assert.deepEqual(data.blockers, []);
    // 不存在的路径 → 400，且说明原因
    const bad = await fetch(`${started.url}/api/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/nope/x' }) });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /路径不存在/);
    // 缺 path → 400
    const missing = await fetch(`${started.url}/api/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    assert.equal(missing.status, 400);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('构建 API：202 + 任务完成后 ok、步骤齐全、冒烟 200', { skip }, async () => {
  const root = await project(APP);
  const started = await startBuildServer({ port: 0 });
  const tag = `tc-web-${process.pid}:1`;
  try {
    const started2 = await fetch(`${started.url}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: root, overrides: { tag, platform: process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64' } }),
    });
    assert.equal(started2.status, 202);
    const { jobId } = await started2.json();
    const job = await waitJob(started.url, jobId);
    assert.equal(job.status, 'done', JSON.stringify(job.report));
    assert.equal(job.report.ok, true);
    assert.equal(job.report.image, tag);
    assert.ok(job.report.steps.some((step) => step.name === '冒烟检查' && step.status === 'ok'));
    assert.ok(job.lines.length > 0, 'SSE 日志要有内容');
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('失败 API：冒烟失败后 report 带 missingEnv/nextSteps，可据此重试成功', { skip }, async () => {
  const root = await project(ENV_APP);
  const envFile = path.join(root, 'smoke.env');
  await writeFile(envFile, 'API_KEY=dummy\n');
  const started = await startBuildServer({ port: 0 });
  const tag = `tc-web-env-${process.pid}:1`;
  try {
    const first = await fetch(`${started.url}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: root, overrides: { tag, platform: process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64' } }),
    });
    const { jobId } = await first.json();
    const job = await waitJob(started.url, jobId);
    assert.equal(job.status, 'failed');
    assert.equal(job.report.failedAt, 'smoke');
    assert.deepEqual(job.report.missingEnv, ['API_KEY']);
    assert.ok(job.report.nextSteps.some((step) => /--env-file/.test(step)));

    // 按建议注入 env 文件重试 → 新任务成功
    const retry = await fetch(`${started.url}/api/jobs/${jobId}/decide`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'retry-env', envFile }),
    });
    assert.equal(retry.status, 202);
    const { jobId: nextId } = await retry.json();
    const done = await waitJob(started.url, nextId);
    assert.equal(done.status, 'done', JSON.stringify(done.report));
    assert.equal(done.report.smoke?.ok, true);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('中断 API：cancel 后任务为 cancelled，且没有残留容器', { skip }, async () => {
  const root = await project({
    'package.json': { name: 'web-slow', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'src/server.mjs': "console.log('hi')",
    Dockerfile: 'FROM node:22-alpine\nCOPY . .\nRUN echo slow && sleep 25\nCMD ["node","src/server.mjs"]\n',
  });
  const started = await startBuildServer({ port: 0 });
  const tag = `tc-web-cancel-${process.pid}:1`;
  try {
    const response = await fetch(`${started.url}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: root, noCache: true, overrides: { tag, platform: process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64' } }),
    });
    const { jobId } = await response.json();
    // 等构建真的开始
    for (let i = 0; i < 60; i += 1) {
      const job = await (await fetch(`${started.url}/api/jobs/${jobId}`)).json();
      if (job.lines.some((line) => /docker build/.test(line))) break;
      await sleep(500);
    }
    const cancelled = await fetch(`${started.url}/api/jobs/${jobId}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(cancelled.status, 200);
    const job = await waitJob(started.url, jobId, 60000);
    assert.equal(job.status, 'cancelled');
    // 不能留下冒烟容器
    const slug = tag.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '').slice(0, 24);
    const leftover = await new Promise((resolve) => execFile('docker', ['ps', '-aq', '--filter', `name=tc-smoke-${slug}-`], (error, stdout) => resolve(String(stdout).trim())));
    assert.equal(leftover, '');
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('页面脚本没有语法错误（浏览器会直接加载）', async () => {
  const text = await readFile(path.join(TOOLCHAIN, 'skills', 'docker-build', 'web-build', 'app.js'), 'utf8');
  // 用动态 import 检查语法（模块里有 DOM 引用，报 document 未定义属预期）
  await assert.doesNotReject(async () => {
    try { await import(`data:text/javascript,${encodeURIComponent(text)}`); } catch (error) {
      if (/document is not defined|window is not defined/.test(error.message)) return;
      throw error;
    }
  });
});
