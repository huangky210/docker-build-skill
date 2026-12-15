#!/usr/bin/env node
// Explicit opt-in Docker acceptance suite. No shared tags, no registry push, no global prune.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { integrations, integrationProof } from './integrations.mjs';
import { privacy } from './privacy.mjs';
import { core, variants } from './fixtures.mjs';
import { extended } from './extended.mjs';
import { frameworks, frameworkProof } from './frameworks.mjs';

const cli = fileURLToPath(new URL('../../bin/toolchain.mjs', import.meta.url));
const invoke = promisify(execFile);
async function exec(command, args, timeout = 180000) {
  return (await invoke(command, args, { timeout, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
}
const docker = (...args) => exec('docker', args);
const startedAt = new Date().toISOString();
const platform = process.env.TC_TEST_PLATFORM || await docker('version','--format','{{.Server.Os}}/{{.Server.Arch}}');
const all = { ...core, ...extended, ...variants, ...frameworks, ...integrations, ...privacy };
const requested = process.argv.slice(2);
const groups = {
  '--all': Object.keys(all),
  '--integrations': Object.keys(integrations),
  '--privacy': Object.keys(privacy),
  '--extended': Object.keys(extended),
  '--variants': Object.keys(variants),
  '--frameworks': Object.keys(frameworks),
};
const names = requested.length
  ? requested.flatMap((name) => Object.hasOwn(groups, name) ? groups[name] : [name])
  : Object.keys(core);
for (const name of names) if (!Object.hasOwn(all,name)) throw new Error('Unknown acceptance case: ' + name);
const engine = await docker('version','--format','{{.Server.Version}}');
const trace = [];
async function runCli(args, code = 0, fixture) {
  try {
    const { stdout, stderr } = await invoke(process.execPath, [cli, ...args], { maxBuffer: 8 * 1024 * 1024, timeout: 900000, env: fixture?.env });
    fixture?.checkOutput?.(stdout + stderr);
    assert.equal(code, 0, 'expected failure');
    return JSON.parse(stdout);
  } catch (error) {
    fixture?.checkOutput?.(String(error.stdout) + error.stderr);
    if (code && error.code === code) return JSON.parse(error.stdout);
    // The command can include local paths. Keep fixture credentials out of failures.
    if (fixture?.checkOutput || args.includes('--build-secret') || args.includes('--runtime-env-file')) {
      let phase;
      try { phase = JSON.parse(error.stdout).failedAt; } catch {}
      throw new Error('Integration CLI exited ' + error.code + ' during ' + (phase || 'input validation'));
    }
    throw new Error((error.stderr || error.message).slice(-2200));
  }
}

async function verify(name, data) {
  const { files, answer, port, health, negative, args = [] } = data;
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-accept-'));
  const id = 'tc-verify-' + name + '-' + randomUUID();
  const tag = id + ':1';
  const src = path.join(dir,'src');
  const archive = path.join(dir,'image.tar');
  const start = Date.now();
  let launched = false, external;
  try {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(src, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, typeof content === 'string' ? content : JSON.stringify(content));
    }
    let source = src;
    if (data.archive) {
      source = path.join(dir,'sources.tar.gz');
      await exec('tar',['-czf',source,'-C',dir,'src']);
      const pending = await runCli(['build',source,'--dry-run','--json']);
      assert.deepEqual(pending.services,['api','web']);
      assert.equal(pending.needsService,true);
    }
    const common = ['build',source,'--json','--tag',tag,'--platform',platform,...args];
    external = await data.setup?.({ dir, id, src, docker, platform, exec, runCli, common });
    common.push(...(external?.args || []));
    const plan = await runCli([...common,'--dry-run'], 0, external);
    if (args.includes('--module')) {
      assert.equal(plan.module, args[args.indexOf('--module') + 1]);
      assert.ok(plan.modules.length > 1 && plan.modules.includes(plan.module));
      assert.equal(plan.service, '.');
    }
    assert.equal(plan.needsService,false);
    assert.equal(plan.executable,true,JSON.stringify(plan.blockers));
    if (data.autoStack) {
      assert.equal(plan.stack, data.autoStack);
      assert.equal(plan.hasDockerfile, false);
      assert.deepEqual(plan.edited.filter((key) => !['port','tag','platform','testCommand'].includes(key)), []);
      assert.ok(args.length % 2 === 0 && args.every((arg, i) => i % 2 === 1 || ['--port','--test','--module'].includes(arg)),
        'unexpected fixture overrides');
      assert.ok(!Object.keys(files).some((file) => /(^|\/)Dockerfile$/i.test(file)));
      for (const key of ['baseImage', 'startCommand', 'testCommand']) {
        assert.ok(plan.items.find((i) => i.key === key).value, name + ': ' + key);
      }
    }
    if (data.language) assert.ok(plan.languages.includes(data.language), JSON.stringify(plan.languages));
    if (data.archive) assert.equal(plan.service, 'api');
    assert.equal(plan.hasDockerfile,Boolean(files[(data.archive ? 'api/' : '')+'Dockerfile']));
    assert.equal(plan.items.find((i) => i.key === 'port').value,port);
    assert.equal(plan.items.find((i) => i.key === 'healthPath').value,health);
    const result = await runCli([...common,'--yes','--save',archive,'--rm'], negative || data.blockScan ? 3 : 0, external);
    if (Object.hasOwn(privacy, name)) await external.verify({ result, plan, archive });
    const stage = !plan.hasDockerfile && ['go','java','dotnet','rust'].includes(plan.stack) ? 'build' : 'runtime';
    assert.equal(plan.testStage, stage);
    if (!plan.hasDockerfile) assert.match(result.dockerfile, /^FROM /m);
    const dockerfileSha256 = result.dockerfile && createHash('sha256').update(result.dockerfile).digest('hex');
    const startCommand = plan.items.find((item) => item.key === 'startCommand').value;
    const record = { name, platform, baseImage: plan.items.find((item) => item.key === 'baseImage').value,
      stack: plan.stack, generated: Boolean(result.dockerfile), dockerfileSha256, languages: plan.languages, dockerfile: plan.hasDockerfile, service: plan.service,
      imageId: result.imageId, sizeBytes: result.sizeBytes, port, health };
    if (Object.hasOwn(privacy, name)) record.proof = data.proof;
    if (data.blockScan) {
      assert.ok(!result.smoke && !result.test && !result.export && !result.cleanup);
      Object.assign(record, { smoke: 'skipped', testStage: 'skipped', testExit: null });
    } else {
      assert.equal(result.smoke?.ok,true);
      assert.equal(result.smoke.target,health);
      assert.match(result.smoke.detail,/HTTP 200/);
      assert.equal(result.test?.stage, stage);
      const proof = frameworkProof(name, startCommand, result.test.command, result.test.tail);
      Object.assign(record, { smoke: result.smoke.detail, testStage: result.test.stage, testExit: result.test.code });
      if (proof) Object.assign(record, { startCommand, proof });
      if (!Object.hasOwn(privacy, name)) record.command = result.test.command;
      if (!process.env.GITHUB_ACTIONS && !Object.hasOwn(privacy, name)) record.testOutput = result.test.tail.trim().slice(-400);
    }
    if (negative || data.blockScan) {
      assert.equal(result.failedAt, data.blockScan ? 'scan' : 'test');
      assert.equal(result.ok,false);
      if (negative) assert.ok(result.test.code > 0 && result.test.tail.includes(negative));
      await assert.rejects(stat(archive), { code: 'ENOENT' });
      assert.equal(await docker('image','inspect','--format','{{.Id}}',tag), result.imageId);
      return { ...record, expectedFailure: result.failedAt, exported: false, preservedTag: true, elapsedMs: Date.now() - start };
    }
    assert.equal(result.test.code,0);
    assert.ok(result.ok && result.export.ok && result.cleanup.ok);
    assert.equal(result.export.sizeBytes,(await stat(archive)).size);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) {
      external?.checkArchive?.(chunk);
      hash.update(chunk);
    }
    const sha256 = hash.digest('hex');
    assert.equal(result.export.sha256,sha256);
    await assert.rejects(docker('image','inspect',tag), /No such (image|object)|not found/i);
    await docker('load','--input',archive);
    const restored = await docker('image','inspect','--format','{{.Id}}|{{.Os}}/{{.Architecture}}',tag);
    assert.equal(restored,result.imageId + '|' + platform);
    await docker('run','--pull=never','--platform',platform,'--name',id,'-d','-p','127.0.0.1::'+port,...(external?.runArgs || []),tag);
    launched = true;
    const mapping = await docker('port',id,port+'/tcp');
    assert.match(mapping,/^127\.0\.0\.1:\d+$/);
    let observed = '';
    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        const response = await fetch('http://'+mapping+'/answer', { signal: AbortSignal.timeout(2000) });
        const text = await response.text();
        observed = [response.status,text.trim()];
        break;
      } catch { await sleep(250); }
    }
    assert.deepEqual(observed,[200,answer]);
    if (Object.hasOwn(integrations, name)) {
      const marker = external ? await external.verify({ result, plan, record, archive, tag }) : result.test.tail;
      record.proof = integrationProof(name, marker);
      record.startCommand = startCommand;
      if (plan.module) record.module = plan.module;
    }
    return { ...record, tarBytes: result.export.sizeBytes, sha256, restored: true, sameImage: true,
      request: 'GET /answer', response: observed, elapsedMs: Date.now() - start };
  } finally {
    try {
      try { if (launched) await docker('rm','-f',id); }
      finally { await external?.cleanup?.(); }
    } finally {
      try {
        if (await docker('image','ls','--quiet','--filter','reference='+tag)) await docker('image','rm',tag);
      } finally { await rm(dir,{recursive:true,force:true}); }
    }
  }
}
for (const name of new Set(names)) {
  try {
    const result = await verify(name, all[name]);
    trace.push({ ok: true, ...result });
    console.log('PASS',name, result.smoke, result.testStage, result.expectedFailure ? 'negative control' : 'save/load + HTTP 200');
  } catch (error) {
    // Do not include assertion values or a child process's raw error in CI.
    const location = error.stack?.match(/(?:privacy|run|private-registry)\.mjs:\d+:\d+/)?.[0];
    const safeExit = /^Integration CLI exited (?:\d+|ERR_ASSERTION) during (?:input validation|build|scan|smoke|test|export|cleanup)$/.test(error.message);
    const message = Object.hasOwn(privacy, name) && !safeExit
      ? 'Privacy assertion failed at ' + (location || 'fixture setup') : error.message;
    const artifactError = process.env.GITHUB_ACTIONS && !safeExit ? 'Verification failed at ' + (location || 'fixture') : message;
    trace.push({ ok: false, name, error: artifactError });
    console.error('FAIL',name,message);
    process.exitCode = 1;
  }
  if (process.env.TC_REPORT) {
    const report = { commit: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, startedAt, updatedAt: new Date().toISOString(), node: process.version, engine, platform, cases: trace };
    await writeFile(process.env.TC_REPORT, JSON.stringify(report, null, 2) + '\n');
  }
}
