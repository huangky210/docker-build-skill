// This CI check needs Docker and the pinned Trivy binary. Use only generated
// samples and scratch layers. Never stream scanner output or publish artifacts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(path.join(tmpdir(), 'tc-scan-controls-'));
const source = path.join(root, 'src');
const cli = fileURLToPath(new URL('../bin/toolchain.mjs', import.meta.url));
const run = randomUUID();
const clean = 'tc-trivy-' + run + ':clean';
const marked = 'tc-trivy-' + run + ':marked';
const marker = randomBytes(48).toString('base64'); // random text, not a valid key
const output = path.join(root, 'report.json');
const sbom = path.join(root, 'sbom.json');
const tar = path.join(root, 'blocked.tar');

function readJson(text) {
  assert.ok(!text.includes(marker), 'A synthetic value reached the report');
  try { return JSON.parse(text); }
  catch { throw new Error('Expected JSON from CLI or artifact'); }
}

function tc(args, expected) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args, '--scan-scanners', 'secret', '--json'], {
    encoding: 'utf8', timeout: 180_000,
  });
  assert.ok(!stderr?.includes(marker), 'A synthetic value reached stderr');
  const report = readJson(stdout || '');
  assert.equal(status, expected, 'Unexpected status at ' + (report.failedAt || 'validation') + ' (' + (report.scan?.status || 'no scan') + ')');
  return report;
}

async function artifact(file) {
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  return readJson(await readFile(file, 'utf8'));
}

try {
  await mkdir(source);
  await writeFile(path.join(source, 'Dockerfile'), 'FROM scratch\nCOPY payload.txt /app/payload.txt\nEXPOSE 8080\nCMD ["/unused"]\n');
  const platform = spawnSync('docker', ['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'], { encoding: 'utf8' }).stdout.trim();
  const build = ['build', source, '--yes', '--platform', platform, '--skip-smoke', '--scan', '--scan-fail-on', 'high', '--tag'];
  const payload = path.join(source, 'payload.txt');
  await writeFile(payload, 'Public fixture\n');
  const allowed = tc([...build, clean, '--scan-sbom', sbom], 0);
  assert.equal(allowed.scan.status, 'passed');
  assert.equal(allowed.scan.summary.secrets, 0);
  assert.equal((await artifact(sbom)).bomFormat, 'CycloneDX');

  await writeFile(payload, ['-----BEGIN PRIVATE KEY-----', marker, '-----END PRIVATE KEY-----', ''].join('\n'));
  const blocked = tc([...build, marked, '--scan-output', output, '--save', tar, '--rm'], 3);
  assert.equal(blocked.failedAt, 'scan');
  assert.equal(blocked.scan.status, 'blocked');
  assert.ok(blocked.scan.summary.secrets > 0);
  assert.equal(existsSync(tar), false);
  assert.equal((await artifact(output)).summary.secrets, blocked.scan.summary.secrets);
  const rescanned = tc(['scan', marked], 0);
  assert.equal(rescanned.imageId, blocked.imageId);
  assert.equal(rescanned.scan.summary.secrets, blocked.scan.summary.secrets);
  console.log('Trivy controls passed. Clean image, CycloneDX, blocked export, retained tag and report-only rescan verified.');
} finally {
  for (const tag of [clean, marked]) spawnSync('docker', ['image', 'rm', tag], { timeout: 30_000 });
  await rm(root, { recursive: true, force: true });
}
