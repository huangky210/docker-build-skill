import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { analyzeProject } from '../skills/docker-build/src/imagebuild/analyze.mjs';
import { detectLockfiles, renderDockerfile, stageContext } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';
import { buildPlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { pythonInstallCommand } from '../skills/docker-build/src/imagebuild/python.mjs';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';

async function project(t, files) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-templates-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof text === 'string' ? text : JSON.stringify(text));
  }
  return root;
}

async function render(root, overrides = {}) {
  const scan = await scanSource(root);
  const plan = buildPlan({ scan, overrides, sourceLabel: root });
  const lockfiles = await detectLockfiles(path.join(root, plan.stackRoot));
  return renderDockerfile(plan, { lockfiles });
}

test('Python 安装命令按清单类型选择，歧义和 Conda 不交给 pip -r', () => {
  assert.equal(pythonInstallCommand(['setup.py']), 'pip install --no-cache-dir .');
  assert.match(pythonInstallCommand(['Pipfile']), /pipenv install --system$/);
  assert.match(pythonInstallCommand(['Pipfile', 'Pipfile.lock']), /pipenv sync --system$/);
  assert.match(pythonInstallCommand(['requirements.txt', 'pyproject.toml']), /-r requirements\.txt$/);
  assert.match(pythonInstallCommand(['requirements-prod.txt']), /-r requirements-prod\.txt$/);
  assert.equal(pythonInstallCommand(['requirements-dev.txt', 'requirements-prod.txt']), null);
  assert.equal(pythonInstallCommand(['environment.yaml']), null);
});

test('pyproject 使用项目安装，保留原始依赖，FastAPI 监听端口与计划一致', async (t) => {
  const root = await project(t, {
    'main.py': 'from fastapi import FastAPI\napp = FastAPI()\n',
    'pyproject.toml': [
      '[project]', 'name = "demo"', 'dependencies = [',
      '  "fastapi", # "ignore"', '  "uvicorn[standard]>=0.29,<1",', ']',
      'description = "not-a-dependency"',
    ].join('\n'),
  });
  const py = (await analyzeProject(root)).dependencies.python;
  assert.deepEqual(py.packages.sort(), ['fastapi', 'uvicorn']);
  const text = await render(root, { port: 6241 });
  assert.match(text, /COPY \. \.[\s\S]*pip install --no-cache-dir \."/);
  assert.doesNotMatch(text, /-r |pip install --no-cache-dir fastapi/);
  assert.match(text, /EXPOSE 6241\n.*uvicorn main:app --host 0\.0\.0\.0 --port 6241/);
  const manual = await render(root, { port: 6241, startCommand: 'python main.py' });
  assert.match(manual, /CMD \["sh", "-c", "python main\.py"\]/);
});

test('requirements 本地引用先复制完整源码，嵌套清单不重复执行，人工版本约束不被 shell 吞掉', async (t) => {
  const root = await project(t, {
    'app.py': 'print(1)',
    'requirements.txt': '-r deps/requirements.txt\n-c deps/constraints.txt\n-e ./local\n',
    'deps/requirements.txt': 'httpx\n',
    'deps/constraints.txt': 'httpx<1\n',
    'local/setup.py': "setup(name='demo', install_requires=['anyio', 'uvicorn[standard]>=0.29'])",
  });
  const text = await render(root);
  assert.match(text, /COPY \. \.[\s\S]*pip install --no-cache-dir -r requirements\.txt/);
  assert.equal(text.match(/pip install/g).length, 1);
  assert.deepEqual((await analyzeProject(root)).dependencies.python.packages.sort(), ['anyio', 'httpx', 'uvicorn']);
  const manual = await render(root, { pythonPackages: 'uvicorn[standard]>=0.29,<1,fastapi==0.115.12' });
  assert.match(manual, /pip install --no-cache-dir 'uvicorn\[standard\]>=0\.29,<1' fastapi==0\.115\.12/);
  assert.doesNotMatch(manual, /-r requirements\.txt/);
});

test('Node 辅助 Python 清单按目录原地安装，不将项目和依赖列表混用', async (t) => {
  const root = await project(t, {
    'package.json': { scripts: { start: 'node app.js' } },
    'tools/one/pyproject.toml': '[tool.poetry.dependencies]\npython = "^3.11"\nhttpx = "^0.28"\n',
    'tools/two words/requirements.txt': '-r common.txt\n',
    'tools/two words/common.txt': 'httpx==0.28.1\n',
  });
  const text = await render(root);
  assert.deepEqual((await analyzeProject(root)).dependencies.python.packages, ['httpx']);
  assert.match(text, /RUN cd \.\/tools\/one && python3 -m pip install --no-cache-dir \.\n/);
  assert.match(text, /RUN cd '\.\/tools\/two words' && python3 -m pip install --no-cache-dir -r requirements\.txt/);
  assert.doesNotMatch(text, /-r .*pyproject/);
});

test('纯版本 requirements 复用缓存层，独立的子目录清单在源码复制后安装', async (t) => {
  const root = await project(t, {
    'main.py': 'print(1)',
    'requirements.txt': 'anyio>=4,<5\n',
    'vendor/tool/requirements.txt': 'httpx==0.28.1\n',
  });
  const text = await render(root);
  assert.match(text, /COPY requirements\.txt \.\/\n.*-r requirements\.txt.*\nCOPY \. \.\nRUN cd \.\/vendor\/tool .* -r requirements\.txt/);
});

test('Node 安装层对普通 npm 复用锁文件，对本地依赖和安装脚本复制源码和生成物', async (t) => {
  const scripts = { start: 'node app.js' };
  const root = await project(t, { 'package.json': { scripts }, 'package-lock.json': {} });
  assert.match(await render(root), /COPY package-lock\.json \.\/\n.*npm ci [\s\S]*COPY --from=deps \/app\/node_modules/);
  for (const pkg of [{ scripts, dependencies: { local: 'file:./lib' } }, { scripts: { ...scripts, postinstall: 'node setup.js' } }]) {
    await writeFile(path.join(root, 'package.json'), JSON.stringify(pkg));
    const text = await render(root, { systemPackages: ['curl'] });
    assert.match(text, /COPY \. \.\n.*npm ci [\s\S]*COPY --from=deps \/app\/ \.\//);
    assert.equal(text.match(/RUN apk add --no-cache curl/g).length, 2);
  }
});

test('pnpm 和 Yarn 两个阶段都有可执行命令，保留依赖目录以外的安装结果', async (t) => {
  for (const [packageManager, lock, install] of [
    ['pnpm@9.15.0', 'pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
    ['yarn@4.1.1', 'yarn.lock', 'yarn install --immutable'],
    ['yarn@1.22.22', 'yarn.lock', 'yarn install --frozen-lockfile'],
  ]) {
    const root = await project(t, {
      'package.json': { packageManager, scripts: { start: 'node app.js', build: 'node build.js' } },
      [lock]: '',
    });
    const text = await render(root);
    const manager = packageManager.split('@')[0];
    assert.equal(text.match(/corepack enable/g).length, 2);
    assert.ok(text.includes(install));
    assert.ok(text.includes(manager + ' build'));
    assert.ok(text.includes(manager + ' start'));
    assert.match(text, /COPY --from=deps \/app\/ \.\//);
  }
});

test('Go 构建阶段包含本地模块与测试源码，默认静态运行，显式命令使用 shell 运行时', async (t) => {
  const root = await project(t, {
    'go.mod': 'module demo\ngo 1.22\nreplace example.org/local => ./lib\n',
    'main.go': 'package main\nfunc main() {}',
    'main_test.go': 'package main\n',
  });
  const text = await render(root);
  assert.match(text, /FROM golang:1\.22-alpine AS build[\s\S]*COPY \. \.\n.*go mod download/);
  assert.match(text, /CGO_ENABLED=0.*timetzdata[\s\S]*FROM scratch[\s\S]*ca-certificates\.crt/);
  assert.match(text, /CMD \["\/app\/server"\]/);
  const manual = await render(root, {
    installCommand: 'go mod verify',
    buildCommand: 'go build -trimpath -o /app/server .',
    startCommand: '/app/server --serve',
  });
  assert.match(manual, /COPY \. \.\n.*go mod verify[\s\S]*go build -trimpath -o \/app\/server \./);
  assert.doesNotMatch(manual, /FROM scratch/);
  assert.match(manual, /CMD \["sh", "-c", "\/app\/server --serve"\]/);
});

test('静态站覆盖端口同时调整 nginx 的监听和 EXPOSE', async (t) => {
  const root = await project(t, { 'index.html': 'ok' });
  assert.doesNotMatch(await render(root), /default\.conf/);
  assert.match(await render(root, { port: 9134 }), /listen 9134;.*default\.conf\nEXPOSE 9134/);
});

test('多阶段 Dockerfile 只继承父阶段的端口与启动配置，不混入独立编译阶段', async (t) => {
  const root = await project(t, { Dockerfile: [
    'FROM node:22 AS build', 'EXPOSE 9000', 'CMD ["build"]', 'ENV BUILD_STAGE=1',
    'FROM nginx:alpine AS web', 'ENV WEB_PORT=8081', 'EXPOSE $WEB_PORT/tcp',
    'CMD ["serve"]', 'HEALTHCHECK CMD curl http://localhost:8081/health',
    'FROM web AS final', 'HEALTHCHECK NONE',
  ].join('\n') });
  const { dockerfiles: [df] } = await analyzeProject(root);
  assert.equal(df.baseImage, 'nginx:alpine');
  assert.equal(df.cmd, 'serve');
  assert.equal(df.healthcheck, null);
  assert.deepEqual(df.envKeys, ['WEB_PORT']);
  assert.deepEqual(df.expose, [8081]);
});

test('自有 Dockerfile 保留产物和两级忽略规则，只对已确定缺失的本地 COPY 输入提示', async (t) => {
  const files = {
    Dockerfile: [
      'FROM nginx:alpine', 'COPY dist/ /site/', 'COPY --chown=0:0 build/ /files/',
      'COPY --from=build /compiled /site', 'COPY logs/*.txt /tmp/',
      'COPY ["missing file.txt", "/tmp/"]',
    ].join('\n'),
    '.dockerignore': '# user\ndist\n!dist/index.html\n',
    'Dockerfile.dockerignore': 'private/\n',
    'dist/index.html': 'ok', 'build/main.js': 'app', 'build/.env': 'runtime-only',
  };
  const sourceDir = await project(t, files);
  assert.equal((await analyzeProject(sourceDir)).dockerfiles.length, 1);
  const staged = await stageContext({ sourceDir });
  t.after(staged.cleanup);
  assert.equal(path.basename(staged.dockerfilePath), 'Dockerfile');
  for (const [name, contents] of Object.entries(files)) {
    if (name === 'build/.env') continue;
    assert.equal(await readFile(path.join(staged.context, name), 'utf8'), contents);
  }
  await assert.rejects(lstat(path.join(staged.context, 'build/.env')), { code: 'ENOENT' });
  assert.equal(staged.notes.length, 1);
  assert.match(staged.notes[0], /COPY.*missing file\.txt/);
});

test('生成模板在分析和临时上下文一致排除其他服务，保留用户反向忽略规则的顺序', async (t) => {
  const sourceDir = await project(t, {
    'package.json': { scripts: { start: 'node server.js' } },
    'services/api/requirements.txt': 'flask\n', 'services/api/app.py': 'app = Flask(__name__)',
    '.dockerignore': '!coverage\ncoverage\n!test.log\ntest.log\n',
    'Dockerfile.auto.dockerignore': '!*\n',
  });
  const excludeDirs = ['services/api'];
  const py = (await analyzeProject(sourceDir, { excludeDirs })).dependencies.python;
  assert.deepEqual(py.manifests, []);
  const staged = await stageContext({ sourceDir, dockerfileText: 'FROM scratch\n', excludeDirs });
  t.after(staged.cleanup);
  for (const item of ['services/api', 'Dockerfile.auto.dockerignore']) {
    await assert.rejects(lstat(path.join(staged.context, item)), { code: 'ENOENT' });
  }
  const patterns = await readFile(path.join(staged.context, '.dockerignore'), 'utf8');
  assert.match(patterns, /!coverage\ncoverage\n!test\.log\ntest\.log\n$/);
});
