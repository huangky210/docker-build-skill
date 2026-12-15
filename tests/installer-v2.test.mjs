// 所有安装、重装与卸载都在临时用户目录执行，包括 USERPROFILE 回退路径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../bin/install-skill.mjs', import.meta.url));
const original = fileURLToPath(new URL('../skills/docker-build/SKILL.md', import.meta.url));

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'docker-build-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const host = join(home, '.codex');
  const skills = join(host, 'skills');
  await mkdir(host);
  const run = (args = [], success = true, fallback = false) => {
    const result = spawnSync(process.execPath, [installer, ...args], {
      cwd: home, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, HOME: fallback ? '' : home, USERPROFILE: home },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, typeof success === 'number' ? success : success ? 0 : 1, JSON.stringify(args) + '\n' + result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  return { run, home, host, skills, target: join(skills, 'docker-build') };
}

test('安装器兼容旧记录，重装和卸载都保留额外文件', async (t) => {
  const { run, skills, home } = await fixture(t);
  const options = ['--host=codex', '--name', 'docker-build_local.v2'];
  const target = join(skills, 'docker-build_local.v2');
  const marker = join(target, 'toolchain.json');
  // 第一代安装器不带 managedFiles，原仓库现在已移除。
  await mkdir(join(target, 'references'), { recursive: true });
  await mkdir(join(target, 'bin'));
  const legacy = { name: 'docker-build_local.v2', skill: 'docker-build', toolchain: join(home, 'old-repo'),
    envHome: 'DOCKER_BUILD_TOOLCHAIN_HOME', installedAt: new Date().toISOString() };
  await writeFile(marker, JSON.stringify(legacy));
  // This reference did not exist in the legacy format. A user-created file
  // with the same name must still be protected on upgrade.
  const privacy = join(target, 'references', 'privacy.md');
  await writeFile(privacy, '本地隐私说明');
  assert.match(run(options, false), /拒绝覆盖用户文件/);
  assert.equal(await readFile(privacy, 'utf8'), '本地隐私说明');
  await unlink(privacy);
  const extras = ['我的设置.txt', 'bin/custom', 'references/local.md'];
  for (const rel of extras) await writeFile(join(target, rel), '自定义');
  await writeFile(join(target, 'SKILL.md'), '旧版');
  run(options, true, true);
  assert.deepEqual(await readFile(join(target, 'SKILL.md')), await readFile(original));
  const updated = JSON.parse(await readFile(marker, 'utf8'));
  assert.ok(updated.managedFiles.includes('SKILL.md'));
  assert.ok(updated.managedFiles.includes('references/privacy.md'));
  for (const rel of extras) assert.equal(await readFile(join(target, rel), 'utf8'), '自定义');
  assert.match(run([...options, '--remove']), /保留用户文件/);
  for (const rel of [...updated.managedFiles, 'toolchain.json']) assert.ok(!existsSync(join(target, rel)));
  for (const rel of extras) assert.equal(await readFile(join(target, rel), 'utf8'), '自定义');
  assert.match(run(options, false), /安装归属/);
});

test('安装器拒绝目录越界、无值选项、设备名及不存在的技能或宿主', async (t) => {
  const { run, host, home, target } = await fixture(t);
  run();
  const sentinel = join(host, '保留');
  await writeFile(sentinel, 'ok');
  for (const name of ['.', '..', '../保留', 'sub/code', 'sub\\code', join(home, 'unsafe'), 'COM1', 'nul.txt', 'trailing.']) {
    assert.match(run(['--remove', '--name', name], false), /--name/);
  }
  for (const args of [['--name'], ['--name='], ['--host', '--remove'], ['--skill', '__proto__'],
    ['--host=constructor'], ['--remove', '--nam', 'oops'], ['--host=all', '--host=bad']]) {
    run(args, false);
  }
  assert.equal(await readFile(sentinel, 'utf8'), 'ok');
  assert.ok(existsSync(join(target, 'SKILL.md')));
});

test('安装器拒绝无归属或记录不匹配的同名目录，先检查全部宿主', async (t) => {
  const { run, home, target } = await fixture(t);
  const dsh = join(home, '.agents');
  const other = join(dsh, 'skills', 'docker-build');
  await mkdir(dsh);
  await mkdir(target, { recursive: true });
  const userFile = join(target, 'SKILL.md');
  await writeFile(userFile, '本地文档');
  assert.match(run([], false), /安装归属/);
  assert.equal(existsSync(other), false);
  run(['--host', 'dsh']);
  const record = JSON.parse(await readFile(join(other, 'toolchain.json'), 'utf8'));
  const marker = join(target, 'toolchain.json');
  for (const data of [null, '{', JSON.stringify({ ...record, skill: 'other' }),
    JSON.stringify({ ...record, name: 'other' }), JSON.stringify({ ...record, managedFiles: ['../../保留'] })]) {
    if (data !== null) await writeFile(marker, data);
    run(['--remove'], false);
    assert.ok(existsSync(join(other, 'SKILL.md')));
    assert.equal(await readFile(userFile, 'utf8'), '本地文档');
  }
});

test('安装器不会沿 skills 或 bin 目录链接写入和删除', async (t) => {
  const { run, home, skills, target } = await fixture(t);
  const shadow = join(home, 'keep');
  await mkdir(shadow);
  const sentinel = join(shadow, 'tc');
  await writeFile(sentinel, '保留');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(shadow, skills, kind);
  assert.match(run([], false), /符号链接/);
  assert.ok(!existsSync(join(shadow, 'docker-build')));
  await unlink(skills);
  run();
  const bin = join(target, 'bin');
  await rename(bin, join(target, 'old-bin'));
  await symlink(shadow, bin, kind);
  assert.match(run([], false), /符号链接/);
  assert.match(run(['--remove'], false), /符号链接/);
  assert.equal(await readFile(sentinel, 'utf8'), '保留');
  assert.ok(existsSync(join(target, 'SKILL.md')));
});

test('全新用户可显式安装，检查只读并逐文件识别同版本变动，卸载不创建目录', async (t) => {
  const { run, home, target, host } = await fixture(t);
  const args = ['--host', 'codex'];
  await rm(host, { recursive: true });
  assert.match(run([...args, '--check'], 2), /未安装/);
  run([...args, '--remove']);
  assert.ok(!existsSync(host));
  run(args);
  assert.match(run([...args, '--check']), /内容一致/);
  const metadata = join(target, 'toolchain.json');
  const record = JSON.parse(await readFile(metadata, 'utf8'));
  assert.equal(record.schema, 2);
  assert.equal(record.version, JSON.parse(await readFile(join(target, 'package.json'), 'utf8')).version);
  assert.ok(!JSON.stringify(record).includes(home));
  const changed = join(target, 'src/imagebuild/cli.mjs');
  const userFile = join(target, 'src/imagebuild/custom.mjs');
  await writeFile(userFile, 'extra');
  await writeFile(changed, 'previous');
  assert.match(run([...args, '--check'], 2), /需要安装或更新/);
  assert.equal(await readFile(changed, 'utf8'), 'previous');
  assert.deepEqual(JSON.parse(await readFile(metadata, 'utf8')), record);
  run([...args, '--update']);
  assert.match(run([...args, '--check']), /内容一致/);
  assert.deepEqual(await readFile(changed), await readFile(join(dirname(original), 'src/imagebuild/cli.mjs')));
  await unlink(changed);
  run([...args, '--check'], 2);
  run([...args, '--remove', '--check'], false);
  run([...args, '--remove', '--update'], false);
  assert.ok(existsSync(metadata));
  run([...args, '--remove']);
  assert.equal(await readFile(userFile, 'utf8'), 'extra');
});

test('带六项文件清单的旧版可更新为离线工具包，并保留用户附加文档', async (t) => {
  const { run, target, home } = await fixture(t);
  await mkdir(join(target, 'references'), { recursive: true });
  await mkdir(join(target, 'bin'));
  const record = { name: 'docker-build', skill: 'docker-build', toolchain: join(home, 'old-repo'),
    envHome: 'DOCKER_BUILD_TOOLCHAIN_HOME', installedAt: new Date().toISOString(),
    managedFiles: ['SKILL.md', 'bin/tc', 'bin/tc.cmd', 'references/stacks.md', 'references/failure-playbook.md', 'references/privacy.md'] };
  await writeFile(join(target, 'toolchain.json'), JSON.stringify(record));
  for (const file of record.managedFiles) await writeFile(join(target, file), 'old content');
  const extra = join(target, 'references/local.md');
  await writeFile(extra, 'custom');
  assert.match(run(['--check'], 2), /旧版/);
  run();
  run(['--check']);
  assert.ok(existsSync(join(target, 'bin/toolchain.mjs')));
  assert.equal(await readFile(extra, 'utf8'), 'custom');
});

test('GitHub 子目录直装的技能可检查、更新和卸载，拒绝非本仓库的同名包', async (t) => {
  const { run, target } = await fixture(t);
  const pkg = join(target, 'package.json');
  const manifest = join(target, 'toolchain.json');
  await cp(dirname(original), target, { recursive: true });
  const text = await readFile(pkg, 'utf8');
  const extra = join(target, 'src/my-file.mjs');
  await writeFile(extra, 'keep');
  await writeFile(pkg, JSON.stringify({ ...JSON.parse(text), repository: 'different' }));
  assert.match(run(['--remove'], false), /安装归属/);
  assert.match(run([], false), /安装归属/);
  await writeFile(pkg, text);
  assert.match(run(['--check']), /内容一致/);
  assert.ok(!existsSync(manifest));
  run();
  assert.ok(existsSync(manifest));
  await unlink(manifest);
  run(['--remove']);
  assert.ok(!existsSync(pkg));
  assert.equal(await readFile(extra, 'utf8'), 'keep');
});

test('安装器逐层检查新增运行时目录，拒绝经链接读取和删除外部文件', async (t) => {
  const { run, home, target } = await fixture(t);
  run();
  const shadow = join(home, 'keep');
  const nested = join(target, 'src/imagebuild');
  await rename(nested, shadow);
  await symlink(shadow, nested, process.platform === 'win32' ? 'junction' : 'dir');
  for (const args of [[], ['--remove'], ['--check']]) assert.match(run(args, false), /符号链接/);
  assert.ok(existsSync(join(shadow, 'cli.mjs')));
  assert.ok(existsSync(join(target, 'SKILL.md')));
});
