// 子进程与 docker 命令封装（imagebuild 只用这两个函数；只依赖 Node 内置模块）。
import { collectLines, redactSecrets } from './redaction.mjs';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * 跑一个子进程，默认收集输出的最后 80 行（tail）。
 * logFile 可选：传了就把完整输出追加到文件（跨平台；不传则不落盘，避免 /dev/null 在 Windows 上不可用）。
 */
export async function runCommand({ command, args = [], cwd, env = {}, timeoutMs = 600000, logFile = null, shell = false, onChild = null, signal, tailLines = 80, redact = redactSecrets }) {
  let stream = null;
  if (logFile) {
    try {
      await mkdir(path.dirname(logFile), { recursive: true });
      stream = createWriteStream(logFile, { flags: 'a', mode: 0o600 });
      stream.write('\n$ ' + redact(command) + '\n');
    } catch {
      stream = null;
    }
  }
  signal?.throwIfAborted();
  const started = Date.now();
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    shell,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const interrupt = () => child.kill('SIGTERM');
  signal?.addEventListener('abort', interrupt, { once: true });
  if (onChild) onChild(child);
  let tail = '';
  const keep = (chunk) => {
    if (stream) stream.write(chunk);
    tail = (tail + chunk).split('\n').slice(-tailLines).join('\n');
  };
  for (const channel of [child.stdout, child.stderr]) {
    const collect = collectLines(keep, redact);
    channel.setEncoding('utf8');
    channel.on('data', collect);
    channel.once('end', () => collect('', true));
  }
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, killed: true });
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      keep(redact(error.message));
      resolve({ code: 127, killed: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, killed: false });
    });
  });
  signal?.removeEventListener('abort', interrupt);
  if (stream) {
    stream.write(`\nexit=${result.code}${result.killed ? ' (timeout)' : ''}\n`);
    stream.end();
  }
  signal?.throwIfAborted();
  return { ...result, durationMs: Date.now() - started, tail, logFile };
}

export async function docker(args, { logFile, timeoutMs = 600000, env = {}, signal } = {}) {
  const result = await runCommand({
    command: 'docker',
    args,
    cwd: process.cwd(),
    env,
    timeoutMs,
    logFile,
    signal,
  });
  if (result.code !== 0) {
    throw new Error(`docker ${args[0]} 失败（exit ${result.code}）：${result.tail.split('\n').slice(-3).join(' ')}`);
  }
  return result;
}
