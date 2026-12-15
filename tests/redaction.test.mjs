import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collectLines, redactSecrets, redactPayload } from '../skills/docker-build/src/redaction.mjs';
import { runCommand } from '../skills/docker-build/src/runtime.mjs';
import { runtimeRedactor } from '../skills/docker-build/src/imagebuild/inputs.mjs';
import { buildTimeout, shouldRetryBuild } from '../skills/docker-build/src/imagebuild/build.mjs';

test('URL、授权头和查询参数只保留诊断信息，普通错误正常显示', () => {
  const input = 'error https://dev:fixtureA@registry.invalid/path?key=fixtureB&n=10&access_token=fixtureC\n' +
    'Authorization: Bearer fixtureD\nproxy-authorization: Basic fixtureE\n' +
    'postgresql://user:fixtureF@db:5432/main?password=fixtureG;secret=fixtureH';
  assert.doesNotMatch(redactSecrets('{"password":"fixtureP"} X-Auth-Token: fixtureQ'), /fixture/);
  assert.doesNotMatch(redactSecrets(JSON.stringify(['sh', '-c', 'TOKEN="fixtureA" node server.js'])), /fixture/);
  const result = redactPayload({ steps: [input], code: 0, ack: false });
  assert.doesNotMatch(result.steps[0], /fixture/);
  assert.match(result.steps[0], /registry\.invalid\/path/);
  assert.equal(result.ack, false);
  assert.equal(result.code, 0);
  assert.equal(redactSecrets('npm error code ERESOLVE\nPort 8080'), 'npm error code ERESOLVE\nPort 8080');
});

test('按字节分段及多行私钥在进入尾部窗口之前移除', () => {
  let out = '';
  const collect = collectLines((line) => { out += line; });
  const input = 'Authorization: Bearer fixtureA\n-----BEGIN RSA PRIVATE KEY-----\n' +
    'fixtureB\n'.repeat(120) + '-----END RSA PRIVATE KEY-----\nnext\n?token=fixtureC';
  for (const ch of input) collect(ch);
  collect('', true);
  assert.doesNotMatch(out, /fixture|PRIVATE KEY/);
  assert.match(out, /next/);
  assert.match(out, /\[REDACTED\]/);
});

test('构建与测试子进程的尾部和文件均遮盖运行时口令、URL 编码及敏感块', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-mask-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'runtime.env');
  const logFile = path.join(root, 'test.log');
  await writeFile(file, 'API_TOKEN=fixtureA@dev\nDATABASE_URL=postgres://app:fixtureB%40db@service/data\n');
  const redact = await runtimeRedactor(file);
  const data = '-----BEGIN PRIVATE KEY-----\n' + 'fixtureC\n'.repeat(300) +
    '-----END PRIVATE KEY-----\nfixtureA@dev fixtureA%40dev fixtureB@db fixtureB%40db\nHTTP 403';
  const result = await runCommand({ command: process.execPath, args: ['-e', 'process.stderr.write(' + JSON.stringify(data) + ')'],
    logFile, tailLines: 4, redact });
  assert.equal(result.code, 0);
  for (const output of [result.tail, await readFile(logFile, 'utf8')]) {
    assert.doesNotMatch(output, /fixture/);
    assert.match(output, /HTTP 403/);
  }
});

test('有确定性依赖错误时停止重试，构建时限必须是有效秒数', () => {
  assert.equal(shouldRetryBuild('connection reset by peer\nNo matching distribution found for pkg'), false);
  assert.equal(shouldRetryBuild('unexpected EOF\nnpm error code ERESOLVE'), false);
  assert.equal(shouldRetryBuild('TLS handshake timeout'), true);
  assert.equal(buildTimeout(), 3600);
  assert.equal(buildTimeout('7200'), 7200);
  for (const invalid of [0, 86401, '1e3', -1, 0.5]) assert.throws(() => buildTimeout(invalid));
});

test('短运行时敏感值不会损坏结构化镜像 ID 和回载校验值', () => {
  const id = 'sha256:' + '1'.repeat(64);
  const payload = { imageId: id, export: { sha256: id.slice(7) }, smoke: { target: '/v1/ready' }, test: { tail: '1' } };
  const masked = redactPayload(payload, (value) => value.replaceAll('1', '[REDACTED]'));
  assert.equal(masked.imageId, id);
  assert.equal(masked.export.sha256, id.slice(7));
  assert.equal(masked.smoke.target, '/v1/ready');
  assert.equal(masked.test.tail, '[REDACTED]');
});
