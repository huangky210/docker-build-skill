import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';

const scripts = {
  start: 'node dev.js', serve: 'node server.js', build: 'node bundle.js',
  'setup:thumbnail': 'node tools/bootstrap.js',
  'setup:browser': 'playwright install chromium',
};
const pkg = { scripts, dependencies: { playwright: '1.56.0' }, engines: { node: '>=22.14' } };
const bootstrap = [
  'const source = "tools/thumbnail/requirements.txt";',
  'execFileSync("python3", ["-m", "venv", ".venv"]);',
  'execFileSync(".venv/bin/pip", ["install", "-r", source]);',
].join('\n');
async function project(t, extra = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-node-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = {
    'package.json': pkg, 'package-lock.json': '{}',
    'dev.js': 'spawn("node", ["--watch", "worker.js"]);',
    'server.js': 'const cfg = {host: process.env.WEB_HOST || "localhost"}; app.listen(4090);',
    'tools/bootstrap.js': bootstrap,
    'tools/thumbnail/requirements.txt': 'opencv-python>=4',
    'tools/thumbnail/convert.py': 'from shutil import which\nwhich("pdfinfo")',
    ...extra,
  };
  for (const [name, content] of Object.entries(files)) {
    const dest = path.join(dir, name);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

function generate(scan, overrides) {
  const plan = buildPlan({ scan, overrides });
  assert.deepEqual(validatePlan(plan), []);
  const text = renderDockerfile(plan, { lockfiles: scan.analysis.lockfiles });
  return { plan, text };
}

test('Node managed venv and production browser use the project tools on either architecture', async (t) => {
  const scan = await scanSource(await project(t));
  for (const platform of ['linux/arm64', 'linux/amd64']) {
    const { plan, text } = generate(scan, { platform });
    assert.equal(plan.value('baseImage'), 'node:22-bookworm');
    assert.equal(plan.value('startCommand'), 'npm run serve');
    assert.equal(plan.value('installCommand'), 'npm ci --no-audit --no-fund');
    for (const dep of ['python3-venv', 'python3-pip', 'libgl1', 'poppler-utils']) assert.ok(plan.value('systemPackages').includes(dep));
    assert.ok(plan.notes.some((s) => s.includes('WEB_HOST') && s.includes('--runtime-env-file')));
    assert.ok(plan.notes.some((s) => s.includes('npm run setup:thumbnail')));
    assert.ok(plan.notes.some((s) => s.includes('Playwright')));
    assert.match(text, /npm run build.*\nRUN .*npm run setup:thumbnail/);
    assert.match(text, /RUN \.\/node_modules\/\.bin\/playwright install --with-deps chromium/);
    assert.doesNotMatch(text, /pip install|PIP_BREAK_SYSTEM_PACKAGES|npx|ENV WEB_HOST/);
  }
});

test('a delegated tool leaves other auxiliary Python manifests intact', async (t) => {
  const scan = await scanSource(await project(t, { 'tools/report/requirements.txt': 'pillow' }));
  const { text } = generate(scan);
  assert.match(text, /cd \.\/tools\/report && python3 -m pip install --no-cache-dir -r requirements\.txt/);
  assert.doesNotMatch(text, /cd \.\/tools\/thumbnail/);
  assert.equal(text.match(/npm run setup:thumbnail/g)?.length, 1);
});

test('explicit overrides replace automatic setup independently', async (t) => {
  const scan = await scanSource(await project(t));
  const { plan, text } = generate(scan, {
    startCommand: 'node manual.js', buildCommand: 'node compile.js',
    pythonPackages: '', systemPackages: 'curl', baseImage: 'node:24-alpine',
  });
  assert.match(text, /^FROM node:24-alpine AS deps/m);
  assert.match(text, /^RUN apk add --no-cache curl$/m);
  assert.match(text, /node compile.js/);
  assert.match(text, /node manual.js/);
  assert.doesNotMatch(text, /python3|pip install|setup:thumbnail|playwright|npm run serve|npm run build/i);
  assert.ok(!plan.notes.some((s) => s.includes('npm run setup:thumbnail')));
  const replaced = generate(scan, { pythonPackages: ['pillow'] }).text;
  assert.match(replaced, /python3 -m pip install --no-cache-dir pillow/);
  assert.doesNotMatch(replaced, /setup:thumbnail/);
  assert.match(replaced, /playwright install/);
  const compile = generate(scan, { buildCommand: 'make build' }).text;
  assert.match(compile, /npm run setup:thumbnail/);
  assert.doesNotMatch(compile, /playwright install/);
});

test('production starts, custom Dockerfiles and dev-only Playwright stay unchanged', async (t) => {
  const plain = await project(t, {
    'package.json': { devDependencies: pkg.dependencies, scripts: { start: 'node server.js', serve: 'node local.js', 'setup:browser': scripts['setup:browser'] } },
  });
  const { plan, text } = generate(await scanSource(plain));
  assert.equal(plan.value('startCommand'), 'npm run start');
  assert.equal(plan.value('baseImage'), 'node:22-alpine');
  assert.doesNotMatch(text, /playwright|setup:thumbnail/);
  assert.match(text, /cd \.\/tools\/thumbnail/);
  const own = await scanSource(await project(t, { Dockerfile: 'FROM node:24-alpine\nCMD ["node","server.js"]' }));
  assert.equal(own.nodeRuntime, null);
  assert.deepEqual(own.analysis.dependencies.system.packages, []);
  assert.equal(own.facts.baseImage.value, 'node:24-alpine');
  assert.ok(!buildPlan({ scan: own }).notes.some((s) => /Playwright|setup:thumbnail/.test(s)));
});

test('structured Playwright wrapper and pnpm scripts use installed tools', async (t) => {
  const scan = await scanSource(await project(t, {
    'package.json': { ...pkg, packageManager: 'pnpm@9.0.0', scripts: { ...scripts, 'setup:browser': 'node ./browser.cjs' } },
    'browser.cjs': "spawn(process.execPath, ['node_modules/playwright/cli.js', 'install', 'chromium']);",
  }));
  const { text } = generate(scan);
  assert.match(text, /pnpm setup:thumbnail/);
  assert.match(text, /playwright install --with-deps chromium/);
  assert.match(text, /pnpm serve/);
});

test('ambiguous, unrelated and shell-like setup names do not become build instructions', async (t) => {
  for (const additions of [
    { 'setup:deploy': 'node tools/bootstrap.js' },
    { 'setup:thumbnail && echo unexpected': 'node tools/bootstrap.js' },
    { 'setup:thumbnail': 'node tools/bootstrap.js', 'setup:venv': 'node tools/bootstrap.js' },
    { 'setup:thumbnail': 'node tools/bootstrap.js && echo unexpected' },
  ]) {
    const scan = await scanSource(await project(t, {
      'package.json': { scripts: { start: 'node server.js', ...additions } },
    }));
    const { text } = generate(scan);
    assert.doesNotMatch(text, /setup:|unexpected/);
    assert.match(text, /cd \.\/tools\/thumbnail/);
  }
});

test('setup discovery ignores symlinked wrappers', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await project(t, { 'package.json': { scripts: { start: 'node server.js', 'setup:thumbnail': 'node wrapper.js' } } });
  await symlink('tools/bootstrap.js', path.join(dir, 'wrapper.js'));
  const { text } = generate(await scanSource(dir));
  assert.doesNotMatch(text, /setup:thumbnail/);
});

test('comments and missing preview entries do not replace production start', async (t) => {
  for (const [body, serve] of [['// npm run dev\napp.listen(8080)', 'node server.js'], ['spawn("vite")', 'node absent.js']]) {
    const dir = await project(t, { 'dev.js': body, 'package.json': { scripts: { start: 'node dev.js', serve } } });
    const { plan } = generate(await scanSource(dir));
    assert.equal(plan.value('startCommand'), 'npm run start');
  }
});
