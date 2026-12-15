import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, link, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { buildInputs, runtimeNetwork, runtimeRedactor } from '../skills/docker-build/src/imagebuild/inputs.mjs';
import { renderDockerfile, stageContext } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { integrations, integrationProof } from './acceptance/integrations.mjs';

async function project(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-integration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'src');
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(src, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const key = path.join(dir, 'my config');
  await writeFile(key, 'SYNTHETIC_CONFIG');
  return { src, key };
}

test('all integration cases plan from source, reject empty test evidence', async (t) => {
  for (const [name, fixture] of Object.entries(integrations)) {
    const { src } = await project(t, fixture.files);
    const args = ['bin/toolchain.mjs', 'build', src, '--json', '--dry-run', ...fixture.args];
    const plan = JSON.parse(execFileSync(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(plan.executable, true, name);
    assert.equal(plan.hasDockerfile, false);
    assert.equal(plan.items.find((i) => i.key === 'healthPath').value, '/health');
    assert.throws(() => integrationProof(name, ''));
  }
});

test('BuildKit mounts only at dependency resolution, no local path or credential in CLI or Dockerfile', async (t) => {
  for (const [name, id] of [['private-npm','npmrc'], ['private-pip','pipconf']]) {
    const { src, key } = await project(t, integrations[name].files);
    const plan = buildPlan({ scan: await scanSource(src) });
    const args = ['bin/toolchain.mjs', 'build', src, '--dry-run', '--json', '--network=data-net',
      '--build-secret', id + '=' + key];
    const text = execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
    assert.deepEqual(JSON.parse(text).buildSecrets, [id]);
    assert.equal(JSON.parse(text).network, 'data-net');
    assert.ok(!text.includes(key) && !text.includes('SYNTHETIC_CONFIG'));
    const dockerfile = renderDockerfile(plan, { secretIds: [id] });
    assert.ok(!dockerfile.includes(key) && !dockerfile.includes('SYNTHETIC_CONFIG'));
    const mounts = dockerfile.split('\n').filter((x) => x.includes('type=secret'));
    assert.equal(mounts.length, 1);
    assert.match(mounts[0], /^RUN --mount=type=secret,id=(npmrc|pipconf),target=\S+,required=true .*install/);
  }
});

test('fail closed on invalid network names, secret types, duplicate ids and in-tree secrets', async (t) => {
  const { src, key } = await project(t, integrations['private-npm'].files);
  const plan = buildPlan({ scan: await scanSource(src) });
  for (const name of ['host','none','container:db','--privileged','net,alias=x', true]) assert.throws(() => runtimeNetwork(name));
  assert.equal(runtimeNetwork('db-3.4'), 'db-3.4');
  const secret = 'npmrc=' + key;
  for (const inputs of [[secret,secret], ['pipconf=' + key], ['npmrc=' + path.join(src,'package.json')],
    ['x=' + key], ['npmrc=' + key + ',src=evil'], ['npmrc='], ['npmrc=/absent'], [null]]) {
    await assert.rejects(buildInputs(plan, null, inputs), /--build-secret/);
  }
  await assert.rejects(buildInputs({ ...plan, hasDockerfile: true }, null, [secret]), /--build-secret/);
});

test('context excludes private config and file aliases even with negated ignore rules', async (t) => {
  const { src, key } = await project(t, { 'main.js': 'ok', '.dockerignore': '!**/*',
    '.npmrc': 'x', 'pip.conf': 'x', '.m2/settings.xml': 'x', '.gradle/gradle.properties': 'x' });
  await link(key, path.join(src, 'alias'));
  await symlink(key, path.join(src, 'sym'));
  const stage = await stageContext({ sourceDir: src, secretFiles: [key], dockerfileText: 'FROM scratch' });
  t.after(stage.cleanup);
  assert.deepEqual((await readdir(stage.context)).sort(), ['.dockerignore','Dockerfile.auto','main.js']);
});

test('runtime errors mask passwords and embedded database credentials without hiding diagnostics', async (t) => {
  const { key } = await project(t, {});
  await writeFile(key, 'DB_PASSWORD=demo_123\nDATABASE_URL=postgres://me:a%40bc@db/app\nDSN=Host=svc;Pwd=secret;Port=5432\n');
  const redact = await runtimeRedactor(key);
  assert.equal(redact('connection error 5432: demo_123 a@bc a%40bc secret'), 'connection error 5432: [REDACTED] [REDACTED] [REDACTED] [REDACTED]');
  assert.equal(redact('postgres://me:a%40bc@db/app'), '[REDACTED]');
});

test('per-module health detection survives duplicate routes and mixed Maven siblings', async (t) => {
  const { src } = await project(t, { ...integrations['npm-workspaces'].files, 'apps/worker/worker.cjs': "router.get('/health', ok)" });
  const worker = await scanSource(src, { module: 'apps/worker' });
  assert.deepEqual(worker.healthCandidates, [{ path: '/health', file: 'apps/worker/worker.cjs' }]);
  const maven = await project(t, { ...integrations['maven-modules'].files,
    'services/worker/package.json': { scripts: { start: 'node main.js' } } });
  const orders = buildPlan({ scan: await scanSource(maven.src, { module: 'services/orders' }) });
  assert.deepEqual(validatePlan(orders), []);
  assert.deepEqual(orders.excludeDirs, []);
});

test('database pulls switch official mirrors on throttling, enforce platform and stop after bounded retries', async () => {
  const { databaseImage } = await import('./acceptance/databases.mjs');
  const pulls = [], waits = [];
  const image = 'postgres:16-alpine', mirror = 'public.ecr.aws/docker/library/' + image;
  const docker = async (...args) => {
    const ref = args.at(-1);
    if (args[0] === 'image') return ref === mirror && pulls.includes(mirror) ? 'linux/arm64' : 'linux/amd64';
    assert.deepEqual(args.slice(0, 3), ['pull', '--platform', 'linux/arm64']);
    pulls.push(ref);
    if (ref === image) throw new Error('Rate exceeded');
  };
  assert.equal(await databaseImage(docker, image, 'linux/arm64'), mirror);
  assert.equal(await databaseImage(docker, image, 'linux/arm64'), mirror);
  assert.deepEqual(pulls, [image,mirror]);
  const unavailable = async (...args) => {
    if (args[0] === 'pull') pulls.push(args.at(-1));
    return 'linux/amd64';
  };
  await assert.rejects(databaseImage(unavailable, image, 'linux/arm64', async (ms) => waits.push(ms)), /Cannot obtain/);
  assert.deepEqual(waits, [3000,6000]);
  assert.equal(pulls.length, 8);
});
