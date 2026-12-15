// 覆盖真实 HTTP、上传解压与扫描。仅将构建器替换为可控制的函数，避免调用 Docker。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createBuildServer, startBuildServer } from '../skills/docker-build/src/imagebuild/web.mjs';

function requests(url) {
  async function api(route, body, status = 200, method = body ? 'POST' : 'GET') {
    const form = body instanceof FormData;
    const res = await fetch(url + '/api/' + route, {
      method, headers: form ? {} : { 'content-type': 'application/json' },
      body: form ? body : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, route + ': ' + JSON.stringify(data.error));
    return data;
  }
  async function upload(dir) {
    const form = new FormData();
    form.append('file', new Blob([execFileSync('tar', ['-czf', '-', '-C', dir, '.'])]), 'demo.tgz');
    return (await api('upload', form)).path;
  }
  async function wait(id, status) {
    for (let i = 0; i < 200; i++) {
      const job = await api('jobs/' + id);
      if (job.status === 'running') { await sleep(20); continue; }
      assert.equal(job.status, status, JSON.stringify(job.report));
      return job;
    }
    assert.fail('等待任务超时 ' + id);
  }
  return { api, upload, wait };
}

async function fixture(t, build, abort = async () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'tc-web-test-'));
  const server = createBuildServer({ build, abort });
  t.after(async () => {
    await server.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = join(root, 'api');
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node main.js' } }));
  await writeFile(join(dir, 'main.js'), "require('http').createServer((q,s)=>s.end('ok')).listen(8200)");
  const url = 'http://127.0.0.1:' + server.address().port;
  return { root, dir, server, url, ...requests(url) };
}

const pass = { ok: true, steps: [] };
const fail = { ok: false, failedAt: 'build', steps: [] };

test('Web 补充必填项后可构建，源码变更必须重新扫描', async (t) => {
  let runs = 0;
  const { dir, api, wait } = await fixture(t, async () => { runs++; return pass; });
  await writeFile(join(dir, 'package.json'), '{"name":"demo"}');
  await rm(join(dir, 'main.js'));
  const first = await api('plan', { path: dir });
  assert.ok(first.plan.missing.includes('startCommand'));
  assert.ok(first.blockers.length > 0);
  const options = { path: dir, overrides: { startCommand: 'node app.mjs', port: '8001' } };
  assert.deepEqual((await api('plan', options)).blockers, []);
  const error = await api('build', { path: dir, overrides: { source: dir + '/other' } }, 400);
  assert.match(error.error, /重新扫描/);
  await api('build', { ...options, envFile: join(dir, 'absent.env') }, 400);
  const job = await api('build', options, 202);
  await wait(job.jobId, 'done');
  assert.equal(runs, 1);
});

test('Web 多服务选择、原参数和无缓存重试、指定 env 与 TCP 后清理上传包', async (t) => {
  const calls = [];
  const { root, api, upload, wait } = await fixture(t, async ({ plan, envFile, noCache, skipSmoke }) => {
    calls.push([plan.service, plan.value('healthPath'), plan.pythonEdited, noCache, envFile, skipSmoke]);
    return calls.length === 5 ? pass : fail;
  });
  await mkdir(join(root, 'ui'));
  await writeFile(join(root, 'ui', 'index.html'), '<h1>UI</h1>');
  const path = await upload(root);
  const envFile = join(root, 'runtime.env');
  await writeFile(envFile, 'TEST=fixture');
  const { plan } = await api('plan', { path });
  assert.equal(plan.needsService, true);
  assert.deepEqual(plan.services.sort(), ['api', 'ui']);
  const blocked = await api('build', { path }, 202);
  await wait(blocked.jobId, 'need-input');
  assert.equal(calls.length, 0);
  await api('plan', { path, service: '../' }, 400);
  const opts = { path, service: 'api', overrides: { healthPath: '/ready' } };
  const selected = await api('plan', opts);
  assert.equal(selected.plan.stackRoot, 'api');
  assert.equal(selected.plan.items.find((i) => i.key === 'envNames').effect, 'record');
  const { jobId } = await api('build', opts, 202);
  let id = jobId;
  for (const choice of [{ action: 'retry' }, { action: 'retry-no-cache' },
    { action: 'retry-env', envFile }, { action: 'retry-health', healthPath: '' }]) {
    await wait(id, 'failed');
    assert.ok(existsSync(path));
    const route = 'jobs/' + id + '/decide';
    const next = await api(route, choice, 202);
    await api(route, { action: 'abort' }, 409);
    id = next.jobId;
  }
  await wait(id, 'done');
  assert.deepEqual(calls, [
    ['api', '/ready', false, false, null, false],
    ['api', '/ready', false, false, null, false],
    ['api', '/ready', false, true, null, false],
    ['api', '/ready', false, true, envFile, false],
    ['api', null, false, true, envFile, false],
  ]);
  assert.equal(existsSync(path), false);
  assert.ok(existsSync(envFile));
});

test('Web 结束和替换只清理登记的上传文件，重复决策被拒绝', async (t) => {
  const { api, dir, upload, wait } = await fixture(t, async () => fail);
  const path = await upload(dir);
  const { jobId } = await api('build', { path }, 202);
  await wait(jobId, 'failed');
  const route = 'jobs/' + jobId + '/decide';
  await api(route, { action: 'unknown' }, 400);
  await api(route, { action: 'retry-env', envFile: ' ' }, 400);
  await api(route, { action: 'abort' });
  assert.equal(existsSync(path), false);
  await api(route, { action: 'retry' }, 409);
  const replacement = await upload(dir);
  await api('upload', { path: replacement }, 200, 'DELETE');
  await api('upload', { path: dir }, 200, 'DELETE');
  assert.equal(existsSync(replacement), false);
  assert.ok(existsSync(dir));
});

test('Web 并发、旧任务取消和取消期间重试均返回 409，清理完成才释放', async (t) => {
  let runs = 0, aborts = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { api, dir, upload, wait } = await fixture(t, async ({ signal }) => {
    if (++runs !== 2) return fail;
    await once(signal, 'abort');
    return fail;
  }, async () => { aborts++; await gate; });
  const previous = await api('build', { path: dir }, 202);
  await wait(previous.jobId, 'failed');
  const path = await upload(dir);
  const current = await api('build', { path }, 202);
  for (let i = 0; i < 200 && runs < 2; i++) await sleep(10);
  assert.equal(runs, 2);
  await api('jobs/' + previous.jobId + '/cancel', {}, 409);
  await api('build', { path: dir }, 409);
  await api('upload', { path }, 409, 'DELETE');
  assert.equal(aborts, 0);
  const cancelled = api('jobs/' + current.jobId + '/cancel', {});
  try {
    for (let i = 0; i < 200 && !aborts; i++) await sleep(10);
    assert.equal(aborts, 1);
    await api('jobs/' + previous.jobId + '/decide', { action: 'retry' }, 409);
    assert.ok(existsSync(path));
  } finally { release(); }
  assert.equal((await cancelled).status, 'cancelled');
  assert.equal(existsSync(path), false);
  await wait(current.jobId, 'cancelled');
  const next = await api('jobs/' + previous.jobId + '/decide', { action: 'retry' }, 202);
  await wait(next.jobId, 'failed');
});

test('Web shutdown 中止构建中的任务，SSE 返回终态并断开', async (t) => {
  let aborted = 0;
  const { url, api, server, dir, upload } = await fixture(t, async ({ signal, onLog }) => {
    onLog('正在构建');
    await once(signal, 'abort');
    return fail;
  }, async () => { aborted++; });
  const path = await upload(dir);
  const { jobId } = await api('build', { path }, 202);
  const stream = await fetch(url + '/api/jobs/' + jobId + '/events', { signal: AbortSignal.timeout(5000) });
  assert.equal(stream.status, 200);
  const [events] = await Promise.all([stream.text(), server.shutdown()]);
  assert.match(events, /正在构建/);
  assert.match(events, /"done":true,"status":"cancelled"/);
  assert.equal(aborted, 1);
  assert.equal(existsSync(path), false);
});

test('Web shutdown 可重复执行，并清理未构建的上传文件', async (t) => {
  const { url, shutdown } = await startBuildServer({ port: 0 });
  t.after(shutdown);
  const dir = await mkdtemp(join(tmpdir(), 'tc-web-idle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await requests(url).upload(dir);
  await Promise.all([shutdown(), shutdown()]);
  assert.equal(existsSync(path), false);
});

test('Web 模块选择和网络、构建配置在重试时保留，凭据不进入页面报告', async (t) => {
  const calls = [];
  const { root, dir, api, wait } = await fixture(t, async ({ plan, network, secrets }) => {
    calls.push([plan.module, network, secrets.map((s) => s.id)]);
    return calls.length === 1 ? fail : pass;
  });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, workspaces: ['apps/*'] }));
  for (const name of ['one', 'two']) {
    const folder = join(dir, 'apps', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name, scripts: { start: 'node index.js' } }));
  }
  const key = join(root, 'private-npm-config');
  await writeFile(key, 'FAKE_CONFIGURATION');
  const pending = await api('plan', { path: dir });
  assert.deepEqual(pending.plan.modules, ['apps/one', 'apps/two']);
  const body = { path: dir, module: 'apps/two', network: 'data-net', buildSecrets: ['npmrc=' + key] };
  assert.equal((await api('plan', body)).plan.module, 'apps/two');
  await api('build', { ...body, network: 'host' }, 400);
  const { jobId } = await api('build', body, 202);
  const first = await wait(jobId, 'failed');
  assert.doesNotMatch(JSON.stringify(first), /private-npm-config|FAKE_CONFIGURATION/);
  const retry = await api('jobs/' + jobId + '/decide', { action: 'retry' }, 202);
  await wait(retry.jobId, 'done');
  assert.deepEqual(calls, Array(2).fill(['apps/two', 'data-net', ['npmrc']]));
});

test('Web 严格预检、SSE、最终日志和重试全程保留扫描策略并遮盖凭据', async (t) => {
  const runs = [];
  const marker = 'fixture-for-web-mask';
  const imageId = 'sha256:' + '1'.repeat(64);
  const { root, api, url, dir, wait } = await fixture(t, async ({ plan, onLog, scanOptions }) => {
    runs.push([plan.value('healthPath'), scanOptions.scanFailOn]);
    onLog('Authorization: Bearer ' + marker);
    onLog('database ' + marker);
    return { ...fail, imageId, failedAt: 'scan', scan: { status: 'blocked' },
      nextSteps: ['?token=' + marker], test: { tail: marker } };
  });
  const envFile = join(root, 'outside.env');
  await writeFile(envFile, 'API_KEY=' + marker + '\nAUTH_ENABLED=1\n');
  await writeFile(join(dir, 'demo.key'), marker);
  const opts = { path: dir, envFile, scan: true, scanFailOn: 'high', overrides: { healthPath: '/v1/ready' } };
  const checked = await api('plan', { ...opts, privacyStrict: true });
  assert.ok(checked.blockers.some((s) => s.includes('--privacy-strict')));
  assert.equal(checked.plan.sensitiveFiles[0].path, 'demo.key');
  const blocked = await api('build', { ...opts, privacyStrict: true }, 202);
  await wait(blocked.jobId, 'need-input');
  assert.equal(runs.length, 0);
  await api('build', { ...opts, scanFailOn: 'invalid' }, 400);
  const { jobId } = await api('build', opts, 202);
  const job = await wait(jobId, 'failed');
  const stream = await fetch(url + '/api/jobs/' + jobId + '/events', { signal: AbortSignal.timeout(5000) });
  const body = await stream.text();
  assert.ok(!JSON.stringify(job).includes(marker) && !body.includes(marker));
  assert.match(body, /REDACTED/);
  assert.equal(job.report.imageId, imageId);
  assert.equal(job.report.scan.status, 'blocked');
  const next = await api('jobs/' + jobId + '/decide', { action: 'retry' }, 202);
  await wait(next.jobId, 'failed');
  assert.deepEqual(runs, [['/v1/ready', 'high'], ['/v1/ready', 'high']]);
});
