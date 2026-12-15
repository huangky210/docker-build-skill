// 交互与协议测试：健康候选/关键字段覆盖、--json 协议、Web 上传、交互式流程。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { cmdBuild } from '../skills/docker-build/src/imagebuild/cli.mjs';
import { startBuildServer, _internals } from '../skills/docker-build/src/imagebuild/web.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOLCHAIN, 'bin', 'toolchain.mjs');

const dockerReady = () => new Promise((resolve) => execFile('docker', ['info'], { timeout: 20000 }, (error) => resolve(!error)));
const skip = (await dockerReady()) ? false : 'Docker 不可用';
const HOST_PLATFORM = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';

async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'interact-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}
function runCli(args, { timeout = 300000 } = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
  return new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { cwd: TOOLCHAIN, env, timeout, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, out: `${stdout}${stderr}` })));
}
const rmi = (tag) => new Promise((resolve) => execFile('docker', ['rmi', '-f', tag], { timeout: 60000 }, () => resolve()));

/** 多健康候选的 Node 应用（/health 与 /api/health 都在源码里）。 */
const MULTI_HEALTH = {
  'package.json': { name: 'multi-health', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
  'src/server.mjs': `import http from 'node:http';
const PORT = 6901;
const routes = ['/health', '/api/health'];
http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/api/health') { res.writeHead(200); return res.end('ok'); }
  res.writeHead(404).end();
}).listen(PORT, () => console.log(routes.join(',')));
`,
};

// ── 计划契约：健康候选 + 可覆盖关键字段 ──

test('计划契约：--dry-run --json 与 Web /api/plan 都暴露 healthCandidates 与 overridable 关键字段', async () => {
  const root = await project(MULTI_HEALTH);
  const started = await startBuildServer({ port: 0 });
  try {
    const cli = await runCli(['build', root, '--dry-run', '--json']);
    assert.equal(cli.code, 0, cli.out);
    const cliJson = JSON.parse(cli.stdout.slice(cli.stdout.indexOf('{'), cli.stdout.lastIndexOf('}') + 1));
    const web = await (await fetch(`${started.url}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: root }),
    })).json();
    for (const [name, plan] of [['CLI', cliJson], ['Web', web.plan]]) {
      assert.ok(Array.isArray(plan.healthCandidates), `${name} 缺 healthCandidates`);
      assert.deepEqual(plan.healthCandidates.map((item) => item.path).sort(), ['/api/health', '/health'], `${name} 候选不完整`);
      assert.equal(plan.healthCandidates[0].path, '/health', `${name} 推荐值应排第一`);
      for (const key of ['baseImage', 'startCommand', 'port', 'healthPath', 'platform', 'tag']) {
        const item = plan.items.find((entry) => entry.key === key);
        assert.equal(item.overridable, true, `${name}：${key} 应标记可覆盖`);
      }
    }
    // 人读计划里也能看到候选
    const human = await runCli(['build', root, '--dry-run']);
    assert.match(human.out, /候选：1\) \/health/);
    assert.match(human.out, /2\) \/api\/health/);
    assert.match(human.out, /关键字段可用参数覆盖/);
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('健康候选可选择：--health 选候选 / none 清空 / 空串清空（buildPlan）', async () => {
  const root = await project(MULTI_HEALTH);
  try {
    const scan = await scanSource(root);
    assert.deepEqual(scan.healthCandidates.map((item) => item.path), ['/health', '/api/health']);

    const picked = buildPlan({ scan, overrides: { healthPath: '/api/health' }, sourceLabel: root });
    assert.equal(picked.value('healthPath'), '/api/health');
    assert.equal(picked.items.find((item) => item.key === 'healthPath').source, '命令行指定');

    const none = buildPlan({ scan, overrides: { healthPath: 'none' }, sourceLabel: root });
    assert.equal(none.value('healthPath'), null, 'none 应清空健康路径');

    const cleared = buildPlan({ scan, overrides: { healthPath: '' }, sourceLabel: root });
    assert.equal(cleared.value('healthPath'), null, '空串应表示改用 TCP 探活');
    assert.equal(cleared.items.find((item) => item.key === 'healthPath').status, 'skip', '清空后按 skip 展示，实际用 TCP 探活');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 机器协议：--json 失败时 stdout 仍可解析 ──

test('--json 协议：缺必填 → stdout JSON NEED_INPUT + 退出码 2；路径错误 → stdout JSON + 退出码 1', async () => {
  const root = await project({ 'package.json': { name: 'no-start', version: '1.0.0' } });
  try {
    const need = await runCli(['build', root, '--yes', '--json']);
    assert.equal(need.code, 2, need.out);
    const needJson = JSON.parse(need.stdout);
    assert.equal(needJson.ok, false);
    assert.equal(needJson.error, 'NEED_INPUT');
    assert.deepEqual(needJson.missing, ['startCommand']);
    assert.ok(needJson.blockers.some((line) => /启动命令/.test(line)), 'blockers 要写清缺什么');

    const bad = await runCli(['build', '/definitely/not/here', '--yes', '--json']);
    assert.equal(bad.code, 1, bad.out);
    const badJson = JSON.parse(bad.stdout);
    assert.equal(badJson.ok, false);
    assert.match(badJson.error, /路径不存在/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('运行时 env 文件：--runtime-env-file 不与 Node 内置选项冲突，缺失时给统一错误', async () => {
  const root = await project(MULTI_HEALTH);
  try {
    const missing = await runCli(['build', root, '--yes', '--json', '--runtime-env-file', '/definitely/not.env']);
    assert.equal(missing.code, 1, missing.out);
    const json = JSON.parse(missing.stdout);
    assert.match(json.error, /env 文件不存在或不是文件/);
    assert.doesNotMatch(missing.stderr, /node: .*not found/, '不应是 Node 自己的报错');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('关键字段命令行覆盖：--base/--start/--port/--health/--platform/--tag 都进计划；非法平台被拒绝', async () => {
  const root = await project(MULTI_HEALTH);
  try {
    const result = await runCli([
      'build', root, '--dry-run', '--json',
      '--base', 'node:22-bookworm', '--start', 'node src/server.mjs', '--port', '6901',
      '--health', '/api/health', '--platform', HOST_PLATFORM, '--tag', 'override-demo:9',
    ]);
    assert.equal(result.code, 0, result.out);
    const plan = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'), result.stdout.lastIndexOf('}') + 1));
    const get = (key) => plan.items.find((item) => item.key === key);
    assert.equal(get('baseImage').value, 'node:22-bookworm');
    assert.equal(get('startCommand').value, 'node src/server.mjs');
    assert.equal(get('port').value, 6901);
    assert.equal(get('healthPath').value, '/api/health');
    assert.equal(get('platform').value, HOST_PLATFORM);
    assert.equal(get('tag').value, 'override-demo:9');
    for (const key of ['baseImage', 'startCommand', 'port', 'healthPath', 'platform', 'tag']) {
      assert.equal(get(key).source, '命令行指定', `${key} 应标记为命令行指定`);
      assert.equal(get(key).status, 'ok');
    }
    // --health none 表示用 TCP 探活
    const tcp = await runCli(['build', root, '--dry-run', '--json', '--health', 'none']);
    const tcpPlan = JSON.parse(tcp.stdout.slice(tcp.stdout.indexOf('{'), tcp.stdout.lastIndexOf('}') + 1));
    assert.equal(tcpPlan.items.find((item) => item.key === 'healthPath').value, null);
    // 非法平台被校验拦住（退出码 2，stdout 仍是 JSON）
    const bad = await runCli(['build', root, '--yes', '--json', '--platform', 'windows/amd64']);
    assert.equal(bad.code, 2, bad.out);
    const badJson = JSON.parse(bad.stdout);
    assert.equal(badJson.error, 'NEED_INPUT');
    assert.ok(badJson.blockers.some((line) => /目标平台/.test(line)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── Web 上传压缩包 ──

test('Web 上传：multipart 上传压缩包 → 扫描 → 构建（浏览器上传路径）', { skip }, async () => {
  const root = await project(MULTI_HEALTH);
  const archiveDir = await mkdtemp(path.join(tmpdir(), 'interact-arch-'));
  const archive = path.join(archiveDir, 'multi.tar.gz');
  await new Promise((resolve, reject) => execFile('tar', ['-czf', archive, '-C', root, '.'], (error) => (error ? reject(error) : resolve())));
  const started = await startBuildServer({ port: 0 });
  const tag = `tc-int-upload-${process.pid}:1`;
  try {
    const bytes = await import('node:fs/promises').then((m) => m.readFile(archive));
    // 1) 不支持的类型被拒
    const badForm = new FormData();
    badForm.append('file', new Blob(['hello']), 'notes.txt');
    const bad = await fetch(`${started.url}/api/upload`, { method: 'POST', body: badForm });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /只支持压缩包/);

    // 2) 正常上传
    const form = new FormData();
    form.append('file', new Blob([bytes]), 'multi.tar.gz');
    const upload = await fetch(`${started.url}/api/upload`, { method: 'POST', body: form });
    assert.equal(upload.status, 200);
    const meta = await upload.json();
    assert.equal(meta.ok, true);
    assert.equal(meta.name, 'multi.tar.gz');
    assert.ok(meta.path.includes('tc-web-upload-'));

    // 3) 用上传后的路径扫描
    const plan = await (await fetch(`${started.url}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: meta.path }),
    })).json();
    assert.equal(plan.ok, true);
    assert.equal(plan.plan.stack, 'node');
    assert.equal(plan.plan.healthCandidates.length, 2);

    // 4) 用上传后的路径构建 + 冒烟
    const buildRes = await fetch(`${started.url}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: meta.path, overrides: { tag, platform: HOST_PLATFORM, healthPath: '/api/health' } }),
    });
    assert.equal(buildRes.status, 202);
    const { jobId } = await buildRes.json();
    const deadline = Date.now() + 180000;
    let job = null;
    while (Date.now() < deadline) {
      job = await (await fetch(`${started.url}/api/jobs/${jobId}`)).json();
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(job.status, 'done', JSON.stringify(job.report));
    assert.equal(job.report.ok, true);
    assert.equal(job.report.smoke.target, '/api/health', '覆盖健康候选应生效');
    assert.equal(job.report.image, tag);
  } finally {
    await _internals.cleanupUploads({ all: true });
    await new Promise((resolve) => started.server.close(resolve));
    await rmi(tag);
    await rm(root, { recursive: true, force: true });
    await rm(archiveDir, { recursive: true, force: true });
  }
});

test('Web 页面具备上传与关键字段编辑入口（静态检查）', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(path.join(TOOLCHAIN, 'skills', 'docker-build', 'web-build', 'index.html'), 'utf8');
  const app = await readFile(path.join(TOOLCHAIN, 'skills', 'docker-build', 'web-build', 'app.js'), 'utf8');
  assert.match(html, /id="upload"/, '页面缺上传控件');
  assert.match(html, /accept="\.zip,\.tar,\.gz,\.tgz,\.bz2,\.xz"/);
  assert.match(app, /\/api\/upload/, '页面没接上传接口');
  assert.match(app, /data-hp=/, '页面缺健康候选快捷按钮');
  assert.match(app, /health-candidates/, '页面缺健康候选 datalist');
  assert.match(app, /item\.overridable/, '页面未把关键字段标为可编辑');
});

test('TCP 探活（--health none）：容器内真的在监听端口才算通过', { skip }, async () => {
  const root = await project({
    'package.json': { name: 'tcp-only', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'src/server.mjs': `import http from 'node:http';
const PORT = 6903;
http.createServer((req, res) => { res.writeHead(404); res.end('no health route'); }).listen(PORT, () => console.log('listening'));
`,
  });
  const tag = `tc-int-tcp-${process.pid}:1`;
  try {
    const result = await runCli(['build', root, '--yes', '--json', '--tag', tag, '--platform', HOST_PLATFORM, '--health', 'none']);
    assert.equal(result.code, 0, result.out);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'), result.stdout.lastIndexOf('}') + 1));
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.smoke.ok, true);
    assert.equal(report.smoke.target, 'tcp:6903');
    assert.match(report.smoke.detail, /HTTP ok|TCP 端口可达/, 'TCP 探活要确认端口在监听');
  } finally {
    await rmi(tag);
    await rm(root, { recursive: true, force: true });
  }
});

// ── 交互式 CLI（伪 TTY：PassThrough 注入答案） ──

/** 用伪 TTY 的 stdin/stdout 跑一次交互式 cmdBuild。 */
async function runInteractive(input, answers, options = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const stdout = new PassThrough();
  stdout.isTTY = false;
  let out = '';
  stdout.on('data', (chunk) => { out += chunk; });
  const stderr = new PassThrough();
  stderr.isTTY = false;
  let err = '';
  stderr.on('data', (chunk) => { err += chunk; });
  // readline 的每个问题都会把提示写到 output；提示以 `] ` / `> ` / `：` 结尾。
  // 收到提示后再喂下一个答案（一次性预写会被 readline 提前吃掉，导致后面的问题等不到输入）。
  const pending = answers.slice();
  let consumed = 0;
  stdout.on('data', (chunk) => {
    // 注意不能带 \s*：像「容器日志：\n」这种普通日志行也会以「：」结尾，不能当成提示
    if (!(/(?:> |\] |：)$/.test(out.slice(-80)) && out.length > consumed)) return;
    consumed = out.length;
    // 答案用完后又出现提示：说明走了预期之外的交互分支（例如构建因网络失败）。自动选「结束」，
    // 让 cmdBuild 尽快返回、断言把实际问题带出来，而不是永久等待输入。
    stdin.write(`${pending.length ? pending.shift() : '3'}\n`);
  });
  const result = await cmdBuild({ input, options, io: { stdin, stdout, stderr } });
  return { result, out, err };
}

test('交互式：显示自动推断与候选、覆盖关键字段（健康候选/镜像名/平台/端口/基础镜像）并构建成功', { skip }, async () => {
  const root = await project(MULTI_HEALTH);
  const tag = `tc-int-override-${process.pid}:custom`;
  try {
    // 提示顺序：基础镜像、启动命令、端口、健康检查、目标平台、镜像名（stackLabel 是 ok，不再重复问）
    const answers = [
      '',            // 基础镜像：接受自动推断（node:22-alpine）
      '',            // 启动命令：接受
      '',            // 端口：接受 6901
      '2',           // 健康检查：选候选 2 = /api/health
      HOST_PLATFORM, // 目标平台：覆盖为宿主架构
      tag,           // 镜像名：覆盖
    ];
    const { result, out } = await runInteractive(root, answers);
    assert.match(out, /可覆盖/);
    assert.match(out, /候选：1\) \/health/);
    assert.match(out, /自动识别/);
    assert.equal(result.built, true);
    assert.equal(result.report.ok, true, out);
    assert.equal(result.report.tag, tag, '镜像名覆盖应生效');
    assert.equal(result.report.smoke.target, '/api/health', '健康候选选择应生效');
    assert.equal(result.plan.value('healthPath'), '/api/health');
    assert.equal(result.plan.value('platform'), HOST_PLATFORM);
  } finally {
    await rmi(tag);
    await rm(root, { recursive: true, force: true });
  }
});

test('交互式：选择逐项修改其它字段（语言多选/前端依赖/环境变量/测试命令）并构建', { skip }, async () => {
  const root = await project({
    'package.json': { name: 'full-edit', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'src/server.mjs': "import http from 'node:http'; const PORT = 6914; http.createServer((q,s)=>{ if(q.url==='/health') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT);\n",
  });
  const tag = `tc-int-fulledit-${process.pid}:1`;
  try {
    // 第一轮：基础镜像、启动命令、端口、健康检查、目标平台、镜像名（全部回车保留）
    // 第二轮 y 后逐项：源码、语言、扫描覆盖、装依赖、前端依赖、后端依赖包、Python 依赖、系统依赖、
    //               运行时环境变量、后端依赖核查、编译、测试命令（按 FIELDS 顺序）
    const answers = [
      '', '', '', '', HOST_PLATFORM, tag, // 关键字段
      'y',                                 // 逐项修改其它字段
      '',                                  // 源码
      'Node.js + Python',                  // 语言：多语言
      '',                                  // 扫描覆盖
      '',                                  // 装依赖
      'react, vite, lucide-react',         // 前端依赖
      '',                                  // 后端依赖包
      '',                                  // Python 依赖（保持扫描值）
      '',                                  // 系统依赖（保持扫描值）
      'API_KEY, SECRET_TOKEN',             // 运行时环境变量
      '',                                  // 后端依赖核查
      '',                                  // 编译
      'node --version',                    // 测试命令（运行时真实执行）
    ];
    const { result, out } = await runInteractive(root, answers);
    assert.match(out, /还要逐项查看\/修改其它/);
    assert.match(out, /逐项修改其余字段/);
    assert.equal(result.report.ok, true, out);
    assert.equal(result.plan.value('stackLabel'), 'Node.js + Python');
    assert.deepEqual(result.plan.value('frontendDeps'), ['react', 'vite', 'lucide-react']);
    assert.deepEqual(result.plan.value('envNames'), ['API_KEY', 'SECRET_TOKEN']);
    assert.equal(result.plan.value('testCommand'), 'node --version');
    assert.ok(result.report.steps.some((step) => step.name === '运行测试' && step.status === 'ok'));
    assert.equal(result.report.tag, tag);
  } finally {
    await rmi(tag);
    await rm(root, { recursive: true, force: true });
  }
});

test('交互式失败决策：忽略探活后真正继续跑测试（不再把失败改成通过）', { skip }, async () => {
  const root = await project({
    'package.json': { name: 'crash-interactive', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs', test: 'node -e "console.log(\'tests ok\')"' } },
    'src/server.mjs': "console.error('以下环境变量必须填写：APP_KEY'); process.exit(1);",
  });
  const tag = `tc-int-skipsmoke-${process.pid}:1`;
  try {
    // 顺序：基础镜像、启动命令、端口、健康检查（留空→TCP）、目标平台、镜像名、测试命令；
    // 之后问「还要逐项修改其它字段吗」→ n；失败后菜单选 2
    const answers = ['', '', '', '', HOST_PLATFORM, tag, '', 'n', '2'];
    const { result, out } = await runInteractive(root, answers);
    assert.match(out, /忽略探活、继续跑测试/);
    assert.equal(result.report.ok, true, out);
    assert.equal(result.report.smokeSkipped, true);
    assert.equal(result.report.test?.code, 0, '跳过探活后测试应真的执行并通过');
    assert.ok(result.report.steps.some((step) => step.name === '冒烟检查' && step.status === 'skip'));
    assert.ok(result.report.steps.some((step) => step.name === '运行测试' && step.status === 'ok'), '应出现测试步骤');
  } finally {
    await rmi(tag);
    await rm(root, { recursive: true, force: true });
  }
});

test('交互式失败决策：缺环境变量时给 env 文件重试冒烟', { skip }, async () => {
  const root = await project({
    'package.json': { name: 'env-interactive', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
    'src/server.mjs': `import http from 'node:http';
if (!process.env.APP_KEY) { console.error('以下环境变量必须填写：APP_KEY'); process.exit(1); }
http.createServer((q, s) => s.end('ok')).listen(Number(process.env.PORT || 6902));
`,
    'smoke.env': 'APP_KEY=secret\n',
  });
  const tag = `tc-int-env-${process.pid}:1`;
  const envFile = path.join(root, 'smoke.env');
  try {
    // 顺序：基础镜像、启动命令、端口、健康检查（留空→TCP）、目标平台、镜像名；之后 n 跳过全字段编辑；失败后选 1 给 env 文件
    const answers = ['', '', '', '', HOST_PLATFORM, tag, 'n', '1', envFile];
    const { result, out } = await runInteractive(root, answers);
    assert.match(out, /需要运行环境变量/);
    assert.equal(result.report.ok, true, out);
    assert.equal(result.report.smoke.ok, true);
    assert.equal(result.plan.value('tag'), tag);
  } finally {
    await rmi(tag);
    await rm(root, { recursive: true, force: true });
  }
});
