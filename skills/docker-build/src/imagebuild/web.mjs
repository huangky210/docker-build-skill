// docker-build 的 Web 端：一个独立的小服务 + 单页界面。
//
// 与 CLI 完全同一套语义：
//   扫描（不构建）→ 一次性确认/补充 → 构建 + 冒烟 → 失败停下询问 → 随时可中断。
// 不掺进算法交付流水线的工作台，避免两套状态互相干扰。
import http from 'node:http';
import path from 'node:path';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { exists } from '../lib/fs.mjs';
import { prepareSource, scanSource } from './scan.mjs';
import { buildPlan, validatePlan, PLATFORMS, FIELDS } from './plan.mjs';
import { applyPrivacy } from './preflight.mjs';
import { redactSecrets, redactPayload } from '../redaction.mjs';
import { inspectSource, renderInspection } from './source-scan.mjs';
import { validateScanOptions } from './image-scan.mjs';
import { buildInputs, runtimeNetwork, runtimeRedactor } from './inputs.mjs';
import { buildImage, abortBuild } from './build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// HERE = src/imagebuild，静态页面在 toolchain/web-build
const WEB_DIR = path.join(HERE, '..', '..', 'web-build');
const OVERRIDABLE_KEYS = new Set(FIELDS.map((def) => def.key));

/** 内存里的任务表。单用户本地工具，不落盘。 */
const jobs = new Map();
let seq = 0;
// 构建引擎跟踪单组进程和容器。扫描可以并发，构建与重试共用同一把锁。
let activeJob = null;

// 浏览器上传的压缩包：落到独立临时目录，记在内存里；TTL 到期或显式清理时删除。
const uploads = new Map(); // 临时文件绝对路径 → { dir, name, size, createdAt }
const UPLOAD_MAX_BYTES = 512 * 1024 * 1024;
const UPLOAD_TTL_MS = 2 * 60 * 60 * 1000;
const UPLOAD_EXT = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;

async function releaseUpload(target, owner) {
  // 只清理本服务器创建并登记的临时目录，不删除用户提供的本地路径。
  const meta = uploads.get(target);
  if (!meta || meta.owner !== owner) return;
  await rm(meta.dir, { recursive: true, force: true });
  uploads.delete(target);
  for (const job of jobs.values()) {
    if (job.owner === owner && job.options.path === target) job.closed = true;
  }
}

async function cleanupUploads({ all = false, owner } = {}) {
  const now = Date.now();
  for (const [target, meta] of uploads) {
    if ((owner && meta.owner !== owner) || activeJob?.options.path === target) continue;
    if (!all && now - meta.createdAt < UPLOAD_TTL_MS) continue;
    await releaseUpload(target, meta.owner);
  }
}

/** 从 multipart/form-data 请求体里取出文件部分（本地小工具，不引入依赖）。 */
function parseMultipart(buffer, boundary) {
  const marker = Buffer.from(`--${boundary}`);
  const parts = [];
  let from = buffer.indexOf(marker);
  while (from >= 0) {
    const next = buffer.indexOf(marker, from + marker.length);
    if (next < 0) break;
    let part = buffer.subarray(from + marker.length, next);
    if (part[0] === 13 && part[1] === 10) part = part.subarray(2);
    if (part[part.length - 2] === 13 && part[part.length - 1] === 10) part = part.subarray(0, part.length - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const filename = /filename="([^"]*)"/.exec(headers)?.[1] || null;
      const name = /name="([^"]*)"/.exec(headers)?.[1] || '';
      parts.push({ name, filename, content: part.subarray(headerEnd + 4) });
    }
    from = next;
  }
  return parts;
}

async function readBuffer(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error(`上传文件超过上限（${Math.round(limit / 1024 / 1024)} MB）`), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function planPayload(plan) {
  return {
    source: plan.value('source') || plan.sourceDir,
    sourceDir: plan.sourceDir,
    stack: plan.stack,
    stackLabel: plan.items.find((item) => item.key === 'stackLabel')?.value || plan.stack,
    languages: plan.languages || [],
    edited: plan.edited || [],
    hasDockerfile: plan.hasDockerfile, testStage: plan.testStage,
    items: plan.items.map((item) => ({
      key: item.key, label: item.label, group: item.group, groupLabel: item.groupLabel,
      value: item.value, source: item.source,
      status: item.status, required: item.required, overridable: Boolean(item.overridable),
      keyField: Boolean(item.keyField), desc: item.desc, effect: item.effect,
    })),
    groups: plan.groups.map((group) => ({
      id: group.id, label: group.label, desc: group.desc,
      items: group.items.map((item) => item.key),
    })),
    toConfirm: plan.items.filter((item) => item.status === 'confirm').map((item) => item.key),
    missing: plan.items.filter((item) => item.status === 'missing').map((item) => item.key),
    healthCandidates: plan.healthCandidates || [],
    notes: plan.notes, sensitiveFiles: plan.sensitiveFiles,
    ignoredOverrides: plan.ignoredOverrides || [],
    coverage: plan.coverage || null,
    stackRoot: plan.stackRoot || '',
    pythonServer: plan.pythonServer || null,
    service: plan.service || null, module: plan.module, modules: plan.modules,
    services: plan.services || [],
    needsService: Boolean(plan.needsService),
  };
}

/** 接受所有已知字段的人工覆盖（含依赖清单、语言、扫描报告等）。 */
function overridesFrom(body) {
  const overrides = {};
  for (const [key, value] of Object.entries(body.overrides || {})) {
    if (key !== 'source' && OVERRIDABLE_KEYS.has(key) && value !== undefined) overrides[key] = value;
  }
  return overrides;
}

/** 把 CLI 的 report 转成 Web 用的形状（保留决策所需字段）。 */
function reportPayload(report) {
  return {
    ok: report.ok,
    failedAt: report.failedAt || null,
    image: report.tag,
    imageId: report.imageId || null,
    sizeBytes: report.sizeBytes || null,
    platform: report.platform,
    steps: report.steps, scan: report.scan, notes: report.notes, sensitiveFiles: report.sensitiveFiles,
    smoke: report.smoke || null,
    smokeSkipped: Boolean(report.smokeSkipped),
    test: report.test || null,
    missingEnv: report.missingEnv || [],
    containerState: report.containerState || null,
    nextSteps: report.nextSteps || [],
    buildLogTail: report.failedAt === 'build' ? (report.buildLog || '').split('\n').slice(-15).join('\n') : undefined,
    containerLogTail: report.failedAt === 'smoke' ? (report.containerLog || '').split('\n').filter((line) => line.trim()).slice(-10).join('\n') : undefined,
  };
}

function pushLog(job, line) {
  line = (job.redact || redactSecrets)(String(line));
  job.lines.push(line);
  if (job.lines.length > 2000) job.lines.splice(0, job.lines.length - 2000);
  for (const res of job.listeners) res.write(`data: ${JSON.stringify({ line: String(line) })}\n\n`);
}

function finish(job, status, report) {
  job.status = status;
  job.finishedAt = Date.now();
  job.report = report ? redactPayload(reportPayload(report), job.redact) : null;
  delete job.redact;
  for (const res of job.listeners) {
    res.write(`data: ${JSON.stringify({ done: true, status, report: job.report })}\n\n`);
    res.end();
  }
  job.listeners.clear();
}

async function runJob(job, build) {
  const { path: sourcePath, service, module, overrides, envFile, skipSmoke, noCache } = job.options;
  const { signal } = job.controller;
  let prepared, report;
  let status = 'failed';
  const noteCleanup = (error) => pushLog(job, `临时文件清理失败：${error.message}`);
  try {
    job.redact = await runtimeRedactor(envFile);
    prepared = await prepareSource(sourcePath, { signal });
    signal.throwIfAborted();
    const scan = await scanSource(prepared.dir, { service, module });
    signal.throwIfAborted();
    const plan = buildPlan({ scan, overrides, sourceLabel: prepared.archive || sourcePath });
    const { privacyStrict, scanOptions } = job.options;
    const inputs = await buildInputs(plan, job.options.network, job.options.buildSecrets);
    const issues = await applyPrivacy(plan, { ...inputs, envFile, signal, privacyStrict });
    job.retry = { service: plan.service, module: plan.module, healthPath: plan.value('healthPath') };
    job.plan = redactPayload(planPayload(plan), job.redact);
    const blockers = [...validatePlan(plan), ...issues];
    if (blockers.length) {
      status = 'need-input';
      report = { ok: false, failedAt: 'plan', steps: [], nextSteps: blockers };
    } else {
      if (plan.service) pushLog(job, `服务目录：${plan.service}`);
      if (plan.ignoredOverrides?.length) pushLog(job, `以下修改不会生效：${plan.ignoredOverrides.join('、')}`);
      if (noCache) pushLog(job, '无缓存构建（--no-cache）');
      pushLog(job, `开始构建 → ${plan.value('tag')}（${plan.value('platform')}）`);
      if (inputs.network) pushLog(job, '冒烟与测试网络：' + inputs.network);
      if (inputs.secrets.length) pushLog(job, '临时挂载构建配置：' + inputs.secrets.map((s) => s.id).join('、'));
      report = await build({ plan, ...inputs, privacyStrict, scanOptions, envFile, skipSmoke, noCache, signal, onLog: (line) => pushLog(job, line) });
      status = report.ok ? 'done' : 'failed';
    }
  } catch (error) {
    if (!signal.aborted) {
      pushLog(job, `✗ ${error.message}`);
      report = { ok: false, failedAt: 'error', steps: [], nextSteps: [error.message] };
    }
  } finally {
    job.finishing = true;
    if (job.aborting) await job.aborting;
    if (prepared) await prepared.cleanup().catch(noteCleanup);
    if (signal.aborted) {
      status = 'cancelled';
      report = null;
    }
    // 失败时保留压缩包用于重试，终态清理后再发送 SSE 完成消息。
    if (status === 'done' || status === 'cancelled') {
      await releaseUpload(sourcePath, job.owner).catch(noteCleanup);
    } else if (uploads.has(sourcePath)) {
      uploads.get(sourcePath).createdAt = Date.now();
    }
    activeJob = null;
    finish(job, status, report);
  }
}

async function enqueue(owner, build, res, options, previous) {
  if (options.envFile && !(await stat(options.envFile).catch(() => null))?.isFile()) {
    return json(res, 400, { error: `env 文件不存在或不是文件：${options.envFile}` });
  }
  // 检查与占用之间不能 await，以免两个请求同时进入执行阶段。
  if (owner.closing) return json(res, 503, { error: '服务正在关闭' });
  if (activeJob) return json(res, 409, { error: `${activeJob.id} 正在构建或清理，请稍后再试` });
  if (previous?.closed) return json(res, 409, { error: '该次构建已结束或已重试，请查看最新任务' });
  if (previous) previous.closed = true;
  const job = {
    id: `job-${++seq}`, owner, options, controller: new AbortController(),
    status: 'running', lines: [], listeners: new Set(), startedAt: Date.now(),
  };
  activeJob = job;
  jobs.set(job.id, job);
  job.done = runJob(job, build);
  return json(res, 202, { jobId: job.id });
}

async function cancelJob(job, abort) {
  if (!job.controller.signal.aborted && !job.finishing) {
    pushLog(job, '正在中断构建并清理临时资源…');
    job.controller.abort();
    job.aborting = Promise.resolve().then(() => abort())
      .catch((error) => pushLog(job, `中断时清理失败：${error.message}`));
  }
  await job.done;
}

function jsonError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function sourceOptions(body) {
  const source = String(body.path || '').trim();
  if (!source) throw jsonError('需要代码目录或压缩包路径');
  if (body.overrides?.source && String(body.overrides.source).trim() !== source) {
    throw jsonError('源码路径已修改，请先按新路径重新扫描并确认计划');
  }
  if (body.service != null && typeof body.service !== 'string') throw jsonError('服务目录必须为相对路径');
  if (body.module != null && typeof body.module !== 'string') throw jsonError('模块必须为相对目录');
  return { path: source, service: body.service?.trim() || undefined, module: body.module?.trim() || undefined, overrides: overridesFrom(body) };
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(redactPayload(payload)));
}

async function readBody(req) {
  const raw = (await readBuffer(req, 8 * 1024 * 1024)).toString('utf8');
  if (!raw) return {};
  let body;
  try { body = JSON.parse(raw); } catch { throw jsonError('请求体不是合法 JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw jsonError('请求体必须是 JSON 对象');
  return body;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

async function serveStatic(res, urlPath) {
  const file = path.join(WEB_DIR, urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, ''));
  if (!file.startsWith(WEB_DIR)) return json(res, 403, { error: 'forbidden' });
  if (!(await exists(file))) return json(res, 404, { error: 'not found' });
  const ext = path.extname(file);
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(await readFile(file));
}

/** 创建服务（不 listen），便于测试与 `tc build-serve` 复用。 */
export function createBuildServer({ build = buildImage, abort = abortBuild } = {}) {
  const owner = { closing: false };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (owner.closing) return json(res, 503, { error: '服务正在关闭' });
      // 只允许本机访问：避免把能跑 docker 的接口暴露到网络上
      const origin = req.headers.origin;
      if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return json(res, 403, { error: '只接受本机请求' });

      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);

      // 浏览器上传压缩包：落临时目录，返回绝对路径交给 /api/plan 与 /api/build
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        await cleanupUploads({ owner });
        const contentType = String(req.headers['content-type'] || '');
        const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
        if (!contentType.startsWith('multipart/form-data') || !boundary) return json(res, 400, { error: '需要 multipart/form-data 上传' });
        const buffer = await readBuffer(req, UPLOAD_MAX_BYTES);
        const parts = parseMultipart(buffer, boundary[1] || boundary[2]);
        const file = parts.find((part) => part.filename) || parts[0];
        if (!file || !file.filename) return json(res, 400, { error: '没有找到上传的文件（字段名用 file）' });
        const safeName = path.basename(file.filename).replace(/[^A-Za-z0-9._\-]+/g, '_') || 'upload.zip';
        if (!UPLOAD_EXT.test(safeName)) return json(res, 400, { error: '只支持压缩包：.zip / .tar / .tar.gz / .tgz / .tar.bz2 / .tar.xz' });
        if (!file.content.length) return json(res, 400, { error: '上传的文件是空的' });
        const dir = await mkdtemp(path.join(tmpdir(), 'tc-web-upload-'));
        const target = path.join(dir, safeName);
        try {
          await writeFile(target, file.content);
        } catch (error) {
          await rm(dir, { recursive: true, force: true });
          throw error;
        }
        uploads.set(target, { owner, dir, name: safeName, size: file.content.length, createdAt: Date.now() });
        return json(res, 200, { ok: true, path: target, name: safeName, size: file.content.length });
      }

      if (req.method === 'DELETE' && url.pathname === '/api/upload') {
        const { path: target } = await readBody(req);
        if (activeJob?.options.path === target) return json(res, 409, { error: '构建尚未结束' });
        await releaseUpload(target, owner);
        return json(res, 200, { ok: true });
      }

      // 扫描只读，服务切换时丢弃上一份计划的人工覆盖。
      // No build, no client-controlled output path, no image or project scripts.
      if (req.method === 'POST' && url.pathname === '/api/inspect') {
        const body = await readBody(req);
        if (!body || !['privacy', 'vuln'].includes(body.mode) || typeof body.path !== 'string' || !body.path.trim() ||
            Object.keys(body).some(key => !['mode', 'path'].includes(key))) {
          return json(res, 400, { error: '请提供源码路径和扫描类型 privacy 或 vuln' });
        }
        if (owner.inspection) return json(res, 409, { error: '已有扫描正在运行' });
        const controller = new AbortController();
        owner.inspection = controller;
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const report = await inspectSource(body.mode, body.path, { signal: controller.signal });
          if (!res.destroyed) return json(res, 200, { ...report, detail: renderInspection(report) });
        } catch (error) {
          if (!res.destroyed) return json(res, 400, { error: error.code ? '无法读取或扫描指定路径' : error.message });
        } finally {
          res.off('close', cancel);
          delete owner.inspection;
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/plan') {
        const body = await readBody(req);
        const { path: sourcePath, service, module, overrides } = sourceOptions(body);
        const prepared = await prepareSource(sourcePath);
        try {
          const scan = await scanSource(prepared.dir, { service, module });
          const plan = buildPlan({ scan, overrides, sourceLabel: prepared.archive || sourcePath });
          const issues = await applyPrivacy(plan, { privacyStrict: body.privacyStrict === true });
          return json(res, 200, { ok: true, plan: planPayload(plan), blockers: [...validatePlan(plan), ...issues] });
        } finally {
          await prepared.cleanup();
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/build') {
        const body = await readBody(req);
        const options = sourceOptions(body);
        if (options.overrides.platform && !PLATFORMS.includes(options.overrides.platform)) return json(res, 400, { error: `平台只能是 ${PLATFORMS.join(' / ')}` });
        // The web client cannot request arbitrary local output paths.
        const scanOptions = body.scan === true ? { scanScanners: body.scanScanners, scanFailOn: body.scanFailOn } : null;
        if (scanOptions) {
          try { await validateScanOptions(scanOptions); }
          catch (error) { return json(res, 400, { error: error.message }); }
        }
        return await enqueue(owner, build, res, {
          privacyStrict: body.privacyStrict === true, scanOptions,
          ...options, network: runtimeNetwork(body.network), buildSecrets: body.buildSecrets, envFile: String(body.envFile || '').trim() || null,
          skipSmoke: body.skipSmoke === true, noCache: body.noCache === true,
        });
      }

      const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(events|cancel|decide))?$/.exec(url.pathname);
      if (jobMatch) {
        const job = jobs.get(jobMatch[1]);
        if (!job || job.owner !== owner) return json(res, 404, { error: '任务不存在' });
        const action = jobMatch[2];

        if (!action && req.method === 'GET') {
          return json(res, 200, { id: job.id, status: job.status, plan: job.plan || null, report: job.report || null, lines: job.lines.slice(-300) });
        }
        if (action === 'events' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          for (const line of job.lines) res.write(`data: ${JSON.stringify({ line })}\n\n`);
          if (job.status !== 'running') {
            res.write(`data: ${JSON.stringify({ done: true, status: job.status, report: job.report })}\n\n`);
            return res.end();
          }
          job.listeners.add(res);
          req.on('close', () => job.listeners.delete(res));
          return undefined;
        }
        if (action === 'cancel' && req.method === 'POST') {
          if (job !== activeJob || job.finishing) return json(res, 409, { error: '该任务已结束或正在清理' });
          await cancelJob(job, abort);
          return json(res, 200, { ok: true, status: job.status });
        }
        if (action === 'decide' && req.method === 'POST') {
          const body = await readBody(req);
          if (job.closed || !['failed', 'need-input'].includes(job.status)) {
            return json(res, 409, { error: '仅未处理的失败任务可以选择下一步' });
          }
          const decision = body.action;
          if (decision === 'abort') {
            if (activeJob?.options.path === job.options.path) return json(res, 409, { error: '此源码仍在构建中' });
            job.closed = true;
            await releaseUpload(job.options.path, owner);
            return json(res, 200, { ok: true, status: job.status });
          }
          if (!['retry', 'retry-no-cache', 'retry-health', 'retry-env', 'skip-smoke'].includes(decision)) {
            return json(res, 400, { error: '未知重试操作' });
          }
          // 从上次实际提交的参数重建，避免推断依赖变成人工清单。
          const options = { ...job.options, overrides: { ...job.options.overrides } };
          if (job.retry?.service) options.service = job.retry.service;
          if (job.retry?.module) options.module = job.retry.module;
          if (job.retry) options.overrides.healthPath = job.retry.healthPath ?? '';
          if (decision === 'retry-health') {
            if (typeof body.healthPath !== 'string') return json(res, 400, { error: '请提供健康路径，留空表示 TCP' });
            options.overrides.healthPath = body.healthPath.trim();
            options.skipSmoke = false;
          }
          if (decision === 'retry-env') {
            options.envFile = String(body.envFile || '').trim();
            if (!options.envFile) return json(res, 400, { error: '请填写运行时 env 文件路径' });
          }
          if (decision === 'skip-smoke') options.skipSmoke = true;
          if (decision === 'retry-no-cache' || body.noCache === true) options.noCache = true;
          return await enqueue(owner, build, res, options, job);
        }
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      const message = String(error.message || error);
      const badInput = /路径不存在|不是目录|解压失败|需要代码目录|未找到服务|服务目录|--service|--module|--network|workspace/.test(message);
      return json(res, error.statusCode || (badInput ? 400 : 500), { error: message });
    }
  });
  const sweep = setInterval(() => {
    void cleanupUploads({ owner }).catch(console.error);
    for (const [id, job] of jobs) {
      if (job.owner === owner && job !== activeJob && Date.now() - job.finishedAt > UPLOAD_TTL_MS) jobs.delete(id);
    }
  }, 60_000);
  sweep.unref();
  // SIGINT/SIGTERM 调用 shutdown 时先停止构建，再等 SSE 断开和上传文件清理。
  let cleanup, shutdown;
  const release = async () => {
    owner.closing = true;
    clearInterval(sweep);
    if (activeJob?.owner === owner) await cancelJob(activeJob, abort);
    await cleanupUploads({ all: true, owner });
    for (const [id, job] of jobs) if (job.owner === owner) jobs.delete(id);
  };
  server.once('close', () => {
    cleanup = release();
    cleanup.catch(console.error);
  });
  server.shutdown = () => {
    if (shutdown) return shutdown;
    shutdown = (async () => {
      owner.closing = true;
      owner.inspection?.abort();
      const closed = new Promise((resolve) => server.close(resolve));
      if (activeJob?.owner === owner) await cancelJob(activeJob, abort);
      server.closeIdleConnections?.();
      await closed;
      await cleanup;
    })();
    return shutdown;
  };
  return server;
}

/** `tc build-serve`：起服务并打印地址。 */
export async function startBuildServer({ port = 4820, host = '127.0.0.1' } = {}) {
  const server = createBuildServer();
  await new Promise((resolve, reject) => {
    server.once('error', (error) => reject(error.code === 'EADDRINUSE'
      ? Object.assign(new Error(`端口 ${port} 已被占用，换一个：tc build-serve --port <其他端口>`), { code: 'EADDRINUSE' })
      : error));
    server.listen(port, host, resolve);
  });
  return { server, shutdown: server.shutdown, port: server.address().port, url: `http://${host}:${server.address().port}` };
}

export const _internals = { jobs, uploads, FIELDS, cleanupUploads };
