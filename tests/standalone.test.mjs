import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBuildServer } from '../skills/docker-build/src/imagebuild/web.mjs';

const tc = fileURLToPath(new URL('../skills/docker-build/bin/tc', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-standalone-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const project = path.join(root, 'sample code');
  await mkdir(project);
  const sentinel = randomBytes(24).toString('hex');
  await writeFile(path.join(project, '.env'), 'API_KEY=' + sentinel + '\n');
  await writeFile(path.join(project, '.dockerignore'), '.env\n');
  await writeFile(path.join(project, 'requirements.txt'), 'requests==2.20.0\n');
  const run = (...args) => {
    const res = spawnSync(process.execPath, [tc, ...args, '--json'], {
      env: { PATH: root, HOME: root, USERPROFILE: root, SYSTEMROOT: process.env.SYSTEMROOT },
      encoding: 'utf8', timeout: 20000, cwd: project,
    });
    assert.ok(!res.stderr.includes(sentinel) && !res.stdout.includes(sentinel));
    return { code: res.status, report: JSON.parse(res.stdout) };
  };
  return { root, project, sentinel, run };
}

test('installed CLI works without Docker or Trivy, reports findings and enforces thresholds independently', async t => {
  const { root, project, sentinel, run } = await fixture(t);
  const { report } = run('doctor');
  assert.deepEqual(report.available, { privacy: true, vuln: false, scan: false, build: false });
  assert.equal(report.version, run('--version').report.version);
  const result = run('privacy', '.');
  assert.equal(result.code, 0);
  assert.equal(result.report.status, 'completed');
  assert.equal(result.report.summary.total, 2);
  assert.equal(result.report.findings.find(f => f.kind === 'secret').line, 1);
  const output = path.join(root, 'report.json');
  const blocked = run('privacy', '--source', project, '--scan-output', output, '--scan-fail-on=high');
  assert.equal(blocked.code, 3);
  assert.equal(blocked.report.thresholdHit, true);
  const saved = await readFile(output, 'utf8');
  assert.ok(!saved.includes(sentinel));
  assert.deepEqual(JSON.parse(saved).findings, result.report.findings);
  if (process.platform !== 'win32') assert.equal((await stat(output)).mode & 0o777, 0o600);
  const unavailable = run('vuln', '.');
  assert.equal(unavailable.code, 3);
  assert.match(unavailable.report.error, /Trivy/);
  assert.ok(!unavailable.report.findings);
  assert.equal(run('privacy', '.', '--scan-output', '.env').code, 1);
  assert.ok((await readFile(path.join(project, '.env'), 'utf8')).includes(sentinel));
  for (const args of [['privacy', '.', '--yes'], ['vuln', '.', '--scan-sbom', output], ['privacy', '.', '--scan-fail-on=typo'],
    ['vuln', '.', '--path', project], ['privacy', '.', '--scan-scanners', 'vuln']]) assert.equal(run(...args).code, 1);
});

test('strict source scan stops on incomplete coverage and limits console results only', async t => {
  const { root, project, run } = await fixture(t);
  await writeFile(path.join(project, 'oversized'), Buffer.alloc(2 * 1024 * 1024 + 1));
  const partial = run('privacy', '.');
  assert.equal(partial.report.status, 'partial');
  const strict = run('privacy', '.', '--scan-fail-on=critical');
  assert.equal(strict.code, 3);
  assert.equal(strict.report.thresholdHit, false);
  const out = path.join(root, 'all.json');
  await writeFile(path.join(project, 'config'), 'PASSWORD=synthetic-data\n'.repeat(120));
  const many = run('privacy', '.', '--scan-output', out).report;
  assert.equal(many.findings.length, 100);
  assert.equal(many.truncated, true);
  assert.equal(JSON.parse(await readFile(out, 'utf8')).findings.length, 122);
});

test('web gives separate read-only source actions and handles archives with hidden root files', async t => {
  const { project, root, sentinel } = await fixture(t);
  const { url, shutdown } = await startBuildServer({ port: 0 });
  t.after(shutdown);
  const html = await (await fetch(url)).text();
  for (const id of ['check-privacy', 'check-vuln', 'check-result']) assert.ok(html.includes('id="' + id + '"'));
  const post = body => fetch(url + '/api/inspect', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const archive = path.join(root, 'source.tar');
  await mkdir(path.join(project, 'app'));
  await writeFile(path.join(project, 'app', 'index.js'), 'console.log(1)');
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-cf', archive, '.env', 'app'], { cwd: project });
  const response = await post({ mode: 'privacy', path: archive });
  assert.equal(response.status, 200);
  const raw = await response.text();
  assert.ok(!raw.includes(sentinel));
  const result = JSON.parse(raw);
  assert.equal(result.mode, 'privacy');
  assert.ok(result.findings.some(f => f.kind === 'secret' && f.target === '.env'));
  assert.match(result.detail, /隐私/);
  const noDeps = await post({ mode: 'vuln', path: archive });
  assert.equal(noDeps.status, 400);
  assert.match((await noDeps.json()).error, /依赖/);
  for (const body of [{ mode: 'build', path: project }, { mode: 'privacy', path: project, scanOutput: archive }]) {
    assert.equal((await post(body)).status, 400);
  }
});
