// 执行打镜像：构建 → 起容器 → 冒烟 → 跑测试 → 出报告。
// 全程只读用户源码（复制到临时上下文），不往用户目录写任何东西。
import path from 'node:path';
import { runtimeNetwork, runtimeRedactor } from './inputs.mjs';
import { scanDetail, scanImage } from './image-scan.mjs';
import { redactPayload } from '../redaction.mjs';
import net from 'node:net';
import { runCommand as run } from '../runtime.mjs';
import { randomUUID } from 'node:crypto';

import { renderDockerfile, stageContext, detectLockfiles } from './dockerfile.mjs';

/** 找一个空闲的宿主端口给冒烟用。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Ruby and Java exceptions often start well before the last few stack frames.
// Keep the error line and the end of the log within the CLI/Web ten-line limit.
function smokeLogExcerpt(text) {
  const lines = text.split('\n').filter((line) => line.trim());
  // npm may append an update notice after the application's final stack frame.
  // Discard that trailer only when there is actual application output before it.
  let end = lines.length;
  while (end && /^npm notice(?:\s|$)/.test(lines[end - 1])) end--;
  if (end && lines.slice(end).some((line) => /new .*version of npm available/i.test(line))) {
    lines.length = end;
  }
  if (lines.length <= 10) return lines.join('\n');
  const last = lines.length - 9;
  const error = lines.findIndex((line) => /\b(?:error|fatal|exception|panic)\b|\b[\w:]{1,120}(?:Error|Exception|NotFound)\b/i.test(line));
  if (error >= last) return lines.slice(-10).join('\n');
  const start = Math.max(0, error - 1);
  return [...lines.slice(start, start + 4), '…', ...lines.slice(-5)].join('\n');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 供中断使用：记住正在跑的容器与临时上下文，Ctrl+C 时能清干净
const active = { container: null, cleanup: null, child: null, controller: null, testImage: null };
export const activeResources = () => ({ ...active });

/** 中断时调用：停掉容器、删临时上下文。幂等，可以重复调用。 */
export async function abortBuild() {
  active.controller?.abort();
  // 先杀掉还在跑的 docker build，否则中断后它会在后台继续占资源
  if (active.child) {
    try { active.child.kill('SIGTERM'); } catch { /* 已经退出 */ }
    active.child = null;
  }
  if (active.container) {
    await run({ command: 'docker', args: ['rm', '-f', active.container], timeoutMs: 30000 }).catch(() => {});
    active.container = null;
  }
  if (active.testImage) {
    await run({ command: 'docker', args: ['image', 'rm', active.testImage], timeoutMs: 30000 }).catch(() => {});
    active.testImage = null;
  }
  if (active.cleanup) {
    await active.cleanup().catch(() => {});
    active.cleanup = null;
  }
}

/** 探活期间顺带看容器状态：容器已经退出就别再空等，直接按「启动后退出」失败。 */
async function checkExited(checkState, nextCheck) {
  if (!checkState || Date.now() < nextCheck) return { exited: null, nextCheck };
  const state = await checkState();
  if (state && state.status !== 'running') {
    return { exited: { ok: false, exited: true, exitCode: state.exitCode, error: `容器已退出（退出码 ${state.exitCode}）` }, nextCheck: Date.now() + 1000 };
  }
  return { exited: null, nextCheck: Date.now() + 1000 };
}

/** HTTP 探活：拿到 2xx/3xx 就算就绪；容器过早退出则快速失败。 */
async function probeHttp(url, timeoutMs, checkState = null) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  let nextCheck = 0;
  while (Date.now() < deadline) {
    const checked = await checkExited(checkState, nextCheck);
    nextCheck = checked.nextCheck;
    if (checked.exited) return checked.exited;
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      await response.body?.cancel();
      if (response.status < 400) return { ok: true, status: response.status };
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(300);
  }
  return { ok: false, error: lastError };
}

/** TCP 探活：端口能连上就算就绪；容器过早退出则快速失败。 */
async function probeTcp(port, timeoutMs, checkState = null) {
  const deadline = Date.now() + timeoutMs;
  let nextCheck = 0;
  while (Date.now() < deadline) {
    const checked = await checkExited(checkState, nextCheck);
    nextCheck = checked.nextCheck;
    if (checked.exited) return checked.exited;
    const ok = await new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => { socket.destroy(); resolve(false); });
      socket.setTimeout(1500, () => { socket.destroy(); resolve(false); });
    });
    if (ok) return { ok: true };
    await sleep(300);
  }
  return { ok: false, error: '端口一直连不上' };
}

/**
 * 构建 + 冒烟 + 测试。
 * @returns {Promise<object>} 报告
 */
export async function buildImage(options) {
  if (active.controller) throw new Error('已有构建正在进行，请等待任务完成');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options.signal?.throwIfAborted();
  options.signal?.addEventListener('abort', cancel, { once: true });
  active.controller = controller;
  try {
    const redact = await runtimeRedactor(options.envFile);
    try {
      return await executeBuild({ ...options, redact, signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) error.message = redact(error.message);
      throw error;
    }
  } finally {
    options.signal?.removeEventListener('abort', cancel);
    active.controller = null;
    active.child = null;
  }
}

// Installer retries can leave transient messages above a deterministic final error.
export function shouldRetryBuild(tail) {
  const permanent = /no matching distribution found|could not find a version that satisfies|no matching version found|unsupported platform|not compatible with your version|npm (?:ERR!|error) code (?:EUSAGE|ETARGET|EBADPLATFORM|ERESOLVE)|failed to parse dockerfile/i;
  const transient = /failed to do request|unexpected EOF|i\/o timeout|TLS handshake timeout|connection reset|429 Too Many Requests|502 Bad Gateway|503 Service Unavailable/i;
  return transient.test(tail) && !permanent.test(tail);
}

export function buildTimeout(value = 3600) {
  if (!/^[1-9]\d{0,4}$/.test(String(value)) || Number(value) > 86400) throw new Error('--build-timeout 需要 1 到 86400 之间的整数秒');
  return Number(value);
}

async function executeBuild({ plan, onLog = () => {}, envFile = null, network = null, secrets = [],
  skipSmoke = false, noCache = false, signal, redact, scanOptions, privacyStrict, allowSensitive, timeout }) {
  const seconds = buildTimeout(timeout);
  const runtimeArgs = [];
  if (runtimeNetwork(network)) runtimeArgs.push('--network', network);
  if (envFile) runtimeArgs.push('--env-file', envFile);
  const secretArgs = secrets.flatMap(({ id, file }) => ['--secret', 'id=' + id + ',src=' + file]);
  const checkedRun = async (args, timeoutMs) => {
    signal.throwIfAborted();
    let child;
    try {
      const result = await run({ command: 'docker', args, timeoutMs, redact: ['run', 'build'].includes(args[0]) ? redact : undefined, onChild: (value) => {
        child = value;
        active.child = value;
      } });
      signal.throwIfAborted();
      // Installers can echo credentials on failure. Keep their raw output out
      // of the CLI, SSE log and report, even for the second build target.
      if (args[0] === 'build') result.transient = !result.killed && shouldRetryBuild(result.tail || '');
      if (secrets.length && args[0] === 'build') {
        result.tail = result.code === 0 ? '' : '私有依赖构建失败，已隐藏构建日志。请核对 BuildKit、仓库连接、凭据权限和依赖版本。';
      }
      return result;
    } finally {
      if (active.child === child) active.child = null;
    }
  };
  const log = (message) => onLog(redact(message));
  const tag = String(plan.value('tag'));
  const port = Number(plan.value('port'));
  const healthPath = plan.value('healthPath');
  const platform = plan.value('platform');
  const testCommand = plan.value('testCommand');
  const startedAt = Date.now();
  const report = { tag, platform, port, healthPath, steps: [] };
  const step = (name, status, detail) => { report.steps.push({ name, status, detail }); };

  // ① 准备构建上下文（复制源码到临时目录，写 Dockerfile）
  // 没有 Dockerfile 时按「栈根」构建：根目录没标记、栈在子目录里时，只用子目录做上下文
  const buildRoot = path.join(plan.sourceDir, plan.stackRoot || '');
  let dockerfileText;
  if (plan.hasDockerfile) {
    log('用源码里已有的 Dockerfile');
  } else {
    dockerfileText = renderDockerfile(plan, { lockfiles: await detectLockfiles(buildRoot), secretIds: secrets.map((s) => s.id) });
    log(`源码里没有 Dockerfile，按扫描结果生成一个${plan.stackRoot ? `（构建子目录 ${plan.stackRoot}）` : ''}`);
    report.dockerfile = redact(dockerfileText);
  }
  signal.throwIfAborted();
  const staged = await stageContext({ sourceDir: buildRoot, dockerfileText, envFile, secretFiles: secrets.map((s) => s.file), excludeDirs: plan.excludeDirs, privacyStrict, allowSensitive, signal });
  report.notes = [...new Set([...(plan.notes || []), ...(staged.notes || [])])];
  report.sensitiveFiles = staged.sensitiveFiles ?? plan.sensitiveFiles ?? [];
  for (const note of staged.notes || []) log(note);
  step('准备上下文', 'ok', plan.hasDockerfile ? '沿用源码里的 Dockerfile' : '自动生成 Dockerfile');

  active.cleanup = staged.cleanup;
  try {
    // ② 构建
    log(`docker build → ${tag}（${platform}）`);
    const buildStarted = Date.now();
    const buildArgs = ['build', '--platform', platform, ...secretArgs, ...(noCache ? ['--no-cache'] : []), '-f', staged.dockerfilePath, '-t', tag, staged.context];
    let buildResult = await checkedRun(buildArgs, seconds * 1000);
    // 拉基础镜像偶发网络抖动（registry EOF / timeout / 429）：自动重试一次，避免一次抖动就整轮失败
    if (buildResult.code !== 0 && !noCache && buildResult.transient) {
      log('构建时网络抖动，2 秒后自动重试一次 docker build…');
      await sleep(2000);
      buildResult = await checkedRun(buildArgs, seconds * 1000);
    }
    report.buildLog = (buildResult.tail || '').split('\n').slice(-40).join('\n');
    if (buildResult.code !== 0) {
      const dockerMissing = buildResult.code === 127 && /spawn docker ENOENT/.test(buildResult.tail);
      step('构建镜像', 'failed', dockerMissing ? '未找到 Docker' : buildResult.killed ? '构建超时（' + seconds + ' 秒）' : `docker build 退出码 ${buildResult.code}`);
      report.ok = false;
      report.failedAt = 'build';
      report.nextSteps = dockerMissing ? ['安装并启动 Docker，用 tc doctor 检查连接'] : buildResult.killed ? ['检查依赖下载和编译耗时，可用 --build-timeout <秒> 调整单次构建时限'] : ['看上面构建日志定位原因（常见：--base 不对、依赖装不上、--compile 命令错误）', '改完对应参数后重跑 tc build'];
      return report;
    }
    const buildMs = Date.now() - buildStarted;
    const inspect = await checkedRun(['image', 'inspect', '--format', '{{.Id}}|{{.Size}}|{{.Os}}/{{.Architecture}}', tag], 30000);
    const [imageId, size, actualPlatform] = inspect.tail.trim().split('\n').at(-1).split('|');
    if (inspect.code !== 0 || !imageId?.startsWith('sha256:') || !Number.isFinite(Number(size)) || actualPlatform !== platform) {
      step('构建镜像', 'failed', '构建结果与指定平台不符或无法核验本地镜像');
      return { ...report, ok: false, failedAt: 'build', nextSteps: ['检查 docker image inspect 结果与 --platform 参数，确认镜像已加载到本地'] };
    }
    Object.assign(report, { imageId, sizeBytes: Number(size), buildMs });
    step('构建镜像', 'ok', `${String(imageId).slice(0, 19)} · ${(Number(size) / 1024 ** 2).toFixed(0)} MB · ${(buildMs / 1000).toFixed(1)}s`);
    log(`构建完成：${String(imageId).slice(0, 19)}，${(Number(size) / 1024 ** 2).toFixed(0)} MB`);

    // Gate the exact verified image before executing it or delivering a tar.
    if (scanOptions) {
      log('正在扫描本地镜像（Trivy）');
      const scan = await scanImage(imageId, { ...scanOptions, signal });
      signal.throwIfAborted();
      report.scan = redactPayload(scan);
      step('镜像扫描', scan.ok ? 'ok' : 'failed', scanDetail(scan));
      if (!scan.ok) {
        return { ...report, ok: false, failedAt: 'scan', nextSteps: [scan.error,
          '尚未启动、导出或清理镜像。修复问题后重建，或用 tc scan 和镜像 ID 单独复核。'] };
      }
    }

    // ③ 起容器 + 冒烟（--skip-smoke：用户明确要求跳过探活时）
    if (skipSmoke) {
      step('冒烟检查', 'skip', '按 --skip-smoke 跳过（不代表服务可访问）');
      report.smokeSkipped = true;
      log('按 --skip-smoke 跳过冒烟检查（不代表服务可访问）');
    } else {
    const hostPort = await freePort();
    // 容器名带上镜像 tag：并行跑多个构建时，能据此区分是谁的冒烟容器
    const slug = tag.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '').slice(0, 24);
    const container = `tc-smoke-${slug}-${Date.now().toString(36)}`;
    log(`起容器冒烟：127.0.0.1:${hostPort} → 容器 ${port}`);
    active.container = container;
    // 不加 --rm：容器如果启动即退出，日志还要留着给人看。
    // 清理统一放在 finally 里。
    const runArgs = ['run', '-d', '--name', container, '-p', `127.0.0.1:${hostPort}:${port}`];
    // 只为冒烟和测试容器指定网络与 env 文件。
    runArgs.push(...runtimeArgs);
    try {
      const launched = await checkedRun([...runArgs, '--platform', platform, imageId], 120000);
      if (launched.code !== 0) {
        step('冒烟检查', 'failed', '容器启动失败');
        return { ...report, ok: false, failedAt: 'smoke', containerLog: launched.tail,
          smoke: { ok: false, target: healthPath || `tcp:${port}`, detail: 'docker run 失败' },
          nextSteps: [network ? '确认 --network 指定的 Docker 网络存在，再检查容器入口与端口映射' : '检查容器入口、运行参数和端口映射后重试'] };
      }
      const readState = async () => {
        signal.throwIfAborted();
        const args = ['inspect', '--format', '{{.State.Status}}|{{.State.ExitCode}}|{{.State.Error}}', container];
        let state = await checkedRun(args, 30000);
        if (state.code !== 0) state = await checkedRun(args, 30000);
        if (state.code !== 0) return null;
        const [status, exitCode, stateError] = String(state.tail || '').trim().split('|');
        return { status, exitCode: Number(exitCode), error: stateError ? redact(stateError) : null };
      };
      // 容器里是否真的有进程在监听这个端口：读容器网络命名空间里的 /proc/net/tcp。
      // 首选 docker exec（不额外起容器）；exec 不可用时用「同镜像 + 共享网络命名空间」的临时容器读，
      // 仍读不到则返回 null（由调用方退化为状态轮询）。
      const LISTEN_CMD = 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null';
      const parseListen = (text) => {
        const hex = port.toString(16).toUpperCase().padStart(4, '0');
        for (const line of String(text || '').split('\n')) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 4 || cols[3] !== '0A') continue; // 0A = LISTEN
          if (cols[1].toUpperCase().endsWith(`:${hex}`)) return true;
        }
        return false;
      };
      const portListening = async () => {
        const execResult = await checkedRun(['exec', container, 'sh', '-c', LISTEN_CMD], 15000);
        if (execResult.code === 0) return parseListen(execResult.tail);
        // exec 失败（容器里没有 sh、或 exec 受限）：换一个同镜像的临时容器共享网络命名空间来读
        const helper = await checkedRun(['run', '--rm', '--platform', platform, '--network', `container:${container}`, '--entrypoint', 'sh', imageId, '-c', LISTEN_CMD], 30000);
        if (helper.code === 0) return parseListen(helper.tail);
        return null;
      };
      let probe = healthPath
        ? await probeHttp(`http://127.0.0.1:${hostPort}${healthPath}`, 60000, readState)
        : await probeTcp(hostPort, 60000, readState);
      // 没有健康路径时只能靠 TCP 判活，而 Docker 的端口转发在容器刚起、甚至
      // 立刻崩溃的窗口里也会接受连接。所以不能「连上就算数」：
      //   1) 轮询容器状态，任一时刻退出 → 按「启动后退出」处理；
      //   2) 容器内 /proc/net/tcp 里真的出现该端口的 LISTEN → 才算就绪；
      //   3) 容器里执行不了命令时，退化为轮询状态一段时间。
      if (probe.ok && !healthPath) {
        const deadline = Date.now() + 8000;
        let stateNow = null;
        let execUnsupported = false;
        let execFailures = 0;
        let listening = false;
        let inspectFailed = false;
        while (Date.now() < deadline) {
          stateNow = await readState();
          if (!stateNow) { inspectFailed = true; break; }
          if (stateNow.status !== 'running') {
            probe = { ok: false, error: `容器已退出（退出码 ${stateNow.exitCode}）`, exited: true };
            break;
          }
          if (!execUnsupported) {
            const listen = await portListening();
            if (listen === null) {
              execFailures += 1;
              if (execFailures >= 2) execUnsupported = true; // 连续两次读不到才退化，避免偶发 exec 失败误判
            } else if (listen) { listening = true; break; } else { execFailures = 0; }
          }
          await sleep(execUnsupported ? 400 : 250);
        }
        if (probe.ok && inspectFailed) {
          probe = { ok: false, error: '无法确认容器状态（docker inspect 失败）' };
        } else if (probe.ok && !listening && !execUnsupported) {
          probe = { ok: false, error: `容器在运行但端口 ${port} 没有监听`, notListening: true };
        }
        // execUnsupported 时：轮询了 8 秒容器仍在跑，按通过处理（这是能拿到的最好证据），并在 detail 里说明
        if (probe.ok && execUnsupported) probe.weak = true;
      }
      signal.throwIfAborted();
      const smokeDetail = probe.ok
        ? (healthPath ? `HTTP ${probe.status ?? 'ok'}` : (probe.weak ? 'TCP 端口可达（未能读取容器内监听表，仅确认容器在运行）' : 'TCP 端口可达（已确认容器监听）'))
        : probe.error;
      report.smoke = { ok: probe.ok, target: healthPath || `tcp:${port}`, detail: smokeDetail, ...(probe.weak ? { weak: true } : {}) };
      if (probe.ok) {
        step('冒烟检查', 'ok', `${healthPath || `TCP ${port}`} 可达`);
        log(`冒烟通过：${healthPath || `TCP ${port}`}`);
      } else {
        // 容器是活着但没响应，还是已经退出了？这两种情况排查方向完全不同。
        const stateNow = await readState();
        const status = stateNow?.status || 'unknown';
        const exitCode = stateNow ? stateNow.exitCode : -1;
        const exited = probe.exited || status === 'exited' || status === 'dead';
        const logs = await run({ command: 'docker', args: ['logs', '--tail', '200', container], tailLines: 201, timeoutMs: 30000, redact }).catch(() => ({ tail: '' }));
        logs.tail = redact(logs.tail || '');
        report.containerLog = smokeLogExcerpt(logs.tail);
        report.containerState = stateNow;
        if (exited) {
          step('冒烟检查', 'failed', `容器启动后立即退出（退出码 ${exitCode}）`);
          log(`冒烟失败：容器启动后立即退出（退出码 ${exitCode}），通常是缺环境变量、缺配置或启动命令不对`);
        } else {
          step('冒烟检查', 'failed', `${healthPath || 'TCP'} 不可达：${probe.error}`);
          log('冒烟失败：容器在运行但服务没响应（可能是健康路径/端口不对，或启动慢）');
        }
        log('容器日志：');
        const text = String(logs.tail || '');
        // 认出常见的「缺配置」模式，直接告诉用户该补什么
        // 只取同一行里的变量名（大写开头），不要把后续 npm error 等日志也吞进来
        const missingEnvPatterns = [
          /(?:缺(?:少)?以下环境变量|以下环境变量必须填写)[：:][ \t]*([A-Z][A-Z0-9_]*(?:[、,， \t]+[A-Z][A-Z0-9_]*)*)/,
          /[Rr]equired env(?:ironment)? var(?:iable)?s?[：:]?[ \t]*([A-Z][A-Z0-9_]*(?:[、, \t]+[A-Z][A-Z0-9_]*)*)/,
          /[Mm]issing required environment variable[：:]?[ \t]*([A-Z][A-Z0-9_]*(?:[、, \t]+[A-Z][A-Z0-9_]*)*)/,
        ];
        let missingEnvMatch = null;
        for (const pattern of missingEnvPatterns) { missingEnvMatch = pattern.exec(text); if (missingEnvMatch) break; }
        if (missingEnvMatch) {
          const names = missingEnvMatch[1].split(/[,，、\s]+/).filter(Boolean);
          report.missingEnv = names;
          log(`  → 服务需要运行环境变量：${names.join('、') || '（见上方日志）'}`);
          log('    这些值不该打进镜像。用一个 env 文件在运行时注入：--env-file <文件>');
        }
        for (const line of (report.containerLog || '（容器没有输出任何日志）').split('\n')) log(`  ${line}`);
        report.ok = false;
        report.failedAt = 'smoke';
        // 直接告诉用户下一步能用哪个参数修
        if (report.missingEnv?.length) {
          report.nextSteps = [`准备一个 env 文件（KEY=VALUE 每行一个，不要写进镜像），用 --env-file <文件> 重跑：需要 ${report.missingEnv.join('、')}`];
        } else if (exited) {
          report.nextSteps = ['容器启动就退出了：看上面日志修正 --start，或补 --env-file 后再跑'];
        } else if (probe.notListening) {
          report.nextSteps = [
            `TCP 探活确认不了服务：容器在运行，但端口 ${port} 没有进程在监听`,
            '检查 --port 是否等于容器内实际监听端口；或配 --health <路径> 做应用级探活',
          ];
        } else {
          report.nextSteps = [
            `健康检查不通：改 --health <路径> 重试（当前 ${healthPath || 'TCP 探活'}）`,
            '不确定健康路径就加 --health none 先用 TCP 探活，或检查 --port 是否等于容器内监听端口',
          ];
        }
        return report;
      }
    } finally {
      await run({ command: 'docker', args: ['rm', '-f', container], timeoutMs: 60000 }).catch(() => {});
      active.container = null;
    }
    }

    // ④ 跑测试（可选）
    if (testCommand) {
      log(`跑测试：${testCommand}`);
      // 编译型模板在 build 阶段保留源码和测试工具链。
      const builder = plan.testStage === 'build';
      const testImage = builder ? `tc-test-build-${randomUUID()}:local` : imageId;
      const name = `tc-test-${randomUUID()}`;
      let testResult;
      try {
        if (builder) {
          active.testImage = testImage;
          const built = await checkedRun(['build', '--platform', platform, ...secretArgs, ...(noCache ? ['--no-cache'] : []), '--target', 'build',
            '-f', staged.dockerfilePath, '-t', testImage, staged.context], seconds * 1000);
          if (built.code !== 0) {
            step('运行测试', 'failed', '准备 build 测试阶段失败');
            return { ...report, ok: false, failedAt: 'test', test: { stage: 'build', code: built.code, tail: built.tail },
              nextSteps: ['检查 build 构建阶段和依赖，测试尚未执行'] };
          }
        }
        active.container = name;
        const args = ['run', '--rm', '--name', name, '--platform', platform, '--entrypoint', 'sh'];
        args.push(...runtimeArgs);
        testResult = await checkedRun([...args, testImage, '-c', testCommand], 1800_000);
      } finally {
        if (active.container === name && (!testResult || testResult.killed || testResult.code === null)) {
          await run({ command: 'docker', args: ['rm', '-f', name], timeoutMs: 30000 });
        }
        active.container = null;
        if (builder && active.testImage) {
          await run({ command: 'docker', args: ['image', 'rm', testImage], timeoutMs: 30000 });
          active.testImage = null;
        }
      }
      report.test = { stage: builder ? 'build' : 'runtime', command: redact(testCommand), code: testResult.code, tail: (testResult.tail || '').split('\n').slice(-30).join('\n') };
      if (testResult.code === 0) {
        step('运行测试', 'ok', redact(testCommand));
        log('测试通过');
      } else {
        step('运行测试', 'failed', `退出码 ${testResult.code}`);
        log('测试失败（失败项原样保留，不当作通过）');
        report.ok = false;
        report.failedAt = 'test';
        report.nextSteps = ['测试失败原样保留：修代码或确认 --test 命令是否正确后重跑'];
        return report;
      }
    } else {
      step('运行测试', 'skip', '没有测试命令');
    }

    report.ok = true;
    report.totalMs = Date.now() - startedAt;
    return report;
  } finally {
    active.cleanup = null;
    await staged.cleanup?.();
  }
}

/** 人读报告。 */
export function renderReport(report, { color = false } = {}) {
  const paint = (fn, text) => (color ? fn(text) : text);
  const lines = [];
  const icon = { ok: paint((t) => `\u001b[32m${t}\u001b[0m`, '✓'), failed: paint((t) => `\u001b[31m${t}\u001b[0m`, '✗'), skip: '·' };
  for (const step of report.steps) lines.push(`  ${icon[step.status] || '·'} ${step.name.padEnd(8)} ${step.detail}`);
  lines.push('');
  if (report.ok) {
    lines.push(`镜像：${report.tag}（${String(report.imageId).slice(0, 19)}）`);
    lines.push(`大小：${(report.sizeBytes / 1024 ** 2).toFixed(0)} MB · 平台：${report.platform}`);
    lines.push(`耗时：${((report.totalMs || 0) / 1000).toFixed(1)}s（构建 ${((report.buildMs || 0) / 1000).toFixed(1)}s）`);
    if (report.smoke) lines.push(`冒烟：${report.smoke.target} → ${report.smoke.detail}`);
  } else {
    lines.push(paint((t) => `\u001b[31m${t}\u001b[0m`, `未通过：卡在「${report.failedAt}」`));
    if (report.containerState?.status === 'exited') {
      lines.push(`容器状态：启动后退出（退出码 ${report.containerState.exitCode}）`);
    }
    if (report.nextSteps?.length) {
      lines.push('');
      lines.push('下一步：');
      for (const item of report.nextSteps) lines.push(`  → ${item}`);
    }
    if (report.failedAt === 'build' && report.buildLog) {
      lines.push('');
      lines.push('构建日志（最后几行）：');
      for (const line of String(report.buildLog).split('\n').filter((item) => item.trim()).slice(-12)) lines.push(`  ${line}`);
    }
    if (report.containerLog) {
      lines.push('');
      lines.push('容器日志（摘要）：');
      for (const line of String(report.containerLog).split('\n').slice(-10)) lines.push(`  ${line}`);
    }
  }
  return lines.join('\n');
}
