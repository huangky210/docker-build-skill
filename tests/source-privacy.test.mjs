import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectSourcePrivacy } from '../skills/docker-build/src/imagebuild/source-privacy.mjs';

const marker = 'SyntheticMarker8abc42';
async function fixture(t, files) {
  const parent = await mkdtemp(path.join(tmpdir(), 'tc-source-privacy-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const dir = path.join(parent, 'source');
  await mkdir(dir);
  for (const [name, value] of Object.entries(files)) {
    const target = path.join(dir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, value);
  }
  return dir;
}

test('standalone source scan covers ignored credentials, hidden files and build output without running code', async (t) => {
  const dir = await fixture(t, {
    '.dockerignore': '*', '.gitignore': '*', '.env.local': 'OPENAI_API_KEY=' + marker,
    '.aws/credentials': 'aws_secret_access_key = ' + marker,
    '.npmrc': '//registry.invalid/:_authToken=' + marker,
    'certs/test.KEY': '', 'local.pem': '', 'dist/app.ts': 'const apiKey: string = "' + marker + '";',
    'settings.py': 'password: str = "' + marker + '"',
    'package.json': '{"scripts":{"start":"exit 90"}}',
    'server.mjs': 'throw new Error("do not execute this");\n',
  });
  const result = await inspectSourcePrivacy(dir);
  const names = result.findings.filter(x => x.kind === 'sensitive-file');
  assert.deepEqual(names.map(x => x.target).sort(), ['.aws/credentials', '.env.local', '.npmrc', 'certs/test.KEY', 'local.pem']);
  assert.ok(names.every(x => x.severity === 'MEDIUM' && !('line' in x)));
  const content = result.findings.filter(x => x.kind === 'secret');
  assert.deepEqual(content.map(x => x.target).sort(), ['.aws/credentials', '.env.local', '.npmrc', 'dist/app.ts', 'settings.py']);
  assert.ok(content.every(x => x.severity === 'HIGH' && x.line === 1));
  assert.equal(result.coverage.scanned, 11);
  assert.equal(result.coverage.partial, false);
  assert.equal(await readFile(path.join(dir, '.env.local'), 'utf8'), 'OPENAI_API_KEY=' + marker);
  assert.ok(!JSON.stringify(result).includes(dir));
  assert.ok(!JSON.stringify(result).includes(marker));
});

test('line evidence never includes values, snippets, usernames, field names or credential-bearing filenames', async (t) => {
  const content = [
    '# header',
    'Authorization: Bearer ' + marker,
    '"authorization": "Basic ' + marker + '"',
    'postgresql://hidden-user:' + marker + '@db.invalid:5432/main',
    '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----',
    marker,
    '-----END OPENSSH ' + 'PRIVATE KEY-----',
    'a standalone token ghp_' + marker + 'a'.repeat(20),
    'const clientSecret = "' + marker + '";',
    '{"password":null,"MY_PRIVATE_TOKEN":"' + marker + '"}',
  ].join('\r\n');
  const dir = await fixture(t, {
    'test.txt': content,
    ['sk-' + marker + '.txt']: Buffer.from('\ufeffpassword = ' + marker, 'utf16le'),
  });
  const result = await inspectSourcePrivacy(dir);
  const lines = result.findings.filter(x => x.target === 'test.txt').map(x => [x.line, x.rule]);
  assert.deepEqual(lines, [
    [2, 'hardcoded-credential'], [3, 'hardcoded-credential'], [4, 'url-credential'],
    [5, 'private-key'], [8, 'token-format'], [9, 'hardcoded-credential'], [10, 'hardcoded-credential'],
  ]);
  assert.equal(result.findings.filter(x => x.severity === 'CRITICAL').length, 2);
  assert.ok(result.findings.some(x => x.target === '[REDACTED]' && x.line === 1));
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.doesNotMatch(JSON.stringify(result), /hidden-user|db\.invalid|MY_PRIVATE_TOKEN|ghp_|OPENSSH/);
});

test('common placeholders, runtime variables, public certificates and source references do not count as secrets', async (t) => {
  const dir = await fixture(t, {
    'example.yml': [
      'password: <password>', 'access_token: YOUR_TOKEN_HERE', 'api_key: $API_TOKEN',
      'client_secret: changeme', 'apiKey: REPLACE_ME', 'authorization: Bearer $TOKEN', 'token: REPLACE_WITH_YOUR_KEY',
      'password: ********', 'password: {{ secrets.PASSWORD }}', '-----BEGIN CERTIFICATE-----',
    ].join('\n'),
    'source.js': [
      'const token = process.env.SECRET;',
      'const token = config.readSecret("value");',
      'const apiKey = service.secrets.apiKey;',
      'const key = enabled ? "secret" : "other";',
      'const password = readPassword();',
      'const privateToken = undefined;',
    ].join('\n'),
  });
  const { findings, coverage } = await inspectSourcePrivacy(dir);
  assert.deepEqual(findings, []);
  assert.equal(coverage.partial, false);
});

test('skips links, oversized files, binary data and vendored directories and discloses coverage', async (t) => {
  const dir = await fixture(t, {
    'node_modules/pkg/.env': 'TOKEN=' + marker, '.git/config': 'password=' + marker,
    'huge': 'x'.repeat(2 * 1024 * 1024 + 1),
    'binary': '\0password=' + marker, 'normal': 'ready',
  });
  const outside = path.join(dir, '..', 'external.txt');
  await writeFile(outside, 'password=' + marker);
  await link(outside, path.join(dir, 'alias'));
  if (process.platform !== 'win32') {
    await symlink(outside, path.join(dir, 'outside'));
    await symlink('..', path.join(dir, 'loop'));
    await assert.rejects(inspectSourcePrivacy(path.join(dir, 'loop')), /可读取的源码目录/);
  }
  const { findings, coverage } = await inspectSourcePrivacy(dir);
  assert.deepEqual(findings, [{ kind: 'sensitive-file', target: 'alias', severity: 'MEDIUM', rule: 'hardlink' }]);
  assert.equal(coverage.scanned, 1);
  assert.equal(coverage.partial, true);
  assert.deepEqual(coverage.skipped, {
    directories: 2, binary: 1, oversized: 1, links: process.platform === 'win32' ? 1 : 3, special: 0, unreadable: 0,
  });
});

test('truncation is explicit, cancellation throws and an empty scan has partial coverage', async (t) => {
  const dir = await fixture(t, {});
  assert.equal((await inspectSourcePrivacy(dir)).coverage.partial, true);
  await writeFile(path.join(dir, 'secrets.txt'), ('PASSWORD=' + marker + '\n').repeat(1001));
  const report = await inspectSourcePrivacy(dir);
  assert.equal(report.findings.length, 1000);
  assert.equal(report.coverage.truncated, true);
  assert.equal(report.coverage.partial, true);
  await assert.rejects(inspectSourcePrivacy(dir, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
