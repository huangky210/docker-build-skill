// All four cases build real images. Only the scanner process is replaced in
// scan-mock and scan-block. Its executable is local to one CLI invocation.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { core } from './fixtures.mjs';
import { checkLayers } from './private-registry.mjs';

const token = () => randomBytes(24).toString('hex');
const guard = (...values) => (text) => {
  for (const value of values) assert.ok(!text.includes(value), 'Sensitive value in CLI or scan output');
};
async function privateMode(file) {
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
}

const credentials = [
  '.aws/credentials', 'config/.ssh/id_rsa', 'id_ed25519', 'config/key.p12', 'service-account-dev.json',
  '.yarnrc.yml', '.env', 'smoke.env', 'app.pem',
];
const context = {
  ...core.node,
  files: { ...core.node.files, '.dockerignore': 'app.pem\n',
    ...Object.fromEntries(credentials.map((f) => [f, ''])),
    'check.cjs': "for(const path of " + JSON.stringify(credentials) + ") if(require('fs').existsSync(path)) process.exit(1);",
  },
  args: ['--test', 'node check.cjs'],
  proof: 'Filtered credentials absent from container, config and every exported layer',
  async setup({ src, dir, exec }) {
    const value = token();
    let overlap = Buffer.alloc(0);
    for (const name of credentials) await writeFile(path.join(src, name), 'FIXTURE=' + value + '\n');
    return {
      args: ['--privacy-strict'], checkOutput: guard(value),
      checkArchive(chunk) {
        const bytes = Buffer.concat([overlap, chunk]);
        assert.ok(!bytes.includes(value), 'Credential in exported tar');
        overlap = bytes.subarray(1 - value.length);
      },
      async verify({ plan, result, archive }) {
        for (const report of [plan, result]) {
          for (const file of credentials) {
            assert.ok(report.sensitiveFiles.some((f) => f.path === file && f.excluded), 'Expected excluded credential path');
          }
        }
        await privateMode(archive);
        await checkLayers({ archive, dir, exec, needles: [value] });
      },
    };
  },
};

const runtime = {
  ...core.node,
  files: { ...core.node.files, 'fail.cjs': [
    'const { DB_URL, ACCESS_TOKEN, SAMPLE } = process.env;',
    'if (!DB_URL || !ACCESS_TOKEN || !SAMPLE) process.exit(1);',
    'console.error("EXPECTED_RUNTIME_FAILURE", DB_URL, decodeURIComponent(new URL(DB_URL).password), ACCESS_TOKEN);',
    'console.error("Authorization: Bearer " + SAMPLE);',
    'console.error("https://example.invalid/path?token=" + SAMPLE);',
    'process.exit(23);',
  ].join('\n') },
  args: ['--test', 'node fail.cjs'],
  negative: 'EXPECTED_RUNTIME_FAILURE',
  proof: 'Masked DSN, decoded password, token, Bearer and query parameter',
  async setup({ dir }) {
    const pwd = token() + '@db';
    const access = token(), sample = token();
    const file = path.join(dir, 'runtime.env');
    const url = 'postgres://test:' + encodeURIComponent(pwd) + '@db/app';
    await writeFile(file, 'DB_URL=' + url + '\nACCESS_TOKEN=' + access + '\nSAMPLE=' + sample + '\n', { mode: 0o600 });
    return {
      args: ['--runtime-env-file', file], checkOutput: guard(pwd, encodeURIComponent(pwd), access, sample),
      async verify({ result }) {
        assert.equal(result.test.code, 23);
        assert.ok((result.test.tail.match(/\[REDACTED\]/g) || []).length >= 5, 'Missing redaction markers');
      },
    };
  },
};

function scan(blockScan) {
  return {
    ...core.node, blockScan,
    proof: blockScan ? 'Mock HIGH blocked before smoke, export and removal' : 'Mock HIGH below CRITICAL, private scan output and SBOM',
    async setup({ dir }) {
      const value = token();
      const output = path.join(dir, 'scan.json'), sbom = path.join(dir, 'sbom.json');
      const args = ['--scan', '--scan-scanners', 'secret', '--scan-fail-on', blockScan ? 'high' : 'critical', '--scan-output', output];
      if (!blockScan) args.push('--scan-sbom', sbom);
      await writeFile(path.join(dir, 'trivy'), [
        '#!/usr/bin/env node',
        'const id = process.argv.at(-1);',
        'if (!/^sha256:[a-f0-9]{64}$/.test(id)) process.exit(1);',
        'const secret = { RuleID: "demo", Severity: "HIGH", Match: "' + value + '" };',
        'console.error(secret.Match);',
        'console.log(JSON.stringify(process.argv.includes("cyclonedx")',
        '  ? { bomFormat: "CycloneDX", specVersion: "1.6" }',
        '  : { SchemaVersion: 2, Metadata: { ImageID: id }, Results: [{ Target: "app/file", Secrets: [secret] }] }));',
      ].join('\n'), { mode: 0o700 });
      return {
        args, env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH }, checkOutput: guard(value),
        async verify({ result }) {
          await privateMode(output);
          const text = await readFile(output, 'utf8');
          guard(value)(text);
          for (const scan of [result.scan, JSON.parse(text)]) {
            assert.equal(scan.imageId, result.imageId);
            assert.equal(scan.status, blockScan ? 'blocked' : 'passed');
            assert.equal(scan.summary.secrets, 1);
            assert.equal(scan.findings[0].rule, 'demo');
            assert.equal(scan.findings[0].severity, 'HIGH');
          }
          if (!blockScan) {
            await privateMode(sbom);
            assert.equal(JSON.parse(await readFile(sbom, 'utf8')).bomFormat, 'CycloneDX');
          }
        },
      };
    },
  };
}

export const privacy = {
  'privacy-context': context,
  'privacy-runtime': runtime,
  'scan-mock': scan(false),
  'scan-block': scan(true),
};
