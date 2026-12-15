// docker-build 的鲁棒性：失败路径必须给出可执行的下一步，退出码必须正确，中断必须清干净。
// 用轻量 Node fixture 覆盖；Docker 不可用时整组跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { abortBuild, activeResources } from '../skills/docker-build/src/imagebuild/build.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOLCHAIN, 'bin', 'toolchain.mjs');

function dockerReady() {
  return new Promise((resolve) => execFile('docker', ['info'], { timeout: 20000 }, (error) => resolve(!error)));
}
function runCli(args, { timeout = 900000, env = {} } = {}) {
  const clean = { ...process.env, ...env };
  for (const key of Object.keys(clean)) if (key.startsWith('NODE_TEST_')) delete clean[key];
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd: TOOLCHAIN, env: clean, timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr, out: `${stdout}${stderr}` }));
  });
}
async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'robust-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}
function parseJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return JSON.parse(text.slice(start, end + 1));
}
const hasDocker = await dockerReady();
const skip = hasDocker ? false : 'Docker 不可用';

/** 一个需要 API_KEY 才能启动的健康服务；缺环境变量时按真实项目的习惯报错退出。 */
const ENV_APP = {
  'package.json': { name: 'env-app', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
  'src/server.mjs': `import http from 'node:http';
if (!process.env.API_KEY || !process.env.API_BASE) {
  console.error('以下环境变量必须填写：API_KEY、API_BASE');
  process.exit(1);
}
const PORT = Number(process.env.PORT || 6200);
http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"ok":true}'); }
  res.writeHead(404).end();
}).listen(PORT, () => console.log('up on ' + PORT));
`,
};

test('缺运行环境变量：识别变量名、提示 --env-file、退出码 3', { skip }, async () => {
  const root = await project(ENV_APP);
  const tag = `tc-robust-env-${process.pid}:1`;
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(result.code, 3, result.out);
    const report = parseJson(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.failedAt, 'smoke');
    assert.deepEqual(report.missingEnv.sort(), ['API_BASE', 'API_KEY'], '要从日志里认出缺的变量名');
    assert.ok(report.nextSteps.some((step) => /--env-file/.test(step)), '必须告诉用户用 --env-file 注入');
    assert.ok(report.nextSteps.some((step) => /API_KEY/.test(step)));
    assert.equal(report.containerState?.status, 'exited');
    // 容器没有残留
    const leftover = await new Promise((resolve) => execFile('docker', ['ps', '-aq', '--filter', `name=tc-smoke-${tag.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '').slice(0, 24)}-`], (error, stdout) => resolve(String(stdout).trim())));
    assert.equal(leftover, '', '冒烟容器必须清理干净');
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('给了 env 文件就能起来：--env-file 注入后冒烟通过', { skip }, async () => {
  const root = await project(ENV_APP);
  const envFile = path.join(root, 'smoke.env');
  await writeFile(envFile, 'API_KEY=dummy\nAPI_BASE=http://127.0.0.1:9/v1\n');
  const tag = `tc-robust-envok-${process.pid}:1`;
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--env-file', envFile, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(result.code, 0, result.out);
    const report = parseJson(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.smoke?.ok, true);
    assert.equal(report.failedAt, null);
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('容器启动后立即退出：诊断为「启动后退出（退出码 N）」并提示修 --start/--env-file', { skip }, async () => {
  const app = {
    'package.json': { name: 'crash-app', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'src/server.mjs': `console.error('booting');
      console.error('Error: boom: config file missing');
      for (let i = 0; i < 120; i++) console.error('  from server.rb:' + i);
      console.error('npm notice');
      console.error('npm notice New major version of npm available! 10.9.9 -> 12.2.3');
      console.error('npm notice Changelog: https://example.invalid/changelog');
      console.error('npm notice To update run: npm install -g npm@12.2.3');
      console.error('npm notice');
      process.exit(7);`,
  };
  const root = await project(app);
  const tag = `tc-robust-crash-${process.pid}:1`;
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(result.code, 3, result.out);
    const report = parseJson(result.stdout);
    assert.equal(report.failedAt, 'smoke');
    assert.equal(report.containerState?.status, 'exited');
    assert.equal(report.containerState?.exitCode, 7, '要报出真实退出码');
    assert.match(report.steps.find((step) => step.name === '冒烟检查').detail, /启动后.*退出（退出码 7）/);
    assert.ok(report.nextSteps.some((step) => /--start|--env-file/.test(step)));
    assert.match(report.containerLogTail || '', /boom: config file missing/, '保留长调用栈之前的异常');
    assert.match(report.containerLogTail, /from server\.rb:119/);
    assert.doesNotMatch(report.containerLogTail, /npm notice/);
    assert.ok(report.containerLogTail.split('\n').length <= 10);
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('健康检查 404：诊断为「不可达」并提示改 --health 或 --health none', { skip }, async () => {
  const app = {
    'package.json': { name: 'h404-app', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'src/server.mjs': `import http from 'node:http';
const PORT = Number(process.env.PORT || 6300);
http.createServer((req, res) => {
  if (req.url === '/ready') return res.end('ok');
  res.writeHead(404).end();
}).listen(PORT, () => console.log('up'));
`,
  };
  const root = await project(app);
  const tag = `tc-robust-404-${process.pid}:1`;
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--health', '/nope', '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(result.code, 3, result.out);
    const report = parseJson(result.stdout);
    assert.equal(report.failedAt, 'smoke');
    assert.equal(report.smoke?.ok, false);
    assert.ok(report.nextSteps.some((step) => /--health/.test(step)), '要提示改 --health');
    assert.ok(report.nextSteps.some((step) => /--health none|TCP/.test(step)), '要提示可以改用 TCP 探活');
    // 容器还在运行（不是退出），状态应为 running
    assert.equal(report.containerState?.status, 'running');
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('--skip-smoke：显式跳过探活仍继续，报告里标明不保证可访问', { skip }, async () => {
  const root = await project(ENV_APP);
  const tag = `tc-robust-skip-${process.pid}:1`;
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--skip-smoke', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(result.code, 0, result.out);
    const report = parseJson(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.smokeSkipped, true);
    const step = report.steps.find((item) => item.name === '冒烟检查');
    assert.equal(step.status, 'skip');
    assert.match(step.detail, /不代表服务可访问/);
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('中断（SIGINT）：退出码 130、清理容器与临时上下文、abortBuild 幂等', { skip }, async () => {
  // 用一个慢构建（sleep）保证中断发生在构建过程中
  const app = {
    'package.json': { name: 'slow-app', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'src/server.mjs': `console.log('hi')`,
    Dockerfile: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN sleep 30\nCMD ["node","src/server.mjs"]\n',
  };
  const root = await project(app);
  const tag = `tc-robust-int-${process.pid}:1`;
  const child = spawn(process.execPath, [CLI, 'build', root, '--yes', '--no-cache', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64'], {
    cwd: TOOLCHAIN,
    env: { ...process.env, ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NODE_TEST_')).map(([key, value]) => [key, value])) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  try {
    // 等构建真正开始
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('构建没在 90s 内开始')), 90000);
      const check = () => {
        if (/docker build|构建完成|开始构建/.test(output)) { clearTimeout(timer); resolve(); }
        else setTimeout(check, 200);
      };
      check();
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGINT');
    });
    assert.equal(exitCode, 130, `SIGINT 后应退出 130，实际 ${exitCode}\n${output}`);
    assert.match(output, /已中断|中断/, '要告诉用户已中断');
    assert.match(output, /清理|已清理/, '要说清在做清理');
    // 没有残留的冒烟容器
    const leftover = await new Promise((resolve) => execFile('docker', ['ps', '-aq', '--filter', `name=tc-smoke-${tag.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '').slice(0, 24)}-`], (error, stdout) => resolve(String(stdout).trim())));
    assert.equal(leftover, '', '中断后不能留下冒烟容器');
    // abortBuild 幂等
    await abortBuild();
    await abortBuild();
    assert.deepEqual(activeResources(), { container: null, cleanup: null, child: null, controller: null, testImage: null });
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('--dry-run --json 与构建 --json 契约一致：stdout 只有 JSON', { skip }, async () => {
  const root = await project(ENV_APP);
  try {
    const plan = await runCli(['build', root, '--dry-run', '--json']);
    assert.equal(plan.code, 0, plan.out);
    const parsed = parseJson(plan.stdout);
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.items) && Array.isArray(parsed.toConfirm) && Array.isArray(parsed.missing));
    assert.match(plan.stderr, /打镜像需要这些信息/, '人读信息走 stderr');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('构建失败：人读输出贴构建日志 + 下一步；--json 给 failedAt=build 与 buildLogTail', { skip }, async () => {
  const app = {
    'package.json': { name: 'badbuild', version: '1.0.0', scripts: { start: 'node src/server.js' } },
    'src/server.js': "console.log('never reached')",
    Dockerfile: 'FROM node:22-alpine\nRUN echo "boom-build-error" && exit 1\n',
  };
  const root = await project(app);
  const tag = `tc-robust-badbuild-${process.pid}:1`;
  try {
    // 人读模式
    const human = await runCli(['build', root, '--yes', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(human.code, 3, human.out);
    assert.match(human.out, /构建日志（最后几行）/, '构建失败要贴构建日志');
    assert.match(human.out, /boom-build-error/, '日志内容要可见');
    assert.match(human.out, /下一步：/);
    // JSON 模式
    const json = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--platform', process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64']);
    assert.equal(json.code, 3, json.out);
    const report = parseJson(json.stdout);
    assert.equal(report.failedAt, 'build');
    assert.match(report.buildLogTail || '', /boom-build-error/);
    assert.ok(report.nextSteps.some((step) => /--base|--install|--compile/.test(step)));
  } finally {
    await new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
