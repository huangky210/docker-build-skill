// 可移植性：四宿主安装/跳过/卸载（独立 HOME）、四份内容逐字节一致、
// Node 启动器解析顺序（环境变量 > 项目内 toolchain/ > 安装记录）、缺失指引、四宿主启动器可运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(ROOT, 'skills', 'docker-build');
const INSTALLER = path.join(ROOT, 'bin', 'install-skill.mjs');
const LAUNCHER_TEMPLATE = path.join(ROOT, 'bin', 'tc-launcher.mjs');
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
      assert.equal(record.envHome, 'DOCKER_BUILD_TOOLCHAIN_HOME');
      assert.equal(record.toolchain, ROOT, 'toolchain.json 应记录仓库根目录');
      // Windows 上 chmod 不生效（无 POSIX exec 位），只在 POSIX 平台断言
      if (process.platform !== 'win32') {
        const mode = (await stat(path.join(dir, 'bin', 'tc'))).mode;
        assert.ok((mode & 0o111) !== 0, 'bin/tc 应可执行');
      }
    }

    // 内容与源逐字节一致
    const srcSkill = await readFile(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    for (const host of HOSTS) {
      const dir = await installed(home, host);
      assert.equal(await readFile(path.join(dir, 'SKILL.md'), 'utf8'), srcSkill);
      for (const ref of ['stacks.md', 'failure-playbook.md']) {
        assert.equal(await readFile(path.join(dir, 'references', ref), 'utf8'), await readFile(path.join(SKILL_DIR, 'references', ref), 'utf8'));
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

test('启动器解析顺序：环境变量 > 项目内 toolchain/ > 安装记录；缺工具链给出明确指引', async () => {
  const home = await makeHome();
  const base = await mkdtemp(path.join(tmpdir(), 'db-skill-order-'));
  try {
    const install = await run([INSTALLER], { env: { HOME: home } });
    assert.equal(install.code, 0, install.out);
    const launcher = path.join(await installed(home, '.gemini'), 'bin', 'tc');

    // 桩工具链：打印来源 + 参数
    const stub = async (dir, tag) => {
      await mkdir(path.join(dir, 'bin'), { recursive: true });
      await writeFile(path.join(dir, 'bin', 'toolchain.mjs'), `console.log('${tag}:' + process.argv.slice(2).join(' '));\n`);
    };
    const projectT = path.join(base, 'proj', 'toolchain');
    await mkdir(path.join(base, 'proj'), { recursive: true });
    await stub(projectT, 'PROJECT');
    const envT = path.join(base, 'envtc');
    await stub(envT, 'ENV');

    // 1) 安装记录（cwd 在项目外、无环境变量）→ 真实工具链
    const recorded = await run([launcher, '--help'], { env: { HOME: home }, cwd: base });
    assert.equal(recorded.code, 0, recorded.out);
    assert.match(recorded.out, /自动打镜像（docker-build）/);

    // 2) 项目内 toolchain/ 优先于安装记录
    const proj = await run([launcher, 'hello', 'world'], { env: { HOME: home }, cwd: path.join(base, 'proj') });
    assert.equal(proj.code, 0, proj.out);
    assert.equal(proj.stdout.trim(), 'PROJECT:hello world');

    // 3) 环境变量优先于项目内
    const envWin = await run([launcher, 'x'], { env: { HOME: home, DOCKER_BUILD_TOOLCHAIN_HOME: envT }, cwd: path.join(base, 'proj') });
    assert.equal(envWin.code, 0, envWin.out);
    assert.equal(envWin.stdout.trim(), 'ENV:x');

    // 4) 环境变量无效时回退（不报错、继续找安装记录）
    const fallback = await run([launcher, '--help'], { env: { HOME: home, DOCKER_BUILD_TOOLCHAIN_HOME: path.join(base, 'missing') }, cwd: base });
    assert.equal(fallback.code, 0, fallback.out);
    assert.match(fallback.out, /自动打镜像（docker-build）/);

    // 5) 完全找不到工具链：明确指引（环境变量 / 重装 / 项目内 toolchain）
    const orphanSkill = path.join(base, 'orphan-skill');
    await mkdir(path.join(orphanSkill, 'bin'), { recursive: true });
    const templateText = await readFile(LAUNCHER_TEMPLATE, 'utf8');
    const baked = templateText
      .replaceAll('__TC_HOME__', JSON.stringify(path.join(base, 'nowhere-toolchain')))
      .replaceAll('__SKILL_NAME__', 'docker-build')
      .replaceAll('__ENV_HOME__', 'DOCKER_BUILD_TOOLCHAIN_HOME');
    await writeFile(path.join(orphanSkill, 'bin', 'tc'), baked);
    await writeFile(path.join(orphanSkill, 'toolchain.json'), JSON.stringify({ toolchain: path.join(base, 'also-nowhere') }));
    const missing = await run([path.join(orphanSkill, 'bin', 'tc'), '--help'], { env: { HOME: home }, cwd: base });
    assert.equal(missing.code, 1, '找不到工具链应退出 1');
    assert.match(missing.stderr, /找不到工具链/);
    assert.match(missing.stderr, /DOCKER_BUILD_TOOLCHAIN_HOME/);
    assert.match(missing.stderr, /install-skill\.mjs --skill docker-build/);
    assert.match(missing.stderr, /toolchain\/bin\/toolchain\.mjs/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  }
});
