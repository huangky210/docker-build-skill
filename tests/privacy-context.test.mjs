import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { contextPrivacy, inspectPrivacy } from '../skills/docker-build/src/imagebuild/privacy.mjs';
import { stageContext, DEFAULT_DOCKERIGNORE } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';

const token = 'SYNTHETIC_PRIVATE_FILE_VALUE';
const generated = 'FROM scratch\nCOPY . /app\n';
const absent = (dir, file) => assert.rejects(lstat(path.join(dir, file)), { code: 'ENOENT' });

async function project(t, files, extras = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'privacy-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, value] of Object.entries({ ...Object.fromEntries(files.map((f) => [f, token])), ...extras })) {
    const target = path.join(dir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, value);
  }
  return dir;
}

test('generated context filters credentials before copying, including nested paths, mixed case and aliases', async (t) => {
  const fixtures = [
    '.aws/credentials', 'a/.ssh/known_hosts', 'a/.gnupg/pass', 'a/.kube/config', 'a/.docker/config.json',
    'id_rsa.test', 'id_ed25519', 'a/key.p12', 'key.PFX', 'a/key.jks', 'key.keystore', 'a/key.ppk',
    '.git-credentials', '.yarnrc.yml', 'NuGet.Config', 'a/auth.json', 'a/.bundle/config', 'a/service-account-dev.json',
    'a/.pgpass', '.my.cnf', 'a/.env', 'smoke.env', '.npmrc', 'a/.gradle/gradle.properties',
  ];
  const sourceDir = await project(t, fixtures, { 'public.txt': 'ok', 'a/.bundle/data': 'ok' });
  await link(path.join(sourceDir, '.aws/credentials'), path.join(sourceDir, 'alias'));
  await link(path.join(sourceDir, '.npmrc'), path.join(sourceDir, 'npm-config'));
  await link(path.join(sourceDir, 'smoke.env'), path.join(sourceDir, 'runtime'));
  if (process.platform !== 'win32') await symlink('id_ed25519', path.join(sourceDir, 'ssh-link'));
  const check = await inspectPrivacy(sourceDir, {}, { privacyStrict: true });
  assert.deepEqual(check.blockers, []);
  assert.equal(check.sensitiveFiles.length, fixtures.length);
  assert.ok(check.sensitiveFiles.every((item) => item.excluded));
  assert.ok(check.notes.some((n) => n.includes('默认排除')));
  assert.ok(!JSON.stringify(check).includes(token));
  assert.ok(!JSON.stringify(check).includes(sourceDir));
  const staged = await stageContext({ sourceDir, dockerfileText: generated, privacyStrict: true });
  t.after(staged.cleanup);
  for (const file of [...fixtures, 'alias', 'npm-config', 'runtime', 'ssh-link', '.aws', 'a/.ssh']) await absent(staged.context, file);
  assert.equal(await readFile(path.join(staged.context, 'a/.bundle/data'), 'utf8'), 'ok');
  assert.equal(await readFile(path.join(staged.context, '.dockerignore'), 'utf8'), DEFAULT_DOCKERIGNORE);
  assert.match(DEFAULT_DOCKERIGNORE, /\*\*\/service-account\*\.json/);
});

test('only project exceptions can restore generated defaults, never env files, registry settings or build secrets', async (t) => {
  const files = ['.aws/credentials', '.aws/public', 'x/key.p12', 'x/other.p12', 'x/.npmrc', '.env.local', '.pypirc'];
  const sourceDir = await project(t, files, {
    '.dockerignore': '!.aws/public\n!**/*.p12\nx/other.p12\n!**/.npmrc\n!.env.*\n!.pypirc\n',
    'Dockerfile.auto.dockerignore': '!**/*\n',
  });
  const check = await inspectPrivacy(sourceDir, {});
  assert.deepEqual(check.sensitiveFiles.filter((f) => !f.excluded).map((f) => f.path).sort(), ['.aws/public', 'x/key.p12']);
  assert.match(check.notes.join(' '), /隐私警告.*\.aws\/public/);
  const staged = await stageContext({ sourceDir, dockerfileText: generated, allowSensitive: true });
  t.after(staged.cleanup);
  for (const file of files) {
    if (['.aws/public', 'x/key.p12'].includes(file)) assert.equal(await readFile(path.join(staged.context, file), 'utf8'), token);
    else await absent(staged.context, file);
  }
  assert.ok(!staged.notes.join(' ').includes('隐私警告'));
  await assert.rejects(stageContext({ sourceDir, dockerfileText: generated, privacyStrict: true, allowSensitive: true }), /--privacy-strict/);
  const protectedStage = await stageContext({ sourceDir, dockerfileText: generated, secretFiles: [path.join(sourceDir, 'x/key.p12')] });
  t.after(protectedStage.cleanup);
  await absent(protectedStage.context, 'x/key.p12');
});

test('native Dockerfile keeps project rules, including Dockerfile.dockerignore precedence and strict checks', async (t) => {
  const files = ['a/private.pem', 'a/public.pem', 'notes.key', '.npmrc', '.aws/credentials', 'file.env'];
  const sourceDir = await project(t, files, {
    Dockerfile: generated, '.dockerignore': '**/*\n', 'Dockerfile.dockerignore': '**/*.pem\n!a/private.pem\n.aws/credentials\n',
  });
  const plan = { hasDockerfile: true };
  const check = await inspectPrivacy(sourceDir, plan, { privacyStrict: true });
  assert.match(check.blockers[0], /--privacy-strict.*\.npmrc/);
  assert.ok(!JSON.stringify(check).includes(token));
  assert.deepEqual(check.sensitiveFiles.filter((f) => !f.excluded).map((f) => f.path).sort(), ['.npmrc', 'a/private.pem', 'notes.key']);
  // Neither unattended mode nor an acknowledgement can weaken a strict gate.
  const cli = fileURLToPath(new URL('../bin/toolchain.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'build', sourceDir, '--json', ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: '' }, timeout: 15000,
  });
  const blocked = run('--yes', '--privacy-strict', '--allow-sensitive');
  assert.equal(blocked.status, 2);
  assert.ok(![blocked.stdout, blocked.stderr].some((out) => out.includes(token)));
  assert.ok(JSON.parse(blocked.stdout).blockers.some((s) => s.includes('--privacy-strict')));
  const allowed = run('--dry-run', '--allow-sensitive');
  assert.equal(allowed.status, 0);
  assert.ok(!JSON.parse(allowed.stdout).notes.some((s) => s.includes('隐私警告')));
  const staged = await stageContext({ sourceDir });
  t.after(staged.cleanup);
  for (const file of files.slice(0, -1)) assert.equal(await readFile(path.join(staged.context, file), 'utf8'), token);
  await absent(staged.context, 'file.env');
  assert.ok(staged.notes.some((n) => n.includes('隐私警告')));
  await assert.rejects(stageContext({ sourceDir, privacyStrict: true }), /--privacy-strict/);
  await writeFile(path.join(sourceDir, 'Dockerfile.dockerignore'), '**/*.pem\n*.key\n.npmrc\n.aws/credentials\n');
  const resolved = await stageContext({ sourceDir, privacyStrict: true });
  t.after(resolved.cleanup);
  assert.ok(resolved.sensitiveFiles.every((f) => f.excluded));
});

test('preflight respects the service root, limits output, and blocks on late unignored files', async (t) => {
  const sourceDir = await project(t, ['other.key', 'svc/excluded/service.key', 'svc/a/cert.pem'], { 'svc/.dockerignore': 'a/cer?.pem' });
  const check = await inspectPrivacy(sourceDir, { stackRoot: 'svc', excludeDirs: ['excluded'] }, { privacyStrict: true });
  assert.deepEqual(check.blockers, []);
  assert.deepEqual(check.sensitiveFiles.map((f) => f.path), ['a/cert.pem']);
  const root = path.join(sourceDir, 'svc');
  for (let n = 0; n < 50; n++) await writeFile(path.join(root, n + '.pem'), token);
  const late = await inspectPrivacy(root, {}, { privacyStrict: true });
  assert.equal(late.sensitiveFiles.length, 40);
  assert.ok(!JSON.stringify(late).includes(token));
  await assert.rejects(stageContext({ sourceDir: root, dockerfileText: generated, privacyStrict: true }), /--privacy-strict/);
});

test('strict mode blocks unclassified hard links while known aliases stay excluded without duplicate warnings', async (t) => {
  const sourceDir = await project(t, ['dist/.env', 'runtime.env']);
  const before = await contextPrivacy(sourceDir, false, { privacyStrict: true });
  assert.deepEqual(before.result.blockers, []);
  for (const alias of ['appdata', 'other']) await link(path.join(sourceDir, 'dist/.env'), path.join(sourceDir, alias));
  await link(path.join(sourceDir, 'runtime.env'), path.join(sourceDir, 'a-known-alias'));
  await assert.rejects(before.accept(path.join(sourceDir, 'appdata'), 'appdata'), /硬链接/);
  const warning = await inspectPrivacy(sourceDir, {});
  assert.equal(warning.sensitiveFiles.filter((item) => item.category === 'hardlink').length, 1);
  assert.match(warning.notes.join(' '), /硬链接/);
  assert.ok(!JSON.stringify(warning).includes(token));
  const strict = { privacyStrict: true, allowSensitive: true };
  const blocked = await inspectPrivacy(sourceDir, {}, strict);
  assert.match(blocked.blockers.join(' '), /硬链接/);
  await assert.rejects(stageContext({ sourceDir, dockerfileText: generated, ...strict }), /--privacy-strict.*硬链接/);

  const envFile = path.join(sourceDir, 'dist/.env');
  const known = await inspectPrivacy(sourceDir, {}, { ...strict, envFile });
  assert.deepEqual(known.blockers, []);
  assert.ok(!known.sensitiveFiles.some((item) => item.category === 'hardlink'));
  const staged = await stageContext({ sourceDir, dockerfileText: generated, ...strict, envFile });
  t.after(staged.cleanup);
  for (const file of ['appdata', 'other', 'a-known-alias']) await absent(staged.context, file);

  // Reading ignore rules must not turn a credential alias into configuration.
  await link(path.join(sourceDir, 'runtime.env'), path.join(sourceDir, '.dockerignore'));
  await assert.rejects(inspectPrivacy(sourceDir, {}), /冲突/);
  await assert.rejects(stageContext({ sourceDir, dockerfileText: generated }), /冲突/);
});
