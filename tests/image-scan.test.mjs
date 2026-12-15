import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { scanImage, summarizeScan, validateScanOptions } from '../skills/docker-build/src/imagebuild/image-scan.mjs';

const id = 'sha256:' + 'a'.repeat(64);
const privateText = 'synthetic-never-show-this-marker';
const secret = { RuleID: 'mock-rule', StartLine: 7, Severity: 'HIGH', Match: privateText, Code: { Lines: [privateText] }, Title: privateText };
const vuln = { VulnerabilityID: 'CVE-TEST', PkgName: 'demo', InstalledVersion: '1', FixedVersion: '2', Severity: 'LOW', Description: privateText };
const raw = {
  SchemaVersion: 2, Metadata: { ImageID: id, ImageConfig: { Env: [privateText] } },
  Results: [{ Target: 'os', Vulnerabilities: [vuln] }, { Target: 'app/config.js', Secrets: [secret] }],
};
const posix = { skip: process.platform === 'win32' && '需要 POSIX 脚本与信号', timeout: 20_000 };

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-scan-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return (name) => path.join(root, name);
}

test('按严重度汇总漏洞和密钥，只保留定位字段，默认报告不阻断', async () => {
  const defaults = await validateScanOptions();
  const report = summarizeScan(raw, id, defaults);
  assert.equal(report.status, 'passed');
  assert.equal(report.ok, true);
  assert.deepEqual(report.summary, {
    vulnerabilities: 1, secrets: 1, bySeverity: { UNKNOWN: 0, LOW: 1, MEDIUM: 0, HIGH: 1, CRITICAL: 0 },
  });
  assert.deepEqual(report.findings, [
    { kind: 'secret', severity: 'HIGH', rule: 'mock-rule', target: 'app/config.js', line: 7 },
    { kind: 'vuln', severity: 'LOW', rule: 'CVE-TEST', target: 'os', package: 'demo', installed: '1', fixed: '2' },
  ]);
  assert.ok(!JSON.stringify(report).includes(privateText));
  for (const [scanFailOn, status] of [['medium', 'blocked'], ['HIGH', 'blocked'], ['critical', 'passed']]) {
    const settings = await validateScanOptions({ scanFailOn });
    assert.equal(summarizeScan(raw, id, settings).status, status);
  }
  const empty = { SchemaVersion: 2, Metadata: raw.Metadata }; // Trivy omits empty Results.
  assert.equal(summarizeScan(empty, id, defaults).findings.length, 0);
  assert.throws(() => summarizeScan({}, id, defaults), /ID/);
  assert.throws(() => summarizeScan(raw, id.replaceAll('a', 'b'), defaults), /ID/);
  for (const Results of [null, [{}], [{ Target: 'os', Vulnerabilities: {} }], [{ Target: 'file', Secrets: [{ ...secret, Severity: 'typo' }] }]]) {
    assert.throws(() => summarizeScan({ ...raw, Results }, id, defaults), /结构/);
  }
});

test('扫描仅接受完整镜像 ID 和显式允许的参数，拒绝输出覆盖源码、链接、凭据、未来 tar', async (t) => {
  const file = await workspace(t);
  const sourceDir = file('src');
  await mkdir(sourceDir);
  await writeFile(file('config'), 'keep');
  await link(file('config'), file('link'));
  for (const value of ['untagged', '--help', 'sha256:deadbeef', id + ':tag']) {
    assert.match((await scanImage(value)).error, /本地镜像/);
  }
  for (const options of [
    { scanScanners: 'vuln,config' }, { scanScanners: 'secret,secret' }, { scanScanners: '' }, { scanFailOn: 'typo' },
    { scanOutput: '' }, { scanOutput: file('missing/out') }, { scanOutput: sourceDir }, { scanSbom: file('src/report') },
    { scanOutput: file('same'), scanSbom: file('same') }, { scanOutput: file('link') },
    { scanOutput: file('future.tar'), protectedFiles: [file('future.tar')] },
    { scanSbom: file('config'), protectedFiles: [file('config')] },
  ]) {
    await assert.rejects(validateScanOptions({ sourceDir, ...options }), /扫描|--scan/);
  }
  await symlink(sourceDir, file('alias'), 'junction');
  await assert.rejects(validateScanOptions({ sourceDir, scanOutput: file('alias/out') }), /源码/);
  assert.equal(await readFile(file('config'), 'utf8'), 'keep');
  assert.deepEqual(await readdir(sourceDir), []);
});

// Run the actual adapter with a throwaway executable, without Docker or Trivy.
async function fakeTrivy(t) {
  const file = await workspace(t);
  const bin = file('bin');
  await mkdir(bin);
  await symlink(process.execPath, file('bin/node'));
  for (const [key, value] of Object.entries({ PATH: bin, HOME: file('.'), TRIVY_SERVER: privateText, API_KEY: privateText })) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const install = (program) => writeFile(file('bin/trivy'), [
    '#!/usr/bin/env node',
    'const fs = require("node:fs"), path = require("node:path");',
    'const args = process.argv.slice(2), marker = path.join(process.env.HOME, "calls");',
    'fs.appendFileSync(marker, JSON.stringify({args, cwd:process.cwd(), pid:process.pid, server:process.env.TRIVY_SERVER, key:process.env.API_KEY}) + "\\n");',
    'console.error(' + JSON.stringify(privateText) + ');',
    program,
  ].join('\n'), { mode: 0o755 });
  const calls = async () => (await readFile(file('calls'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  return { install, file, calls };
}

test('本地扫描与独立 SBOM 只使用不可变 ID，主报告截断，完整投影和 SBOM 原子写为 0600', posix, async (t) => {
  const { file, install, calls } = await fakeTrivy(t);
  const many = { ...raw, Results: [{ Target: privateText, Secrets: Array(110).fill(secret) }] };
  const bom = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [] };
  await install('console.log(JSON.stringify(args.includes("cyclonedx") ? ' + JSON.stringify(bom) + ' : ' + JSON.stringify(many) + '));');
  const scanOutput = file('report.json'), scanSbom = file('sbom.json');
  await writeFile(scanOutput, 'previous report', { mode: 0o644 });
  const report = await scanImage(id, { scanScanners: 'secret', scanFailOn: 'high', scanOutput, scanSbom });
  assert.equal(report.status, 'blocked', report.error);
  assert.equal(report.ok, false);
  assert.equal(report.summary.secrets, 110);
  assert.equal(report.findings.length, 100);
  assert.equal(report.truncated, true);
  const full = await readFile(scanOutput, 'utf8');
  assert.ok(!(JSON.stringify(report) + full).includes(privateText));
  assert.equal(JSON.parse(full).findings.length, 110);
  assert.deepEqual(JSON.parse(await readFile(scanSbom, 'utf8')), bom);
  for (const target of [scanOutput, scanSbom]) assert.equal((await stat(target)).mode & 0o777, 0o600);
  const records = await calls();
  assert.equal(records.length, 2);
  assert.equal(records[0].args[records[0].args.indexOf('--scanners') + 1], 'secret');
  assert.ok(records[1].args.includes('cyclonedx') && !records[1].args.includes('--scanners'));
  for (const { args, cwd, key, server } of records) {
    assert.equal(args[0], 'image');
    assert.equal(args.at(-1), id);
    assert.equal(args[args.indexOf('--image-src') + 1], 'docker');
    assert.equal(args[args.indexOf('--cache-backend') + 1], 'memory');
    assert.ok(args.includes('--disable-telemetry') && args.includes('--offline-scan'));
    assert.equal(key, undefined);
    assert.equal(server, undefined);
    assert.ok(!existsSync(cwd));
  }
});

test('缺少工具、扫描器失败、解析失败或 SBOM 无效时保留旧文件，错误不回显原文', posix, async (t) => {
  const { file, install } = await fakeTrivy(t);
  const scanOutput = file('report.json'), scanSbom = file('bom.json');
  for (const dest of [scanOutput, scanSbom]) await writeFile(dest, 'keep');
  assert.match((await scanImage(id)).error, /未找到 Trivy/);
  for (const script of [
    'process.exit(2);', 'console.log("' + privateText + '")', 'console.log("{}")',
    'console.log(JSON.stringify(' + JSON.stringify(raw) + '))', // valid report, invalid CycloneDX
  ]) {
    await install(script);
    const report = await scanImage(id, { scanOutput, scanSbom });
    assert.equal(report.ok, false);
    assert.equal(report.status, 'error');
    assert.ok(!JSON.stringify(report).includes(privateText));
    for (const dest of [scanOutput, scanSbom]) assert.equal(await readFile(dest, 'utf8'), 'keep');
  }
});

test('中断正在执行的扫描会终止子进程并清理临时目录', posix, async (t) => {
  const { file, install, calls } = await fakeTrivy(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  await install('setTimeout(() => process.exit(2), 12000);');
  const pending = scanImage(id, { signal: controller.signal, scanOutput: file('report.json') });
  const deadline = Date.now() + 8000;
  while ((!existsSync(file('calls')) || !(await stat(file('calls'))).size) && Date.now() < deadline) await sleep(10);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const [{ cwd, pid }] = await calls();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.ok(!existsSync(cwd));
  assert.ok(!existsSync(file('report.json')));
});
