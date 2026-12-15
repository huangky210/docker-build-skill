import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishDelivery } from '../skills/docker-build/src/imagebuild/cli.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-delivery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'image.tar'), report: { tag: 'fixture:1', ok: true, steps: [] } };
}

for (const reason of ['save 失败', '没有文件', '空文件']) {
  test('导出异常保留本地镜像和上次交付 — ' + reason, async (t) => {
    const { dir, file, report } = await fixture(t);
    await writeFile(file, 'old');
    const calls = [];
    await finishDelivery(report, { save: file, rm: true }, async (args) => {
      calls.push(args[0]);
      if (reason === '没有文件') return;
      await writeFile(args[2], reason === '空文件' ? '' : 'partial');
      if (reason === 'save 失败') throw new Error('save interrupted');
    });
    assert.deepEqual(calls, ['save']);
    assert.equal(report.ok, false);
    assert.equal(report.failedAt, 'export');
    assert.equal(report.export.ok, false);
    assert.equal(await readFile(file, 'utf8'), 'old');
    assert.deepEqual(await readdir(dir), ['image.tar']);
  });
}

test('先发布新文件，再按要求清理。清理失败须独立报告', async (t) => {
  const { file, report } = await fixture(t);
  const calls = [];
  await finishDelivery(report, { save: file, rm: true }, async (args) => {
    calls.push(args[0]);
    if (args[0] === 'save') return writeFile(args[2], 'new');
    throw new Error('image in use');
  });
  assert.deepEqual(calls, ['save', 'rmi']);
  assert.equal(await readFile(file, 'utf8'), 'new');
  assert.deepEqual(report.export, { ok: true, path: file, sizeBytes: 3, sha256: createHash('sha256').update('new').digest('hex') });
  assert.equal(report.ok, false);
  assert.equal(report.failedAt, 'cleanup');
  assert.equal(report.cleanup.ok, false);
});

test('仅导出时保留本地镜像，前序失败时不导出、不清理', async (t) => {
  const { file, report } = await fixture(t);
  const calls = [];
  const run = async (args) => {
    calls.push(args[0]);
    if (args[0] === 'save') await writeFile(args[2], 'new');
  };
  await finishDelivery(report, { save: file }, run);
  assert.equal(report.ok, true);
  assert.equal(report.export.ok, true);
  await finishDelivery({ ...report, ok: false }, { save: file, rm: true }, run);
  assert.deepEqual(calls, ['save']);
});

test('大项目的 dry-run JSON 经管道完整传输', async (t) => {
  const { dir } = await fixture(t);
  const dependencies = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => ['backend-dependency-' + i, '1']));
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'large-demo', dependencies }));
  const cli = fileURLToPath(new URL('../bin/toolchain.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [cli, 'build', dir, '--dry-run', '--json'], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.items.find((x) => x.key === 'backendPackages').value.length, 3000);
});

test('真实 Docker 验收运行时文件隔离、失败保留镜像和成功导出清理', { timeout: 300000 }, async (t) => {
  const run = (cmd, args, timeout = 30000) => spawnSync(cmd, args, { encoding: 'utf8', timeout });
  const docker = (...args) => run('docker', args);
  if (docker('info').status !== 0) return t.skip('Docker 不可用');
  const { randomUUID } = await import('node:crypto');
  const { mkdir, stat } = await import('node:fs/promises');
  const { dir, file } = await fixture(t);
  const src = path.join(dir, 'app');
  await mkdir(src);
  const tag = 'tc-delivery-' + randomUUID() + ':1';
  t.after(() => { docker('image', 'rm', tag); });
  const env = path.join(src, 'smoke.env');
  await writeFile(env, 'TC_DEMO=synthetic\n');
  await writeFile(path.join(src, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node app.cjs' } }));
  await writeFile(path.join(src, 'app.cjs'), "require('http').createServer((q,s)=>s.end('ok')).listen(8172,'0.0.0.0')");
  const cli = fileURLToPath(new URL('../bin/toolchain.mjs', import.meta.url));
  const build = (output) => run(process.execPath, [cli, 'build', src, '--yes', '--json', '--tag', tag,
    '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64', '--health', '/health', '--port', '8172',
    '--runtime-env-file', env, '--test', 'test "$TC_DEMO" = synthetic && test ! -e /app/smoke.env',
    '--save', output, '--rm'], 140000);
  const failed = build(path.join(dir, 'missing', 'lost.tar'));
  assert.equal(failed.status, 3, failed.stderr);
  const bad = JSON.parse(failed.stdout);
  assert.equal(bad.failedAt, 'export', failed.stderr);
  assert.equal(bad.ok, false);
  assert.equal(bad.test.code, 0);
  assert.equal(docker('image', 'inspect', tag).status, 0);
  const success = build(file);
  assert.equal(success.status, 0, success.stderr);
  const good = JSON.parse(success.stdout);
  assert.equal(good.ok, true);
  assert.equal(good.export.ok, true);
  assert.equal(good.export.sizeBytes, (await stat(file)).size);
  assert.equal(good.cleanup.ok, true);
  assert.match(run('tar', ['-tf', file]).stdout, /(^|\/)manifest\.json$/m);
  assert.notEqual(docker('image', 'inspect', tag).status, 0);
});

for (const changedAt of [1, 2, 3]) {
  test('交付前后标签变更时停止操作，复核序号 ' + changedAt, async (t) => {
    const { dir, file, report } = await fixture(t);
    report.imageId = 'sha256:' + 'a'.repeat(64);
    await writeFile(file, 'previous');
    let checks = 0;
    const actions = [];
    await finishDelivery(report, { save: file, rm: true }, async (args) => {
      actions.push(args[0]);
      if (args[0] === 'image') {
        return { tail: ++checks >= changedAt ? 'sha256:' + 'b'.repeat(64) : report.imageId };
      }
      if (args[0] === 'save') await writeFile(args[2], 'next');
    });
    assert.equal(report.ok, false);
    assert.equal(report.failedAt, changedAt === 3 ? 'cleanup' : 'export');
    assert.equal(actions.includes('rmi'), false);
    assert.equal(actions.includes('save'), changedAt > 1);
    assert.equal(await readFile(file, 'utf8'), changedAt === 3 ? 'next' : 'previous');
    assert.deepEqual(await readdir(dir), ['image.tar']);
  });
}

test('预览提示源码内 tar，禁止覆盖现有代码、运行时凭据或将扫描结果混入源码', async (t) => {
  const { dir, file } = await fixture(t);
  const src = path.join(dir, 'index.html');
  await writeFile(src, 'fixture');
  const cli = fileURLToPath(new URL('../bin/toolchain.mjs', import.meta.url));
  const preview = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'build', dir, '--json', '--dry-run', ...args], { encoding: 'utf8' });
    return JSON.parse(result.stdout);
  };
  assert.ok(preview('--save', file).notes.some((s) => s.includes('tar')));
  assert.match(preview('--save', src).error, /覆盖/);
  assert.match(preview('--scan', '--scan-output', file).error, /源码/);
  assert.match(preview('--scan-fail-on', 'high').error, /--scan/);
  assert.match(preview('--build-timeout', '0').error, /--build-timeout/);
  await writeFile(file, 'API_KEY=fixture');
  assert.match(preview('--runtime-env-file', file, '--save', file).error, /覆盖/);
  assert.equal(await readFile(src, 'utf8'), 'fixture');
});
