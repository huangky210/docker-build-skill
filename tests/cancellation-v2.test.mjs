// 在隔离子进程里启动真实 CLI。PATH 里只有临时的 node 和模拟 docker，不访问守护进程。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const cli = new URL('../bin/toolchain.mjs', import.meta.url);
const flags = { skip: process.platform === 'win32' && '使用 POSIX 信号与可执行脚本', timeout: 20000 };

// 以独立可执行文件的形式写入测试目录，所有状态通过命令记录与就绪文件同步。
function fakeDocker() {
  const fs = require('node:fs');
  const args = process.argv.slice(2);
  fs.appendFileSync('calls', JSON.stringify(args) + '\n');
  const id = 'sha256:' + '1'.repeat(64);
  if (args[0] === 'build' || args[0] === 'rm' || args[0] === 'rmi') return;
  if (args[0] === 'image' && args[1] === 'inspect') {
    const format = args[args.indexOf('--format') + 1];
    console.log(format === '{{.Id}}' ? id : id + '|512|linux/amd64');
    return;
  }
  if (args[0] === 'save') {
    const staged = args[args.indexOf('-o') + 1];
    fs.writeFileSync(staged, 'partial');
    fs.writeFileSync('saving.tmp', String(process.pid));
    fs.renameSync('saving.tmp', 'saving');
    // 即使被测 CLI 异常退出，替身也会自行退出。
    setTimeout(() => process.exit(1), 8000);
    return;
  }
  if (args[0] === 'run') process.exit(1); // 模拟容器启动失败，触发交互重试菜单
  process.exit(125);
}

async function fixture(t, args, bootstrap = '') {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-cancel-'));
  const bin = path.join(root, 'bin');
  const temp = path.join(root, 'tmp');
  const source = path.join(root, 'site');
  const file = path.join(root, 'delivery.tar');
  const marker = path.join(root, 'saving');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([bin, temp, source].map((dir) => mkdir(dir)));
  await symlink(process.execPath, path.join(bin, 'node'));
  await writeFile(path.join(bin, 'docker'), '#!/usr/bin/env node\n(' + fakeDocker.toString() + ')();\n', { mode: 0o755 });
  await writeFile(path.join(source, 'index.html'), 'fixture');
  await writeFile(file, 'previous delivery');
  await writeFile(path.join(root, 'calls'), '');

  const launcher = bootstrap
    ? ['--input-type=module', '--eval', bootstrap + '\nprocess.argv.splice(1,0,' + JSON.stringify(fileURLToPath(cli)) +
        ');\nawait import(' + JSON.stringify(cli.href) + ');']
    : [fileURLToPath(cli)];
  child = spawn(process.execPath, [...launcher, 'build', source, '--platform=linux/amd64', ...args], {
    cwd: root, stdio: 'pipe', timeout: 12000, killSignal: 'SIGKILL',
    env: { HOME: root, PATH: bin, TMPDIR: temp, TMP: temp, TEMP: temp, DOCKER_HOST: 'unix://' + root + '/no-docker' },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = once(child, 'close');
  const log = () => stripVTControlCharacters(stdout + stderr);
  async function waitFor(ready) {
    const deadline = Date.now() + 7000;
    while (!ready()) {
      assert.ok(Date.now() < deadline && child.exitCode === null && !child.signalCode, log());
      await sleep(15);
    }
  }
  async function finish(code) {
    const [actual, signal] = await done;
    assert.equal(signal, null, log());
    assert.equal(actual, code, log());
    assert.equal(await readFile(file, 'utf8'), 'previous delivery');
    assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('.tc-save-')), []);
    assert.deepEqual((await readdir(temp)).filter((name) => name.startsWith('tc-')), []);
    const lines = (await readFile(path.join(root, 'calls'), 'utf8')).trim();
    return { stdout, calls: lines ? lines.split('\n').map((line) => JSON.parse(line)) : [] };
  }
  return { child, marker, waitFor, finish, log };
}

test('导出途中 SIGINT 返回 130 并保留旧 tar 和镜像，清理临时文件', flags, async (t) => {
  const { child, marker, waitFor, finish } = await fixture(t, [
    '--yes', '--skip-smoke', '--json', '--save', 'delivery.tar', '--rm',
  ]);
  await waitFor(() => existsSync(marker));
  const saving = Number(await readFile(marker, 'utf8'));
  assert.ok(child.kill('SIGINT'));
  const { stdout, calls } = await finish(130);
  // 信号 0 只检查进程是否仍存在。
  assert.throws(() => process.kill(saving, 0), { code: 'ESRCH' });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, false);
  assert.equal(report.cancelled, true);
  assert.equal(report.failedAt, 'cancelled');
  assert.equal(calls.filter(([cmd]) => cmd === 'save').length, 1);
  assert(!calls.some(([cmd, sub]) => cmd === 'rmi' || (cmd === 'image' && sub === 'rm')));
});

test('TTY 确认阶段按 Ctrl+C 通过 readline 取消，不触发构建', flags, async (t) => {
  const { child, waitFor, finish, log } = await fixture(t, [], [
    'process.stdin.isTTY = true;',
    'process.stdout.isTTY = true;',
    'process.stdout.columns = 160;',
  ].join('\n'));
  await waitFor(() => log().includes('[nginx:alpine]'));
  // 向终端输入 ETX，不能用 child.kill 替代，否则没有覆盖 readline 的 SIGINT。
  child.stdin.write(Buffer.from([3]));
  const { calls } = await finish(130);
  assert.deepEqual(calls, []);
});

test('交互式冒烟失败后选择跳过探活，重试仍保留 --no-cache', flags, async (t) => {
  const { child, finish } = await fixture(t, ['--no-cache'], [
    'process.stdin.isTTY = true;',
    // 只模拟临时端口分配，容器启动会直接失败，无需监听宿主网络。
    'import net from "node:net";',
    'import { EventEmitter } from "node:events";',
    'net.createServer = () => Object.assign(new EventEmitter(), {',
    '  listen(port, host, ready) { ready(); }, address() { return { port: 10001 }; }, close(done) { done(); }',
    '});',
  ].join('\n'));
  let prompt = '';
  child.stdout.on('data', (chunk) => {
    prompt += stripVTControlCharacters(String(chunk));
    if (!/(?:\] | > )$/.test(prompt)) return;
    const answer = prompt.includes('[2] 忽略探活') ? '2' : '';
    prompt = '';
    child.stdin.write(answer + '\n');
  });
  const { calls } = await finish(0);
  const builds = calls.filter(([cmd]) => cmd === 'build');
  assert.equal(builds.length, 2);
  assert.ok(builds.every((args) => args.includes('--no-cache')));
  assert.equal(calls.filter(([cmd]) => cmd === 'run').length, 1);
});
