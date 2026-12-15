// Verify the CI contract separately from the CLI under test. Publish compact,
// non-sensitive results from these synthetic fixtures even if one case failed.
import { appendFile, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { integrations, integrationProof } from './integrations.mjs';
import { privacy } from './privacy.mjs';
import { core, variants } from './fixtures.mjs';
import { extended } from './extended.mjs';
import { frameworks, frameworkProof } from './frameworks.mjs';

const env = process.env;
const fixtures = env.GITHUB_EVENT_NAME === 'pull_request' ? core : { ...core, ...extended, ...variants, ...frameworks, ...integrations, ...privacy };
const expected = Object.keys(fixtures);
const platform = env.TC_TEST_PLATFORM || 'linux/amd64';
const report = JSON.parse(await readFile(env.TC_REPORT || 'acceptance.json', 'utf8'));
if (env.GITHUB_SHA) assert.equal(report.commit, env.GITHUB_SHA);
if (env.GITHUB_RUN_ID) assert.equal(report.runId, env.GITHUB_RUN_ID);
const byName = new Map(report.cases.map((entry) => [entry.name, entry]));
const message = (text) => String(text).replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
const rows = [];
const results = [];
const failed = [];
for (const name of expected) {
  const r = byName.get(name);
  const f = fixtures[name];
  try {
    assert.ok(r, 'Missing result');
    if (!r.ok) throw new Error(r.error || 'Image verification failed');
    assert.equal(r.platform, platform);
    assert.match(r.imageId, /^sha256:[a-f0-9]{64}$/);
    assert.equal(r.smoke, f.blockScan ? 'skipped' : 'HTTP 200');
    assert.equal(r.port, f.port);
    assert.equal(r.health, f.health);
    assert.equal(r.testStage, f.blockScan ? 'skipped' : ['go','java','dotnet','rust'].includes(r.stack) && !r.dockerfile ? 'build' : 'runtime');
    assert.equal(r.generated, !r.dockerfile);
    if (r.generated) assert.match(r.dockerfileSha256, /^[a-f0-9]{64}$/);
    if (f.autoStack) {
      assert.equal(r.stack, f.autoStack);
      assert.equal(r.generated, true);
      assert.equal(r.dockerfile, false);
    }
    if (Object.hasOwn(frameworks, name)) {
      const marker = frameworkProof(name, r.startCommand, r.command, r.proof);
      assert.equal(r.proof, marker);
      assert.ok(r.generated && !r.dockerfile);
    }
    if (Object.hasOwn(integrations, name)) {
      assert.equal(integrationProof(name, r.proof), r.proof);
      if (f.args.includes('--module')) assert.equal(r.module, f.args[f.args.indexOf('--module') + 1]);
    }
    if (Object.hasOwn(privacy, name)) assert.equal(r.proof, f.proof);
    if (f.blockScan) {
      assert.equal(r.expectedFailure, 'scan');
      assert.ok(r.testExit === null && r.exported === false && r.preservedTag);
    } else if (f.negative) {
      assert.equal(r.expectedFailure, 'test');
      assert.ok(r.testExit > 0 && !r.exported && r.preservedTag);
    } else {
      assert.equal(r.testExit, 0);
      assert.ok(r.sameImage && r.restored && r.tarBytes > 0);
      assert.match(r.sha256, /^[a-f0-9]{64}$/);
      assert.deepEqual(r.response, [200, f.answer]);
    }
    const result = f.negative || f.blockScan ? 'rejected as expected' : 'restored, HTTP 200';
    rows.push('| ' + [name, r.testStage, r.testExit, r.smoke, result, r.imageId.slice(7,19)].join(' | ') + ' |');
    // Publish only the allowlisted assertion marker, never raw output or headers.
    const { name: id, stack, generated, dockerfileSha256, imageId, testStage, testExit, smoke, sha256, response, sameImage, expectedFailure, preservedTag, exported } = r;
    results.push({ name: id, ...(r.proof && { proof: r.proof, module: r.module, startCommand: r.startCommand, command: r.command }), stack, generated, dockerfileSha256, imageId, testStage, testExit, smoke, sha256, response, sameImage, expectedFailure, preservedTag, exported });
  } catch (error) {
    failed.push(name);
    rows.push('| ' + name + ' | — | — | — | failed | — |');
    console.log('::error title=Image ' + name + '::' + message(error.message.slice(-2400)));
  }
}
const title = platform + ' · ' + results.length + '/' + expected.length + ' image scenarios';
const markdown = ['## ' + title, '', 'Docker ' + report.engine + ' · Node ' + report.node, '',
  ...results.filter((r) => r.proof).map((r) => '- ' + r.name + ' · ' + r.proof), '',
  '| Case | Test stage | Exit | Smoke | Delivery | Image ID |', '|---|---|---:|---|---|---|', ...rows, ''].join('\n');
if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, markdown + '\n');
console.log(markdown);
for (let i = 0; i < results.length; i += 4) {
  console.log('::notice title=Verified images ' + (i / 4 + 1) + '::' + message(JSON.stringify({
    commit: report.commit, runId: report.runId, platform: report.platform, engine: report.engine, node: report.node, cases: results.slice(i, i + 4),
  })));
}
assert.equal(report.platform, platform);
assert.deepEqual(failed, []);
assert.deepEqual(report.cases.map((r) => r.name).sort(), expected.sort());
