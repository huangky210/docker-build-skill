import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { stageContext } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';

const generated = 'FROM scratch\nCOPY . /app\n';
const existing = 'FROM scratch\nCOPY . /site\n';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-env-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'source');
  await mkdir(path.join(sourceDir, 'config'), { recursive: true });
  await writeFile(path.join(sourceDir, '.dockerignore'), '!**/*\n');
  return sourceDir;
}

const absent = (dir, name) => assert.rejects(lstat(path.join(dir, name)), { code: 'ENOENT' });

for (const own of [false, true]) {
  test(`${own ? '自有' : '生成'} Dockerfile 排除指定的运行时文件和硬链接，保留同名普通文件`, async (t) => {
    const sourceDir = await fixture(t);
    if (own) await writeFile(path.join(sourceDir, 'Dockerfile'), existing);
    const file = path.join(sourceDir, 'config', 'runtime settings');
    await writeFile(file, 'SYNTHETIC=1\n');
    await link(file, path.join(sourceDir, 'alias'));
    await writeFile(path.join(sourceDir, 'runtime settings'), 'public');
    const staged = await stageContext({
      sourceDir,
      dockerfileText: own ? undefined : generated,
      envFile: own ? file : path.relative(process.cwd(), file),
    });
    t.after(staged.cleanup);
    await absent(staged.context, 'config/runtime settings');
    await absent(staged.context, 'alias');
    assert.equal(await readFile(path.join(staged.context, 'runtime settings'), 'utf8'), 'public');
    assert.equal(await readFile(staged.dockerfilePath, 'utf8'), own ? existing : generated);
    assert.equal(await readFile(file, 'utf8'), 'SYNTHETIC=1\n');
  });
}

test('首次构建未指定 env 时，各层常规 env 文件不会被反向规则带回上下文', async (t) => {
  const sourceDir = await fixture(t);
  const names = ['.env', 'smoke.env', '.env.production', 'config/.env.local', 'config/TEST.ENV'];
  for (const name of names) await writeFile(path.join(sourceDir, name), 'SYNTHETIC=1\n');
  const staged = await stageContext({ sourceDir, dockerfileText: generated });
  t.after(staged.cleanup);
  for (const name of names) await absent(staged.context, name);
});

test('通过源码外的符号链接指定 env，排除其目标及源码内的别名', { skip: process.platform === 'win32' }, async (t) => {
  const sourceDir = await fixture(t);
  const target = path.join(sourceDir, 'config', 'private');
  const envFile = path.join(path.dirname(sourceDir), 'runtime');
  await writeFile(target, 'SYNTHETIC=1\n');
  await symlink(target, envFile);
  await symlink('config/private', path.join(sourceDir, 'alias'));
  const staged = await stageContext({ sourceDir, dockerfileText: generated, envFile });
  t.after(staged.cleanup);
  await absent(staged.context, 'config/private');
  await absent(staged.context, 'alias');
});

test('运行时文件缺失、目录或与构建配置同文件时，在复制前报错', async (t) => {
  const sourceDir = await fixture(t);
  const envFile = path.join(sourceDir, 'config', 'private');
  for (const invalid of [envFile, sourceDir]) {
    await assert.rejects(stageContext({ sourceDir, envFile: invalid }), /env 文件不存在或不是文件/);
  }
  await writeFile(envFile, 'SYNTHETIC=1\n');
  await link(envFile, path.join(sourceDir, 'Dockerfile'));
  await assert.rejects(stageContext({ sourceDir, envFile }), /冲突/);
  await assert.rejects(stageContext({ sourceDir, envFile: path.join(sourceDir, '.dockerignore') }), /冲突/);
});
