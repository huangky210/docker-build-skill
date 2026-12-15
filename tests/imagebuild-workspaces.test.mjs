import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';
import { npmWorkspace } from '../skills/docker-build/src/imagebuild/workspaces.mjs';
import { workspaces } from './acceptance/workspaces.mjs';

const shop = workspaces['npm-workspaces'].files;

async function project(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-workspace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [file, value] of Object.entries(files)) {
    const destination = path.join(dir, file);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

test('npm workspace requires a choice when several apps can start, and excludes other builds', async (t) => {
  const dir = await project(t, shop);
  const pending = await npmWorkspace(dir);
  assert.deepEqual(pending.modules, ['apps/api', 'apps/worker']);
  assert.deepEqual(pending.members, ['apps/api', 'apps/worker', 'packages/pricing']);
  assert.equal(pending.module, null);
  assert.equal(pending.start, null);
  const api = await npmWorkspace(dir, './apps/api/');
  assert.equal(api.module, 'apps/api');
  assert.equal(api.start, 'npm --workspace=./apps/api run start');
  assert.equal(api.build, 'npm --workspace=./packages/pricing run build && npm --workspace=./apps/api run build');
  assert.equal(api.test, 'npm --workspace=./apps/api run test');
  const worker = await npmWorkspace(dir, 'apps/worker');
  assert.equal(worker.build, 'npm --workspace=./apps/worker run build');
});

test('workspace packages object supports transitive builds once each and a single serve app', async (t) => {
  const lib = (name, dependencies) => ({ name, dependencies, scripts: { build: 'node compile' } });
  const dir = await project(t, {
    'package.json': { workspaces: { packages: ['apps/*-service', 'libs/*', 'libs/core'] } },
    'apps/orders-service/package.json': {
      name: 'order', scripts: { serve: 'node server', test: 'echo "Error: no test specified" && exit 1' },
      devDependencies: { pricing: '*' }, dependencies: { util: '*' },
    },
    'apps/other/package.json': { name: 'other', scripts: { start: 'node wrong' } },
    'libs/util/package.json': lib('util', { core: '*' }),
    'libs/pricing/package.json': lib('pricing', { core: '*' }),
    'libs/core/package.json': lib('core'),
  });
  const selected = await npmWorkspace(dir);
  assert.equal(selected.module, 'apps/orders-service');
  assert.equal(selected.start, 'npm --workspace=./apps/orders-service run serve');
  assert.equal(selected.test, null);
  assert.deepEqual(selected.build.split(' && '), ['core', 'pricing', 'util'].map((name) => 'npm --workspace=./libs/' + name + ' run build'));
  await assert.rejects(npmWorkspace(dir, 'apps/other'), /--module/);
});

test('workspace detection preserves non-npm and unsupported project choices', async (t) => {
  for (const extra of [
    { 'pnpm-lock.yaml': '' },
    { 'apps/api/yarn.lock': '' },
    { 'package.json': { workspaces: ['apps/**'] } },
    { 'package.json': { workspaces: ['apps/*'], scripts: { start: 'node root' } } },
    { 'package.json': { workspaces: ['apps/*'], packageManager: 'yarn@4.5.0' } },
    { 'package.json': { workspaces: ['packages/*'] } },
    { 'package.json': { private: true } },
  ]) assert.equal(await npmWorkspace(await project(t, { ...shop, ...extra })), null);
});

test('workspace selectors cannot escape, select a library or introduce a shell command', async (t) => {
  const dir = await project(t, shop);
  for (const selector of ['../api', '/apps/api', 'apps/*', 'apps/../apps/api', 'apps/-v',
    'apps/api;echo', 'apps/$(pwd)', 'apps\\api', 'packages/pricing', 'apps/missing', '', 10]) {
    await assert.rejects(npmWorkspace(dir, selector), /workspace|--module/);
  }
  const invalid = await project(t, { 'package.json': { workspaces: ['../outside'] } });
  await assert.rejects(npmWorkspace(invalid), /目录无效/);
  const over = await project(t, { 'package.json': { workspaces: Array(129).fill('apps/*') } });
  await assert.rejects(npmWorkspace(over), /超过上限/);
});

test('workspace candidate and manifest symlinks are rejected', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await project(t, shop);
  await symlink('../packages/pricing', path.join(dir, 'apps', 'alias'));
  await assert.rejects(npmWorkspace(dir), /符号链接/);
  const other = await project(t, shop);
  await mkdir(path.join(other, 'apps', 'linked'));
  await symlink('../api/package.json', path.join(other, 'apps', 'linked', 'package.json'));
  await assert.rejects(npmWorkspace(other), /符号链接/);
});

test('workspace rejects duplicate package names or dependency cycles before building', async (t) => {
  const file = 'packages/pricing/package.json';
  const duplicate = await project(t, { ...shop, [file]: { name: '@shop/api' } });
  await assert.rejects(npmWorkspace(duplicate, 'apps/api'), /同名包/);
  const cycle = await project(t, { ...shop, [file]: { ...shop[file], dependencies: { '@shop/api': '1.0.0' } } });
  await assert.rejects(npmWorkspace(cycle, 'apps/api'), /循环依赖/);
});

test('npm workspace preserves root context, infers selected module signals and blocks ambiguous starts', async (t) => {
  const dir = await project(t, {
    ...shop, 'apps/worker/worker.cjs': "app.get('/readyz', ping); app.listen(9150);",
  });
  const pending = buildPlan({ scan: await scanSource(dir), overrides: { startCommand: 'node anything' } });
  assert.deepEqual(pending.services, ['.']);
  assert.ok(validatePlan(pending).some((reason) => reason.includes('--module')));
  const plan = buildPlan({ scan: await scanSource(dir, { module: 'apps/api' }) });
  assert.deepEqual(validatePlan(plan), []);
  assert.deepEqual(plan.excludeDirs, []);
  assert.equal(plan.stackRoot, '');
  assert.equal(plan.module, 'apps/api');
  assert.equal(plan.hasDockerfile, false);
  assert.equal(plan.value('healthPath'), '/health');
  assert.equal(plan.value('port'), 8181);
  assert.equal(plan.value('testCommand'), 'npm --workspace=./apps/api run test');
  const dockerfile = renderDockerfile(plan);
  assert.match(dockerfile, /COPY \. \.\nRUN [^\n]*npm install/);
  assert.match(dockerfile, /COPY --from=deps \/app\/ \.\//);
  assert.match(dockerfile, /packages\/pricing run build && npm --workspace=\.\/apps\/api run build/);
  assert.doesNotMatch(dockerfile, /worker/);
  const worker = buildPlan({ scan: await scanSource(dir, { module: 'apps/worker' }) });
  assert.equal(worker.value('healthPath'), '/readyz');
  assert.equal(worker.value('port'), 9150);
});
