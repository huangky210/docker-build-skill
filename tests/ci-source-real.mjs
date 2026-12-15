// Requires an installed Trivy and a current vulnerability DB. Keep the project
// synthetic and never print or publish raw scanner responses.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(path.join(tmpdir(), 'source-controls-'));
const bin = await mkdtemp(path.join(tmpdir(), 'trivy-only-'));
const marker = randomBytes(24).toString('hex');
const launch = fileURLToPath(new URL('../skills/docker-build/bin/tc', import.meta.url));
function inspect(mode, expected) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [
    launch, mode, root, '--json', '--scan-fail-on', 'high',
  ], { timeout: 120000, encoding: 'utf8', env: { ...process.env, PATH: mode === 'vuln' ? bin : '' } });
  assert.ok(!stdout?.includes(marker) && !stderr?.includes(marker), 'Disclosed a synthetic credential');
  assert.equal(status, expected);
  const report = JSON.parse(stdout);
  assert.equal(report.mode, mode);
  assert.equal(report.coverage.partial, false);
  assert.equal(report.thresholdHit, expected === 3);
  return report;
}

try {
  const trivy = spawnSync('which', ['trivy'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(path.isAbsolute(trivy));
  await symlink(trivy, path.join(bin, 'trivy'));
  const pkg = { name: 'fixture', version: '1.0.0', dependencies: { lodash: '4.17.20' } };
  await writeFile(path.join(root, 'package.json'), JSON.stringify(pkg));
  await writeFile(path.join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3, name: pkg.name, version: pkg.version,
    packages: { '': pkg, 'node_modules/lodash': { version: pkg.dependencies.lodash } },
  }));
  assert.equal(inspect('privacy', 0).summary.total, 0);
  await writeFile(path.join(root, '.env'), 'API_KEY=' + marker);
  assert.ok(inspect('privacy', 3).findings.some(item => item.kind === 'secret'));
  const report = inspect('vuln', 3);
  assert.ok(report.findings.every(item => item.kind === 'vuln'));
  assert.ok(report.findings.some(item => item.package === 'lodash' && item.installed === '4.17.20'));
  console.log('Standalone checks verified with no Docker on PATH. Analyzed packages: ' + report.coverage.packages);
} finally {
  await rm(root, { force: true, recursive: true });
  await rm(bin, { force: true, recursive: true });
}
