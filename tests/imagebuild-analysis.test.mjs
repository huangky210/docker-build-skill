// 扫描分析器（analyzeProject + scanSource）：覆盖报告、多生态识别、构建/端口/环境变量线索。
// 这组确保「扫描与分析的完整性」是可验证的，而不是只覆盖某个项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../skills/docker-build/src/imagebuild/analyze.mjs';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { startBuildServer } from '../skills/docker-build/src/imagebuild/web.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOLCHAIN, 'bin', 'toolchain.mjs');

async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'analysis-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}
function runCli(args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
  return new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { cwd: TOOLCHAIN, env, timeout: 300000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, out: `${stdout}${stderr}` })));
}

const NODE_APP = {
  'package.json': { name: 'full-demo', version: '2.0.0', type: 'module', scripts: { start: 'node src/server.mjs', build: 'node build.mjs' } },
  'src/server.mjs': "import http from 'node:http'; const PORT = process.env.PORT || 6200; http.createServer((q,s)=>{ if(q.url==='/health') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT);\n",
};

test('盘点与覆盖报告：扫了多少、识别了什么、跳过了什么，都写在 coverage 里', async () => {
  const root = await project({
    ...NODE_APP,
    'node_modules/left-pad/index.js': 'module.exports = 1;',
    '.env.example': 'DB_URL=postgres://example\nSMTP_HOST=smtp.example\n',
  });
  try {
    const analysis = await analyzeProject(root);
    assert.ok(analysis.coverage.scannedFiles >= 3, '应统计扫描到的文件数（不含 node_modules）');
    assert.ok(analysis.coverage.byKind.source >= 1);
    assert.ok(analysis.coverage.languages.some((item) => item.language === 'node'));
    assert.ok(analysis.coverage.ecosystems.some((item) => item.id === 'node'));
    assert.deepEqual(analysis.coverage.unparsed, [], '纯 Node 项目不应有未解析项');
    assert.ok(analysis.coverage.limitations.some((line) => /node_modules/.test(line)), '要说明跳过了依赖目录');
    assert.ok(analysis.files.skipped.node_modules >= 1, '被跳过的目录要计数');

    // 覆盖摘要进入 plan 字段，可见可核查
    const scan = await scanSource(root);
    const plan = buildPlan({ scan, overrides: {}, sourceLabel: root });
    const coverageItem = plan.items.find((item) => item.key === 'scanCoverage');
    assert.ok(coverageItem, 'plan 缺 scanCoverage 字段');
    assert.equal(coverageItem.status, 'ok');
    assert.match(coverageItem.value, /已扫描 \d+ 个文件/);
    assert.match(coverageItem.value, /无未解析项/);
    assert.ok(plan.coverage, 'plan 应带 coverage 明细');
    assert.equal(plan.coverage.unparsed.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('monorepo：根目录 Node + 子目录 Python 后端，两边都能识别', async () => {
  const root = await project({
    ...NODE_APP,
    'services/api/requirements.txt': 'fastapi>=0.110\nuvicorn>=0.29\npydantic>=2.0\n',
    'services/api/app.py': "import os\nimport fastapi\nDB = os.getenv('DATABASE_URL')\nredis = os.environ['REDIS_URL']\n",
    'services/worker/requirements.txt': 'celery>=5.3\nredis>=5.0\n',
  });
  try {
    const scan = await scanSource(root);
    // 主栈仍是根目录的 Node
    assert.equal(scan.stack, 'node');
    const py = scan.facts.pythonPackages.value;
    for (const pkg of ['fastapi', 'uvicorn', 'pydantic', 'celery', 'redis']) assert.ok(py.includes(pkg), `漏了 Python 包 ${pkg}`);
    assert.match(scan.facts.pythonPackages.source, /services\/api\/requirements\.txt/);
    assert.match(scan.facts.pythonPackages.source, /services\/worker\/requirements\.txt/);
    assert.match(scan.facts.backendDeps.value, /已核查：存在后端依赖/);
    assert.match(scan.facts.backendDeps.value, /Python 5 个包/);
    // 多语言的变量写法也能收集
    assert.ok(scan.facts.envNames.value.includes('DATABASE_URL'));
    assert.ok(scan.facts.envNames.value.includes('REDIS_URL'));
    // 覆盖报告列出两个生态
    const ecos = scan.analysis.coverage.ecosystems.map((item) => item.id).sort();
    assert.deepEqual(ecos, ['node', 'python']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Java 清单同时用于 Maven 自动构建和依赖分析', async () => {
  const root = await project({
    'pom.xml': '<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>',
    'src/main/java/App.java': 'public class App { public static void main(String[] a) {} }',
  });
  try {
    const scan = await scanSource(root);
    assert.equal(scan.stack, 'java');
    assert.match(scan.facts.baseImage.value, /maven:/);
    assert.match(scan.facts.buildCommand.value, /package/);
    assert.match(scan.facts.backendDeps.value, /Java/);
    assert.match(scan.facts.scanCoverage.value, /已扫描/);
    // 覆盖报告里 Java 被解析过（不是未解析）
    assert.ok(scan.analysis.coverage.ecosystems.some((item) => item.id === 'java' && item.parsed));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Dockerfile 线索：EXPOSE / HEALTHCHECK 路径 / CMD / apt 系统包 / ENV', async () => {
  const root = await project({
    Dockerfile: [
      'FROM node:22-bookworm AS build',
      'ENV NODE_ENV=production APP_SECRET=should-not-leak',
      'RUN apt-get update && apt-get install -y --no-install-recommends curl jq && rm -rf /var/lib/apt/lists/*',
      'WORKDIR /app',
      'COPY . .',
      'EXPOSE 7100',
      'HEALTHCHECK --interval=30s CMD curl -fsS http://127.0.0.1:7100/readyz || exit 1',
      'CMD ["sh", "-c", "node src/server.mjs"]',
    ].join('\n'),
    'src/server.mjs': 'console.log("x")',
  });
  try {
    const analysis = await analyzeProject(root);
    const df = analysis.dockerfiles[0];
    assert.deepEqual(df.expose, [7100]);
    assert.equal(df.healthcheck, '/readyz');
    assert.match(df.cmd, /node src\/server\.mjs/);
    assert.deepEqual(df.systemPackages.sort(), ['curl', 'jq']);

    const scan = await scanSource(root);
    assert.equal(scan.facts.port.value, 7100);
    assert.match(scan.facts.port.source, /EXPOSE/);
    assert.equal(scan.facts.healthPath.value, '/readyz');
    assert.match(scan.facts.healthPath.source, /Dockerfile/);
    // 只收变量名，不收值
    assert.ok(scan.facts.envNames.value.includes('APP_SECRET'));
    assert.ok(!scan.facts.envNames.value.some((name) => /should-not-leak/.test(name)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('compose 线索：端口映射、command、environment 变量名', async () => {
  const root = await project({
    'docker-compose.yml': [
      'services:',
      '  api:',
      '    build: .',
      '    command: node dist/server.js',
      '    ports:',
      '      - "9000:8080"',
      '    environment:',
      '      - JWT_SECRET=xyz',
      '      - REDIS_URL=redis://cache',
      '  cache:',
      '    image: redis:7',
      '    ports:',
      '      - "6379:6379"',
    ].join('\n'),
    'src/server.js': 'console.log("x")',
  });
  try {
    const analysis = await analyzeProject(root);
    assert.equal(analysis.compose.length, 1);
    assert.equal(analysis.compose[0].services.length, 2);
    const api = analysis.compose[0].services.find((item) => item.name === 'api');
    assert.deepEqual(api.ports, ['9000:8080']);
    assert.equal(api.command, 'node dist/server.js');
    assert.deepEqual(api.env.sort(), ['JWT_SECRET', 'REDIS_URL']);

    const scan = await scanSource(root);
    assert.equal(scan.facts.port.value, 8080, 'compose 端口映射取容器侧端口');
    assert.match(scan.facts.port.source, /compose/);
    assert.ok(scan.facts.envNames.value.includes('JWT_SECRET'));
    assert.ok(scan.facts.envNames.value.includes('REDIS_URL'));
    // 没有 package.json 时，启动命令可从 compose command 得到
    assert.match(scan.facts.startCommand.value, /node dist\/server\.js|npm run start|node src\/server\.js/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('环境变量覆盖：.env.example、Python os.getenv、Go os.Getenv、Java System.getenv', async () => {
  const root = await project({
    'package.json': { name: 'env-demo', version: '1.0.0', scripts: { start: 'node index.js' } },
    'index.js': 'const a = process.env.NODE_ONLY; console.log(a);',
    'py/main.py': "import os\nA = os.getenv('PY_KEY')\nB = os.environ['PY_OTHER']\n",
    'go/main.go': 'package main\nimport "os"\nfunc main(){ _ = os.Getenv("GO_KEY") }\n',
    'java/App.java': 'class App { String x = System.getenv("JAVA_KEY"); }',
    '.env.example': 'FROM_ENV_FILE=1\nSHARED_KEY=2\n',
    'README.md': '# demo',
  });
  try {
    const scan = await scanSource(root);
    for (const name of ['NODE_ONLY', 'PY_KEY', 'PY_OTHER', 'GO_KEY', 'JAVA_KEY', 'FROM_ENV_FILE', 'SHARED_KEY']) {
      assert.ok(scan.facts.envNames.value.includes(name), `漏了环境变量 ${name}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('分析结果对外可见：--dry-run --json 与 Web /api/plan 都带 coverage', async () => {
  const root = await project(NODE_APP);
  const started = await startBuildServer({ port: 0 });
  try {
    const cliResult = await runCli(['build', root, '--dry-run', '--json']);
    assert.equal(cliResult.code, 0, cliResult.out);
    const cliJson = JSON.parse(cliResult.stdout.slice(cliResult.stdout.indexOf('{'), cliResult.stdout.lastIndexOf('}') + 1));
    const webJson = await (await fetch(`${started.url}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: root }),
    })).json();
    for (const [name, data] of [['CLI', cliJson], ['Web', webJson.plan]]) {
      assert.ok(data.coverage, `${name} 缺 coverage`);
      assert.ok(data.coverage.scannedFiles >= 2, `${name} coverage 缺 scannedFiles`);
      assert.ok(data.coverage.byKind, `${name} coverage 缺 byKind`);
      assert.ok(data.coverage.languages.length > 0, `${name} coverage 缺 languages`);
      const item = data.items.find((entry) => entry.key === 'scanCoverage');
      assert.ok(item, `${name} 缺 scanCoverage 字段`);
      assert.match(item.value, /已扫描 \d+ 个文件/);
    }
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
