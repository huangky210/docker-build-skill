import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectSourceVulnerabilities } from '../skills/docker-build/src/imagebuild/image-scan.mjs';

const marker = 'synthetic-never-log-this-value';
const file = 'app/requirements.txt';
const result = {
  Target: file,
  Packages: [{ Name: 'sample', Version: '1.0' }],
  Vulnerabilities: [{
    Severity: 'HIGH', VulnerabilityID: 'CVE-TEST', PkgName: 'sample', InstalledVersion: '1.0',
    FixedVersion: '1.1, 2.0', Description: marker, References: [marker], Match: marker,
  }],
};
const raw = { SchemaVersion: 2, ArtifactType: 'filesystem', Results: [result] };
const posix = { skip: process.platform === 'win32' && 'POSIX 假扫描器', timeout: 20000 };

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-deps-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  await mkdir(path.join(src, 'app'), { recursive: true });
  await mkdir(bin);
  const put = (name, contents) => writeFile(path.join(src, name), contents, { mode: 0o700 });
  const run = (opts) => inspectSourceVulnerabilities(src, opts);
  return { root, src, bin, put, run };
}

async function fake(t) {
  const f = await fixture(t);
  const { root, src, bin, put } = f;
  await symlink(process.execPath, path.join(bin, 'node'));
  // A project-local binary must not be selected, even if PATH puts it first.
  await put('trivy', '#!/usr/bin/env node\nprocess.exit(99);\n');
  await put(file, 'sample==1.0\n');
  const vars = {
    PATH: [src, '.', bin].join(path.delimiter), HOME: root, TRIVY_CACHE_DIR: path.join(root, 'db'),
    TRIVY_SERVER: marker, TRIVY_CONFIG: marker, API_KEY: marker, DOCKER_HOST: marker,
    DOCKER_CONFIG: marker, TRIVY_IGNORE_FILE: marker, TRIVY_SKIP_DB_UPDATE: 'true',
  };
  for (const [name, value] of Object.entries(vars)) {
    const old = process.env[name];
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
    process.env[name] = value;
  }
  const install = (report, script = 'console.log(JSON.stringify(' + JSON.stringify(report) + '));') => writeFile(path.join(bin, 'trivy'), [
    '#!/usr/bin/env node', 'const fs = require("node:fs"), path = require("node:path");',
    'const args = process.argv.slice(2), input = args.at(-1), cwd = process.cwd();',
    'const files = {}; function visit(name) { for (const entry of fs.readdirSync(path.join(input, name))) {',
    '  const rel = path.join(name,entry), target = path.join(input,rel);',
    '  if (fs.lstatSync(target).isDirectory()) visit(rel); else files[rel] = fs.readFileSync(target,"utf8");',
    '}} visit("");',
    'fs.writeFileSync(path.join(__dirname, "calls"), JSON.stringify({args, files, cwd, env:process.env}));',
    'console.error(' + JSON.stringify(marker) + ');', script,
  ].join('\n'), { mode: 0o755 });
  const calls = async () => JSON.parse(await readFile(path.join(bin, 'calls'), 'utf8'));
  return { ...f, install, calls };
}

test('无锁文件、非法目录和提前中断时不返回安全结论，不带回项目路径', async (t) => {
  const { put, run, root } = await fixture(t);
  await put('package.json', '{"name":"sample"}');
  await assert.rejects(run(), /未找到可扫描/);
  await assert.rejects(inspectSourceVulnerabilities(path.join(root, marker)), (err) =>
    err.message.includes('无法读取') && !err.message.includes(marker));
  await assert.rejects(run({ signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('仅由外部 Trivy 读取临时依赖快照，隔离项目配置、软硬链接、外部引用和凭据', posix, async (t) => {
  const { install, calls, put, root, src, run } = await fake(t);
  await install(raw);
  await put(file, 'sample[extra] == 1.0 # ' + marker + '\nother>=1\n-r ../private.txt\n');
  await put('private.txt', marker);
  for (const name of ['.env', '.trivyignore', 'trivy.yaml', 'Dockerfile', 'app/app.js', '.npmrc']) await put(name, marker);
  await mkdir(path.join(src, 'node_modules'));
  await put('node_modules/go.mod', marker);
  await writeFile(path.join(root, 'outside'), marker);
  await symlink(path.join(root, 'outside'), path.join(src, 'Cargo.lock'));
  await link(path.join(root, 'outside'), path.join(src, 'Gemfile.lock'));
  const report = await run();
  assert.deepEqual(report.findings, [{
    kind: 'vuln', target: file, severity: 'HIGH', rule: 'CVE-TEST', package: 'sample', installed: '1.0', fixed: '1.1, 2.0',
  }]);
  assert.deepEqual(report.coverage, {
    scanner: 'trivy fs', skipped: 2, unpinned: 2, missingLocks: 0, packages: 1, manifests: 1, analyzed: 1, partial: true,
  });
  assert.ok(!JSON.stringify(report).includes(marker));
  const { args, files, cwd, env } = await calls();
  assert.equal(args[0], 'fs');
  assert.equal(args[args.indexOf('--scanners') + 1], 'vuln');
  assert.equal(args[args.indexOf('--pkg-types') + 1], 'library');
  for (const opt of ['--disable-telemetry', '--offline-scan', '--list-all-pkgs=true', '--include-dev-deps']) assert.ok(args.includes(opt));
  assert.ok(!args.includes('docker'));
  assert.deepEqual(files, { [file]: 'sample==1.0\n' });
  assert.equal(env.HOME, env.DOCKER_CONFIG);
  assert.equal(env.HOME, cwd);
  assert.ok(!JSON.stringify(env).includes(marker));
  assert.equal(env.TRIVY_SKIP_DB_UPDATE, undefined);
  assert.equal(env.TRIVY_CACHE_DIR, path.join(root, 'db'));
  assert.ok(!existsSync(cwd));
});

test('无已知漏洞时必须有依赖版本清单，未分析的锁文件单独标记', posix, async (t) => {
  const { install, run, put } = await fake(t);
  await install({ ...raw, Results: [{ ...result, Vulnerabilities: undefined }] });
  const clean = await run();
  assert.deepEqual(clean.findings, []);
  assert.equal(clean.coverage.partial, false);
  assert.equal(clean.coverage.packages, 1);
  await put('go.mod', 'module demo\n');
  await put('package.json', '{"name":"sample"}');
  const partial = await run();
  assert.equal(partial.coverage.partial, true);
  assert.equal(partial.coverage.missingLocks, 1);
  assert.equal(partial.coverage.analyzed, 1);
  assert.equal(partial.coverage.manifests, 2);
});

test('缺工具、扫描器异常、无版本、空结果、错误目标及未知严重度都拒绝通过', posix, async (t) => {
  const { install, run, calls } = await fake(t);
  await assert.rejects(run(), /未找到 Trivy/);
  for (const report of [
    {}, { ...raw, Results: [] }, { ...raw, Results: [{ Target: file, Packages: [{ Name: 'demo' }] }] },
    { ...raw, Results: [{ Target: file, Packages: [{ Name: 'demo', Version: '1', Relationship: 'root' }] }] },
    { ...raw, Results: [{ ...result, Target: '../' + marker }] },
    { ...raw, Results: [{ ...result, Vulnerabilities: [{ ...result.Vulnerabilities[0], Severity: 'bad' }] }] },
  ]) {
    await install(report);
    await assert.rejects(run(), (err) => err.message.includes('Trivy') && !err.message.includes(marker));
  }
  await install({}, 'process.exit(42)');
  await assert.rejects(run(), (err) =>
    err.message.includes('Trivy 依赖扫描失败') && !err.message.includes('Docker') && !err.message.includes(marker));
  assert.ok(!existsSync((await calls()).cwd));
});

test('报告的相对路径、包名和版本字段不回显疑似密钥', posix, async (t) => {
  const { src, put, install, run } = await fake(t);
  const token = 'ghp_' + 'Z'.repeat(35);
  const target = token + '/requirements.txt';
  await mkdir(path.join(src, token));
  await put(target, 'sample==1.0\\n');
  await install({ ...raw, Results: [{ ...result, Target: target, Vulnerabilities: [{
    ...result.Vulnerabilities[0], PkgName: '@example/' + token, InstalledVersion: token, FixedVersion: token,
  }] }] });
  const report = await run();
  assert.equal(report.findings.length, 1);
  assert.ok(!JSON.stringify(report).includes(token));
  assert.equal(report.findings[0].target, '[REDACTED]/requirements.txt');
  assert.equal(report.findings[0].package, '@example/[REDACTED]');
  assert.equal(report.findings[0].installed, '[REDACTED]');
  assert.equal(report.findings[0].fixed, '[REDACTED]');
});
