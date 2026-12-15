// 所有安装、重装与卸载都在临时用户目录执行，包括 USERPROFILE 回退路径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    assert.equal(result.status, success ? 0 : 1, JSON.stringify(args) + '\n' + result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  return { run, home, host, skills, target: join(skills, 'docker-build') };
}

test('安装器兼容旧记录，重装和卸载都保留额外文件', async (t) => {
  const { run, skills } = await fixture(t);
  const options = ['--host=codex', '--name', 'docker-build_local.v2'];
  run(options, true, true);
  const target = join(skills, 'docker-build_local.v2');
  const marker = join(target, 'toolchain.json');
  const record = JSON.parse(await readFile(marker, 'utf8'));
  delete record.managedFiles;
  await writeFile(marker, JSON.stringify(record));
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
  run(options);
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
