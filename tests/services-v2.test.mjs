// 仅使用临时源码树。镜像实测由跨栈集成套件负责。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, renderPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';

async function project(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'build-services-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

const pkg = { scripts: { start: 'node index.js' }, dependencies: { express: '^4' } };
const get = (plan, key) => plan.items.find((item) => item.key === key);

test('同栈兄弟服务必须选择，选定后端口、依赖、变量和锁文件彼此隔离', async (t) => {
  const dir = await project(t, {
    'apps/one/package.json': pkg,
    'apps/one/index.js': 'console.log(process.env.FIRST); server.listen(7001);',
    'apps/one/package-lock.json': {},
    'apps/two/package.json': { ...pkg, dependencies: { pg: '^8' } },
    'apps/two/index.js': 'console.log(process.env.SECOND); server.listen(7002);',
    'apps/two/pnpm-lock.yaml': '',
    'node_modules/ignored/package.json': pkg,
  });
  const pending = buildPlan({ scan: await scanSource(dir) });
  assert.deepEqual(pending.services, ['apps/one', 'apps/two']);
  assert.equal(pending.needsService, true);
  assert.equal(pending.service, null);
  assert.match(renderPlan(pending), /--service.*apps\/one.*apps\/two/);
  assert.equal(validatePlan(pending).length, 1);
  assert.match(validatePlan(pending)[0], /--service/);
  assert.deepEqual(validatePlan(pending, { allowMissing: true }), []);
  const invalid = buildPlan({ scan: await scanSource(dir), overrides: { port: '123e2' } });
  assert.match(validatePlan(invalid, { allowMissing: true }).join(), /端口/);
  for (const service of ['..', '../apps/one', 'apps', '/apps/one', 'node_modules/ignored', {}]) {
    await assert.rejects(scanSource(dir, { service }), /服务/);
  }
  const one = buildPlan({ scan: await scanSource(dir, { service: './apps/one/' }) });
  assert.deepEqual(validatePlan(one), []);
  assert.equal(one.needsService, false);
  assert.equal(one.stackRoot, 'apps/one');
  assert.equal(one.value('port'), 7001);
  assert.deepEqual(one.value('backendPackages'), ['express']);
  assert.deepEqual(one.value('envNames'), ['FIRST']);
  assert.match(one.value('installCommand'), /^npm ci /);
  const two = buildPlan({ scan: await scanSource(dir, { service: 'apps/two' }) });
  assert.equal(two.value('port'), 7002);
  assert.deepEqual(two.value('backendPackages'), ['pg']);
  assert.deepEqual(two.value('envNames'), ['SECOND']);
  assert.equal(two.value('installCommand'), 'pnpm install --frozen-lockfile');
});

test('根服务与子服务各用自己的线索，保留非独立 Python 依赖和前端静态资源', async (t) => {
  const dir = await project(t, {
    'package.json': pkg,
    'index.js': 'server.listen(4100)',
    'public/index.html': 'site',
    'lib/requirements.txt': 'requests==2.32.0',
    'services/api/requirements.txt': 'fastapi\nuvicorn',
    'services/api/main.py': 'from fastapi import FastAPI\nweb = FastAPI()',
    'services/api/.env.example': 'PORT=6200\nAPI_KEY=',
  });
  const node = buildPlan({ scan: await scanSource(dir, { service: './' }) });
  assert.deepEqual(node.services, ['.', 'services/api']);
  assert.deepEqual(node.excludeDirs, ['services/api']);
  assert.equal(node.value('port'), 4100);
  assert.deepEqual(node.pythonManifests, ['lib/requirements.txt']);
  assert.deepEqual(node.value('pythonPackages'), ['requests']);
  assert(!node.value('envNames').includes('API_KEY'));
  const py = buildPlan({ scan: await scanSource(dir, { service: 'services/api' }), overrides: { port: 6201 } });
  assert.equal(py.stack, 'python');
  assert.equal(py.stackRoot, py.service);
  assert.deepEqual(py.pythonManifests, ['requirements.txt']);
  assert.equal(py.value('startCommand'), 'uvicorn main:web --host 0.0.0.0 --port 6201');
  assert.match(renderDockerfile(py), /EXPOSE 6201\nCMD .*--port 6201/);
  assert.deepEqual(py.value('envNames'), ['API_KEY']);
});

test('工作区管理清单不占服务名，单一子目录自动选中，优先 packageManager', async (t) => {
  const dir = await project(t, {
    'package.json': { private: true, workspaces: ['apps/*'] },
    'apps/web/package.json': { ...pkg, packageManager: 'yarn@4.5.0' },
    'apps/web/yarn.lock': '',
    'apps/web/package-lock.json': {},
  });
  const plan = buildPlan({ scan: await scanSource(dir) });
  assert.deepEqual(plan.services, ['apps/web']);
  assert.equal(plan.service, 'apps/web');
  assert.equal(plan.value('installCommand'), 'yarn install --immutable');
  assert.equal(plan.value('startCommand'), 'yarn start');
});

test('自有 Dockerfile 在子目录可独立识别，继承基础镜像命令，覆盖会提示', async (t) => {
  const dir = await project(t, {
    'web/Dockerfile': 'FROM alpine AS build\nFROM nginx:alpine\nEXPOSE 8191',
    'web/package.json': pkg,
  });
  const scan = await scanSource(dir);
  assert.equal(scan.hasDockerfile, true);
  assert.equal(scan.stackRoot, 'web');
  const plan = buildPlan({ scan });
  assert.deepEqual(validatePlan(plan), []);
  assert.equal(plan.value('port'), 8191);
  assert.equal(plan.value('baseImage'), 'nginx:alpine');
  assert.equal(plan.value('startCommand'), null);
  assert.equal(get(plan, 'startCommand').required, false);
  const overrides = {
    baseImage: 'node:22', startCommand: 'custom', buildCommand: 'custom', installCommand: 'custom',
    pythonPackages: [], systemPackages: ['curl'],
  };
  const edited = buildPlan({ scan, overrides });
  assert.deepEqual(edited.ignoredOverrides, Object.keys(overrides));
  for (const key of Object.keys(overrides)) assert.equal(get(edited, key).effect, 'ignored');
  assert.equal(get(edited, 'envNames').effect, 'record');
  assert.equal(get(edited, 'port').effect, 'build');
  assert.match(renderPlan(edited), /--python-packages.*--system-packages.*不会生效/);
});

test('根 Dockerfile 可保留跨服务 COPY 上下文，扫描仍不引用其他服务端口', async (t) => {
  const dir = await project(t, {
    Dockerfile: 'FROM busybox\nCOPY api /api\nCMD ["true"]',
    'api/Dockerfile': 'FROM nginx\nEXPOSE 1234',
  });
  const plan = buildPlan({ scan: await scanSource(dir, { service: '.' }) });
  assert.deepEqual(plan.services, ['.', 'api']);
  assert.deepEqual(plan.excludeDirs, []);
  assert.deepEqual(plan.languages, ['已有 Dockerfile']);
  assert.equal(plan.value('port'), 8080);
});

test('使用自有 Dockerfile 的其他生态保留清单识别到的语言', async (t) => {
  for (const [file, language] of Object.entries({
    'pom.xml': 'Java', 'Api.csproj': '.NET', Gemfile: 'Ruby', 'Cargo.toml': 'Rust', 'composer.json': 'PHP',
  })) {
    const dir = await project(t, { Dockerfile: 'FROM busybox\nCMD ["true"]', [file]: '{}' });
    const plan = buildPlan({ scan: await scanSource(dir) });
    assert.equal(plan.hasDockerfile, true);
    assert.equal(plan.stack, 'dockerfile');
    assert.deepEqual(plan.languages, [language]);
    assert.equal(plan.value('stackLabel'), language);
    assert(!plan.notes.some((note) => note.includes('没有识别出语言栈')));
  }
});

test('未知栈可手工给出完整构建方式，缺少基础镜像或启动命令仍阻断', async (t) => {
  const dir = await project(t, { 'custom.build': 'demo' });
  const scan = await scanSource(dir);
  const overrides = { baseImage: 'vendor-runtime:21', startCommand: 'java -jar app.jar' };
  assert.deepEqual(validatePlan(buildPlan({ scan }), { allowMissing: true }), []);
  const manual = buildPlan({ scan, overrides });
  assert.equal(manual.stack, 'unknown');
  assert.deepEqual(validatePlan(manual), []);
  assert.match(renderDockerfile(manual), /FROM vendor-runtime:21[\s\S]*CMD .*java -jar app\.jar/);
  const custom = buildPlan({ scan, overrides: { ...overrides, systemPackages: 'ffmpeg' } });
  assert.deepEqual(custom.ignoredOverrides, ['systemPackages']);
  assert.match(custom.notes.join(), /无法推断基础镜像的系统包管理器/);
  for (const key of Object.keys(overrides)) {
    const invalid = buildPlan({ scan, overrides: { ...overrides, [key]: ' ' } });
    assert.equal(invalid.blockers[0].key, key);
  }
});

test('Python 使用实际 app 对象与模块路径，显式启动命令不被端口重写', async (t) => {
  const dir = await project(t, {
    'requirements.txt': 'flask',
    'app/main.py': 'from flask import Flask\napplication = Flask(__name__)',
  });
  const scan = await scanSource(dir);
  const plan = buildPlan({ scan, overrides: { port: '6001' } });
  assert.equal(plan.value('startCommand'), 'flask --app app.main:application run --host 0.0.0.0 --port 6001');
  const custom = buildPlan({ scan, overrides: { port: 6002, startCommand: 'python -m app.main' } });
  assert.equal(custom.value('startCommand'), 'python -m app.main');
  const mismatched = buildPlan({ scan, overrides: { port: 6002, startCommand: 'custom --port 6003' } });
  assert.equal(mismatched.value('startCommand'), 'custom --port 6003');
  assert.match(mismatched.notes.join(), /端口与 --port 不一致/);
  const deps = buildPlan({ scan, overrides: { installCommand: 'echo no', pythonPackages: 'httpx[cli,http2],requests>=2, <3' } });
  assert.deepEqual(deps.value('pythonPackages'), ['httpx[cli,http2]', 'requests>=2,<3']);
  assert.deepEqual(deps.ignoredOverrides, ['installCommand']);
  assert.doesNotMatch(renderDockerfile(deps), /echo no/);
});

test('仅 Conda 或多份无主次 requirements 时不猜安装命令，允许显式选择', async (t) => {
  for (const files of [{ 'environment.yaml': 'dependencies:\n  - numpy' },
    { 'requirements-dev.txt': 'pytest', 'requirements-prod.txt': 'gunicorn' }]) {
    const dir = await project(t, { ...files, 'main.py': 'print("ok")' });
    const scan = await scanSource(dir);
    const pending = buildPlan({ scan });
    assert.equal(pending.blockers[0].key, 'installCommand');
    assert.match(renderPlan(pending), /--install/);
    for (const overrides of [{ installCommand: 'echo chosen' }, { pythonPackages: ['numpy'] }]) {
      assert.deepEqual(validatePlan(buildPlan({ scan, overrides })), []);
    }
  }
});

test('Go 首选 toolchain 版本，npm-shrinkwrap 锁定安装命令', async (t) => {
  const dir = await project(t, {
    'go/go.mod': 'module api\ngo 1.22.2\ntoolchain go1.23.3',
    'node/package.json': pkg,
    'node/npm-shrinkwrap.json': {},
  });
  const go = await scanSource(dir, { service: 'go' });
  assert.equal(go.facts.baseImage.value, 'golang:1.23-alpine');
  assert.match(go.facts.baseImage.source, /toolchain/);
  const node = await scanSource(dir, { service: 'node' });
  assert.match(node.facts.installCommand.value, /^npm ci /);
});

test('Go replace 本地库保留在父模块，独立 Go main 才单列为子服务', async (t) => {
  const dir = await project(t, {
    'go.mod': 'module api\ngo 1.23\nreplace example.org/lib => ./lib',
    'main.go': 'package main\nfunc main(){}',
    'lib/go.mod': 'module example.org/lib\ngo 1.23',
    'lib/lib.go': 'package lib',
    'worker/go.mod': 'module example.org/worker\ngo 1.23',
    'worker/main.go': 'package main\nfunc main(){}',
  });
  const plan = buildPlan({ scan: await scanSource(dir, { service: '.' }) });
  assert.deepEqual(plan.services, ['.', 'worker']);
  assert.deepEqual(plan.excludeDirs, ['worker']);
  assert.equal(plan.goNeedsSource, true);
});

test('子服务与 Python 常用入口目录同名时，不把它误作父服务启动命令', async (t) => {
  const dir = await project(t, {
    'requirements.txt': 'requests',
    'main.py': 'print("parent")',
    'app/requirements.txt': 'fastapi\nuvicorn',
    'app/main.py': 'from fastapi import FastAPI\nservice = FastAPI()',
  });
  const parent = await scanSource(dir, { service: '.' });
  assert.deepEqual(parent.services, ['.', 'app']);
  assert.equal(parent.facts.startCommand.value, 'python main.py');
});

test('校验端口、探活路径和镜像引用，支持含仓库端口的标签', async (t) => {
  const dir = await project(t, { 'index.html': 'hello' });
  const scan = await scanSource(dir);
  const errors = (overrides) => validatePlan(buildPlan({ scan, overrides }));
  assert.deepEqual(errors({ tag: 'localhost:5000/acme/web:1.0', healthPath: '/health?ready=1' }), []);
  for (const port of ['0x50', '1e2', 'abc', '0', '65536', '', [12]]) assert.match(errors({ port }).join(), /端口/);
  for (const healthPath of ['https://host', '//host', '/x y', '/#abc', '/a\nb']) assert.match(errors({ healthPath }).join(), /健康检查/);
  for (const tag of ['A/B', 'demo:', 'a//b', 'a:0/b', 'a:-bad']) assert.match(errors({ tag }).join(), /镜像名/);
  assert.match(errors({ baseImage: 'node:22\nRUN echo invalid' }).join(), /基础镜像/);
});
