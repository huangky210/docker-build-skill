// 字段分组 + 依赖覆盖核查。
//   - 分组只改组织与顺序，字段名与取值不变；
//   - 后端依赖（Python/系统包等）必须被扫到；没有时要明确写「已核查，无后端依赖」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, renderPlan, FIELDS, GROUPS } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { startBuildServer } from '../skills/docker-build/src/imagebuild/web.mjs';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(TOOLCHAIN, 'bin', 'toolchain.mjs');

function runCli(args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
  return new Promise((resolve) => execFile(process.execPath, [CLI, ...args], { cwd: TOOLCHAIN, env, timeout: 300000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, out: `${stdout}${stderr}` })));
}

async function project(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'grp-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}

const NODE_APP = {
  'package.json': { name: 'pure-node', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs' } },
  'src/server.mjs': "import http from 'node:http'; const PORT = process.env.PORT || 6100; http.createServer((q,s)=>{ if(q.url==='/health') s.end('ok'); else s.writeHead(404).end(); }).listen(PORT);\n",
};

// ── 分组 ──

test('分组：字段只增 group 标记，字段名与取值不变；至少包含「依赖环境」「平台」模块', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    const plan = buildPlan({ scan, overrides: {}, sourceLabel: root });

    // 原有字段名一个不多一个不少（新增的依赖相关字段除外）
    const baseKeys = ['source', 'stackLabel', 'installCommand', 'baseImage', 'buildCommand', 'startCommand', 'port', 'healthPath', 'testCommand', 'envNames', 'platform', 'tag'];
    for (const key of baseKeys) {
      const item = plan.items.find((entry) => entry.key === key);
      assert.ok(item, `字段 ${key} 不应因分组而消失`);
      assert.ok(item.group, `字段 ${key} 必须有 group`);
      assert.ok(item.groupLabel, `字段 ${key} 必须有 groupLabel`);
    }
    // 取值保持不变：端口来自源码、健康检查来自源码
    assert.equal(plan.items.find((i) => i.key === 'port').value, 6100);
    assert.equal(plan.items.find((i) => i.key === 'healthPath').value, '/health');

    // 分组模块：至少要有「依赖环境」「平台」
    const labels = GROUPS.map((group) => group.label);
    assert.ok(labels.includes('依赖环境'), '缺少「依赖环境」模块');
    assert.ok(labels.some((label) => label.includes('平台')), '缺少「平台」模块');
    for (const group of ['构建参数', '端口与网络', '健康检查']) {
      assert.ok(labels.includes(group), `缺少「${group}」模块`);
    }
    // 每个字段都属于某个分组，且分组里顺序与 FIELDS 一致
    const groupedKeys = plan.groups.flatMap((group) => group.items.map((item) => item.key));
    assert.deepEqual([...groupedKeys].sort(), plan.items.map((item) => item.key).sort(), '分组必须覆盖全部字段且不重复');
    assert.equal(groupedKeys.length, new Set(groupedKeys).size, '不能有字段重复出现在多个分组');
    // 依赖环境包含装依赖 + 运行时环境变量 + 后端依赖核查
    const deps = plan.groups.find((group) => group.label === '依赖环境');
    for (const key of ['installCommand', 'envNames', 'pythonPackages', 'systemPackages', 'backendDeps']) {
      assert.ok(deps.items.some((item) => item.key === key), `依赖环境缺字段 ${key}`);
    }
    // 端口与健康检查各自成组
    assert.deepEqual(plan.groups.find((group) => group.label === '端口与网络').items.map((i) => i.key), ['port']);
    assert.deepEqual(plan.groups.find((group) => group.label === '健康检查').items.map((i) => i.key), ['healthPath']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('分组展示：CLI、plan JSON、Web API 三处结构一致', async () => {
  const root = await project(NODE_APP);
  const started = await startBuildServer({ port: 0 });
  try {
    // CLI --json
    const cliResult = await runCli(['build', root, '--dry-run', '--json']);
    assert.equal(cliResult.code, 0, cliResult.out);
    const cliJson = JSON.parse(cliResult.stdout.slice(cliResult.stdout.indexOf('{'), cliResult.stdout.lastIndexOf('}') + 1));
    // Web API
    const webJson = await (await fetch(`${started.url}/api/plan`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: root }),
    })).json();
    for (const [name, data] of [['CLI', cliJson], ['Web', webJson.plan]]) {
      assert.ok(Array.isArray(data.groups), `${name} 缺少 groups`);
      const deps = data.groups.find((group) => group.label === '依赖环境');
      assert.ok(deps, `${name} 的分组里没有「依赖环境」`);
      assert.ok(deps.items.includes('backendDeps'), `${name} 的依赖环境缺 backendDeps`);
      assert.ok(data.groups.some((group) => group.label.includes('平台')), `${name} 缺少平台分组`);
      // 每个 item 都带 group / groupLabel
      for (const item of data.items) {
        assert.ok(item.group, `${name} 字段 ${item.key} 缺 group`);
        assert.ok(item.groupLabel, `${name} 字段 ${item.key} 缺 groupLabel`);
      }
      // 分组里的 key 都能在 items 找到
      const keys = new Set(data.items.map((item) => item.key));
      for (const group of data.groups) for (const key of group.items) assert.ok(keys.has(key), `${name} 分组引用了不存在的字段 ${key}`);
    }
    // CLI 人读输出按分组标题展示
    const human = await runCli(['build', root, '--dry-run']);
    for (const title of ['【源码与运行时】', '【依赖环境】', '【构建参数】', '【端口与网络】', '【健康检查】', '【平台与镜像】', '【验证】']) {
      assert.ok(human.out.includes(title), `CLI 输出缺少分组标题 ${title}`);
    }
  } finally {
    await new Promise((resolve) => started.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('renderPlan 按分组顺序输出，组内字段顺序与 FIELDS 一致', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    const plan = buildPlan({ scan, overrides: {}, sourceLabel: root });
    const text = renderPlan(plan);
    let cursor = -1;
    for (const group of plan.groups) {
      const at = text.indexOf(`【${group.label}】`);
      assert.ok(at > cursor, `分组「${group.label}」顺序不对`);
      cursor = at;
      for (const item of group.items) {
        assert.ok(text.includes(item.label), `计划渲染缺少字段标签 ${item.label}`);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 依赖覆盖核查 ──

test('纯 Node 项目：明确标注「已核查，无后端依赖」', async () => {
  const root = await project(NODE_APP);
  try {
    const scan = await scanSource(root);
    assert.match(scan.facts.backendDeps.value, /^已核查，无后端依赖/);
    assert.deepEqual(scan.facts.pythonPackages.value, null, '没有 Python 依赖应为空');
    const plan = buildPlan({ scan, overrides: {}, sourceLabel: root });
    const item = plan.items.find((entry) => entry.key === 'backendDeps');
    assert.match(item.value, /^已核查，无后端依赖/);
    assert.equal(item.status, 'ok', '核查结论应算已确定');
    assert.match(renderPlan(plan), /已核查，无后端依赖/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('后端依赖：子目录里的 requirements.txt 与 Dockerfile 系统包都能扫到', async () => {
  const root = await project({
    ...NODE_APP,
    'vendor/py-service/requirements.txt': 'fastapi>=0.110  # web\nuvicorn[standard]>=0.29\nnumpy>=1.24\n-r other.txt\n# 注释行\n',
    Dockerfile: 'FROM node:22-bookworm\nRUN apt-get -o Acquire::Retries=5 update && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \\\n    python3 python3-pip ffmpeg \\\n    && rm -rf /var/lib/apt/lists/*\nCMD ["npm","start"]\n',
  });
  try {
    const scan = await scanSource(root);
    assert.deepEqual(scan.facts.pythonPackages.value.sort(), ['fastapi', 'numpy', 'uvicorn']);
    assert.match(scan.facts.pythonPackages.source, /vendor\/py-service\/requirements\.txt/);
    assert.deepEqual(scan.facts.systemPackages.value.sort(), ['ffmpeg', 'python3', 'python3-pip']);
    assert.match(scan.facts.systemPackages.source, /apt|apk|yum/);
    assert.match(scan.facts.backendDeps.value, /已核查：存在后端依赖/);
    assert.match(scan.facts.backendDeps.value, /Python 3 个包/);

    const plan = buildPlan({ scan, overrides: {}, sourceLabel: root });
    const deps = plan.groups.find((group) => group.label === '依赖环境');
    assert.ok(deps.items.some((item) => item.key === 'pythonPackages' && item.value.length === 3));
    assert.ok(deps.items.some((item) => item.key === 'systemPackages' && item.value.length === 3));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('后端依赖：没有 requirements 时从 Dockerfile 的 pip install 兜底', async () => {
  const root = await project({
    ...NODE_APP,
    Dockerfile: 'FROM node:22-bookworm\nRUN pip install --no-cache-dir requests==2.32.0 flask\nCMD ["npm","start"]\n',
  });
  try {
    const scan = await scanSource(root);
    assert.deepEqual(scan.facts.pythonPackages.value.sort(), ['flask', 'requests']);
    assert.match(scan.facts.pythonPackages.source, /Dockerfile 的 pip install/);
    assert.match(scan.facts.backendDeps.value, /Python 2 个包/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('后端依赖：Go / Java 等其他生态也能认出并写入核查结论', async () => {
  const root = await project({ ...NODE_APP, 'go.mod': 'module demo\ngo 1.22\n' });
  try {
    const scan = await scanSource(root);
    assert.match(scan.facts.backendDeps.value, /Go.*go\.mod/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
