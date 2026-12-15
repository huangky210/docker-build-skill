// 可移植性：四宿主安装/跳过/卸载（独立 HOME）、四份内容逐字节一致、
// 四宿主使用自带工具链，删除原仓库后仍可使用，且不信任调用者工作目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(ROOT, 'skills', 'docker-build');
const INSTALLER = path.join(ROOT, 'bin', 'install-skill.mjs');
const HOSTS = ['.agents', '.claude', '.codex', '.gemini'];

function run(args, { env = {}, cwd = ROOT } = {}) {
  const clean = { ...process.env };
  delete clean.DOCKER_BUILD_TOOLCHAIN_HOME;
  delete clean.CONTRACT_TOOLCHAIN_HOME;
  Object.assign(clean, env);
  return new Promise((resolve) => execFile(process.execPath, args, { cwd, env: clean, timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, out: `${stdout}${stderr}` })));
}
async function makeHome(hosts = HOSTS) {
  const home = await mkdtemp(path.join(tmpdir(), 'db-skill-port-'));
  for (const host of hosts) await mkdir(path.join(home, host), { recursive: true });
  return home;
}
async function installed(home, host) {
  return path.join(home, host, 'skills', 'docker-build');
}

test('安装器：四宿主安装、只装指定宿主、跳过不存在的宿主、未知宿主报错、卸载', async () => {
  const home = await makeHome();
  try {
    // 只装 gemini
    const only = await run([INSTALLER, '--host', 'gemini'], { env: { HOME: home } });
    assert.equal(only.code, 0, only.out);
    assert.ok(existsSync(path.join(await installed(home, '.gemini'), 'SKILL.md')));
    assert.ok(!existsSync(await installed(home, '.claude')), '只装 gemini 时不应装到 claude');

    // 装到所有已存在宿主（--skill docker-build 兼容写法）
    const all = await run([INSTALLER, '--skill', 'docker-build'], { env: { HOME: home } });
    assert.equal(all.code, 0, all.out);
    for (const host of HOSTS) {
      const dir = await installed(home, host);
      for (const file of ['SKILL.md', 'references/stacks.md', 'references/failure-playbook.md', 'bin/tc', 'bin/tc.cmd', 'toolchain.json']) {
        assert.ok(existsSync(path.join(dir, file)), `${host} 缺 ${file}`);
      }
      const tc = await readFile(path.join(dir, 'bin', 'tc'), 'utf8');
      assert.match(tc, /^#!\/usr\/bin\/env node/, 'bin/tc 应为 Node 脚本');
      assert.ok(!/\/bin\/sh/.test(tc), 'bin/tc 不应依赖 /bin/sh');
      assert.match(tc, /docker-build/, '启动器应带 skill 名');
      assert.match(await readFile(path.join(dir, 'bin', 'tc.cmd'), 'utf8'), /node .*%~dp0tc/);
      const record = JSON.parse(await readFile(path.join(dir, 'toolchain.json'), 'utf8'));
      assert.equal(record.skill, 'docker-build');
      assert.equal(record.schema, 2);
      assert.equal(record.toolchain, undefined, '记录不依赖仓库绝对路径');
      for (const file of ['bin/toolchain.mjs', 'src/imagebuild/cli.mjs', 'src/lib/fs.mjs', 'web-build/index.html']) {
        assert.ok(record.managedFiles.includes(file));
      }
      for (const file of record.managedFiles) {
        assert.deepEqual(await readFile(path.join(dir, file)), await readFile(path.join(SKILL_DIR, file)), file);
      }
      // Windows 上 chmod 不生效（无 POSIX exec 位），只在 POSIX 平台断言
      if (process.platform !== 'win32') {
        const mode = (await stat(path.join(dir, 'bin', 'tc'))).mode;
        assert.ok((mode & 0o111) !== 0, 'bin/tc 应可执行');
      }
    }

    // 只保留部分宿主时，不存在的目录被跳过并说明
    const partial = await makeHome(['.gemini', '.codex']);
    try {
      const result = await run([INSTALLER], { env: { HOME: partial } });
      assert.equal(result.code, 0, result.out);
      assert.match(result.out, /跳过/);
      assert.ok(existsSync(path.join(await installed(partial, '.gemini'), 'SKILL.md')));
      assert.ok(!existsSync(path.join(partial, '.claude', 'skills', 'docker-build')));
    } finally {
      await rm(partial, { recursive: true, force: true });
    }

    // 未知宿主 / 没有任何宿主目录
    const bad = await run([INSTALLER, '--host', 'nope'], { env: { HOME: home } });
    assert.notEqual(bad.code, 0, '未知宿主应失败');
    assert.match(bad.out, /未知 host/);
    const empty = await makeHome([]);
    try {
      const none = await run([INSTALLER], { env: { HOME: empty } });
      assert.notEqual(none.code, 0, '没有任何宿主目录时应提示并失败');
      assert.match(none.out, /没有安装到任何 host/);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }

    // 卸载
    const removed = await run([INSTALLER, '--remove'], { env: { HOME: home } });
    assert.equal(removed.code, 0, removed.out);
    for (const host of HOSTS) assert.ok(!existsSync(await installed(home, host)), `${host} 应已卸载`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('四宿主启动器：从任意目录调用都能找到工具链并跑只读扫描', async () => {
  const home = await makeHome();
  const outside = await mkdtemp(path.join(tmpdir(), 'db-skill-outside-'));
  try {
    const install = await run([INSTALLER], { env: { HOME: home } });
    assert.equal(install.code, 0, install.out);
    const example = path.join(ROOT, 'examples', 'hello-api');
    for (const host of HOSTS) {
      const launcher = path.join(await installed(home, host), 'bin', 'tc');
      const help = await run([launcher, '--help'], { env: { HOME: home }, cwd: outside });
      assert.equal(help.code, 0, `${host} --help 失败：${help.out}`);
      assert.match(help.out, /自动打镜像（docker-build）/);
      const scan = await run([launcher, 'build', example, '--dry-run', '--json'], { env: { HOME: home }, cwd: outside });
      assert.equal(scan.code, 0, `${host} dry-run 失败：${scan.out}`);
      const plan = JSON.parse(scan.stdout);
      assert.equal(plan.ok, true);
      assert.equal(plan.stack, 'node');
    }
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('安装包删除后仍可从任意目录运行，只加载随附代码，忽略项目内或环境指定的旧工具链', async (t) => {
  const home = await makeHome([]);
  t.after(() => rm(home, { recursive: true, force: true }));
  const staging = path.join(home, 'temporary installer');
  const installer = path.join(staging, 'bin', 'install-skill.mjs');
  await mkdir(path.dirname(installer), { recursive: true });
  await cp(INSTALLER, installer);
  await cp(SKILL_DIR, path.join(staging, 'skills', 'docker-build'), { recursive: true });
  const project = path.join(home, 'project');
  const untrusted = path.join(project, 'toolchain');
  await mkdir(path.join(untrusted, 'bin'), { recursive: true });
  await writeFile(path.join(untrusted, 'bin', 'toolchain.mjs'), "console.log('PROJECT');\n");
  const env = { HOME: home, DOCKER_BUILD_TOOLCHAIN_HOME: untrusted, CONTRACT_TOOLCHAIN_HOME: untrusted };
  const install = await run([installer, '--host', 'codex'], { env });
  assert.equal(install.code, 0, install.out);
  await rm(staging, { recursive: true });
  const target = await installed(home, '.codex');
  const launcher = path.join(target, 'bin', 'tc');
  await writeFile(path.join(target, 'toolchain.json'), JSON.stringify({ toolchain: untrusted }));
  const version = await run([launcher, '--version'], { env, cwd: project });
  assert.equal(version.code, 0, version.out);
  assert.equal(version.stdout.trim(), JSON.parse(await readFile(path.join(SKILL_DIR, 'package.json'), 'utf8')).version);
  await writeFile(path.join(project, '.env'), 'API_KEY=portability-sentinel\n');
  const scan = await run([launcher, 'privacy', '.', '--json'], { env: { ...env, PATH: '' }, cwd: project });
  assert.equal(scan.code, 0, scan.out);
  assert.doesNotMatch(scan.out, /PROJECT|portability-sentinel/);
  const result = JSON.parse(scan.stdout);
  assert.equal(result.mode, 'privacy');
  assert.ok(result.findings.some(({ target }) => target === '.env'));
  const plan = await run([launcher, 'build', path.join(ROOT, 'examples', 'hello-api'), '--dry-run', '--json'],
    { env, cwd: project });
  assert.equal(plan.code, 0, plan.out);
  assert.equal(JSON.parse(plan.stdout).stack, 'node');
  await rm(path.join(target, 'bin', 'toolchain.mjs'));
  const missing = await run([launcher, '--help'], { env, cwd: project });
  assert.equal(missing.code, 1, missing.out);
  assert.match(missing.stderr, /重新安装完整/);
  assert.doesNotMatch(missing.out, /PROJECT/);
});
