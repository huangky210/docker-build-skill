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
import { buildImage, abortBuild } from './build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// HERE = src/imagebuild，静态页面在 toolchain/web-build
const WEB_DIR = path.join(HERE, '..', '..', 'web-build');
const OVERRIDABLE_KEYS = new Set(FIELDS.map((def) => def.key));

/** 内存里的任务表。单用户本地工具，不落盘。 */
const jobs = new Map();
let seq = 0;

// 浏览器上传的压缩包：落到独立临时目录，记在内存里；TTL 到期或显式清理时删除。
const uploads = new Map(); // 临时文件绝对路径 → { dir, name, size, createdAt }
const UPLOAD_MAX_BYTES = 512 * 1024 * 1024;
const UPLOAD_TTL_MS = 2 * 60 * 60 * 1000;
const UPLOAD_EXT = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i;

async function cleanupUploads({ all = false } = {}) {
  const now = Date.now();
  for (const [target, meta] of [...uploads.entries()]) {
    if (!all && now - meta.createdAt < UPLOAD_TTL_MS) continue;
    uploads.delete(target);
    await rm(meta.dir, { recursive: true, force: true }).catch(() => {});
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
    hasDockerfile: plan.hasDockerfile,
    items: plan.items.map((item) => ({
      key: item.key, label: item.label, group: item.group, groupLabel: item.groupLabel,
      value: item.value, source: item.source,
      status: item.status, required: item.required, overridable: Boolean(item.overridable),
      keyField: Boolean(item.keyField), desc: item.desc,
    })),
    groups: plan.groups.map((group) => ({
      id: group.id, label: group.label, desc: group.desc,
      items: group.items.map((item) => item.key),
    })),
    toConfirm: plan.items.filter((item) => item.status === 'confirm').map((item) => item.key),
    missing: plan.items.filter((item) => item.status === 'missing').map((item) => item.key),
    healthCandidates: plan.healthCandidates || [],
    notes: plan.notes,
    ignoredOverrides: plan.ignoredOverrides || [],
    coverage: plan.coverage || null,
    stackRoot: plan.stackRoot || '',
  };
}

/** 接受所有已知字段的人工覆盖（含依赖清单、语言、扫描报告等）。 */
function overridesFrom(body) {
  const overrides = {};
  for (const [key, value] of Object.entries(body.overrides || {})) {
    if (OVERRIDABLE_KEYS.has(key) && value !== undefined) overrides[key] = value;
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
    steps: report.steps,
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
  job.lines.push(String(line));
  if (job.lines.length > 2000) job.lines.splice(0, job.lines.length - 2000);
  for (const res of job.listeners) res.write(`data: ${JSON.stringify({ line: String(line) })}\n\n`);
}

function finish(job, status, report) {
  job.status = status;
  job.report = report ? reportPayload(report) : null;
  for (const res of job.listeners) {
    res.write(`data: ${JSON.stringify({ done: true, status, report: job.report })}\n\n`);
    res.end();
  }
  job.listeners.clear();
}

async function runJob(job, { path: sourcePath, overrides, envFile, skipSmoke, noCache }) {
  let prepared = null;
  try {
    prepared = await prepareSource(sourcePath);
    const scan = await scanSource(prepared.dir);
    const plan = buildPlan({ scan, overrides, sourceLabel: prepared.archive || sourcePath });
    const blockers = validatePlan(plan);
    if (blockers.length) {
      finish(job, 'need-input', { ok: false, failedAt: 'plan', steps: [], nextSteps: blockers });
      return;
    }
    job.plan = planPayload(plan);
    job.planInternal = plan;
    job.envFile = envFile || null;
    pushLog(job, `开始构建 → ${plan.value('tag')}（${plan.value('platform')}）`);
    const report = await buildImage({ plan, envFile: envFile || null, skipSmoke: Boolean(skipSmoke), noCache: Boolean(noCache), onLog: (line) => pushLog(job, line) });
    if (job.cancelled) { finish(job, 'cancelled', report); return; }
    finish(job, report.ok ? 'done' : 'failed', report);
  } catch (error) {
    if (job.cancelled) { finish(job, 'cancelled', null); return; }
    pushLog(job, `✗ ${error.message}`);
    finish(job, 'failed', { ok: false, failedAt: 'error', steps: [], nextSteps: [error.message] });
  } finally {
    await prepared?.cleanup?.();
  }
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 }); }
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
export function createBuildServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      // 只允许本机访问：避免把能跑 docker 的接口暴露到网络上
      const origin = req.headers.origin;
      if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return json(res, 403, { error: '只接受本机请求' });

      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);

      // 浏览器上传压缩包：落临时目录，返回绝对路径交给 /api/plan 与 /api/build
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        await cleanupUploads();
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
        await writeFile(target, file.content);
        uploads.set(target, { dir, name: safeName, size: file.content.length, createdAt: Date.now() });
        return json(res, 200, { ok: true, path: target, name: safeName, size: file.content.length });
      }

      // 扫描：只读，不构建
      if (req.method === 'POST' && url.pathname === '/api/plan') {
        const body = await readBody(req);
        const sourcePath = String(body.path || '').trim();
        if (!sourcePath) return json(res, 400, { error: '需要代码目录或压缩包路径' });
        const prepared = await prepareSource(sourcePath);
        try {
          const scan = await scanSource(prepared.dir);
          const plan = buildPlan({ scan, overrides: overridesFrom(body), sourceLabel: prepared.archive || sourcePath });
          return json(res, 200, { ok: true, plan: planPayload(plan), blockers: validatePlan(plan) });
        } finally {
          await prepared.cleanup?.();
        }
      }

      // 构建：立即返回 jobId，日志走 SSE
      if (req.method === 'POST' && url.pathname === '/api/build') {
        const body = await readBody(req);
        const sourcePath = String(body.path || '').trim();
        if (!sourcePath) return json(res, 400, { error: '需要代码目录或压缩包路径' });
        if (body.overrides?.platform && !PLATFORMS.includes(body.overrides.platform)) return json(res, 400, { error: `平台只能是 ${PLATFORMS.join(' / ')}` });
        if (body.envFile) {
          const info = await stat(String(body.envFile)).catch(() => null);
          if (!info?.isFile()) return json(res, 400, { error: `env 文件不存在或不是文件：${body.envFile}` });
        }
        seq += 1;
        const job = { id: `job-${seq}`, status: 'running', lines: [], listeners: new Set(), startedAt: Date.now(), cancelled: false };
        jobs.set(job.id, job);
        // 不 await：构建在后台跑，接口立刻返回
        runJob(job, { path: sourcePath, overrides: overridesFrom(body), envFile: body.envFile || null, skipSmoke: body.skipSmoke, noCache: body.noCache });
        return json(res, 202, { jobId: job.id });
      }

      const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(events|cancel|decide))?$/.exec(url.pathname);
      if (jobMatch) {
        const job = jobs.get(jobMatch[1]);
        if (!job) return json(res, 404, { error: '任务不存在' });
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
          job.cancelled = true;
          await abortBuild();
          pushLog(job, '⏸ 已中断，正在清理（停容器 / 删临时上下文）…');
          finish(job, 'cancelled', job.report || null);
          return json(res, 200, { ok: true, status: 'cancelled' });
        }
        if (action === 'decide' && req.method === 'POST') {
          if (job.status === 'running') return json(res, 409, { error: '任务还在运行' });
          const body = await readBody(req);
          const decision = String(body.action || '');
          if (decision === 'abort') {
            // 任务链结束：如果源码是上传的压缩包，顺便清掉临时文件
            const sourcePath = job.plan?.source;
            if (sourcePath && uploads.has(sourcePath)) {
              const meta = uploads.get(sourcePath);
              uploads.delete(sourcePath);
              await rm(meta.dir, { recursive: true, force: true }).catch(() => {});
            }
            return json(res, 200, { ok: true, status: job.status });
          }
          if (body.envFile) {
            const info = await stat(String(body.envFile)).catch(() => null);
            if (!info?.isFile()) return json(res, 400, { error: `env 文件不存在或不是文件：${body.envFile}` });
          }
          // 重试：沿用「原始扫描 + 用户改过的字段」；只把人工编辑过的字段带过去，
          // 避免把未改过的自动推断值当成人工覆盖（否则会改变系统包/Python 包的安装语义）。
          const base = job.plan || {};
          const edited = new Set(base.edited || []);
          const overrides = {};
          for (const item of base.items || []) {
            if (item.key === 'source') continue; // 源码路径由 base.source 决定
            // healthPath 为 null 表示「用 TCP 探活」，必须显式传空串，否则会被扫描值覆盖回去
            if (item.key === 'healthPath') { overrides.healthPath = item.value === null || item.value === undefined ? '' : item.value; continue; }
            if (edited.has(item.key)) overrides[item.key] = item.value;
          }
          if (decision === 'retry-health') overrides.healthPath = body.healthPath === undefined ? overrides.healthPath : body.healthPath;
          if (decision === 'retry-env') { /* 仅换 env 文件，其它不变 */ }
          if (decision === 'skip-smoke') { /* 标记跳过探活 */ }
          seq += 1;
          const next = { id: `job-${seq}`, status: 'running', lines: [], listeners: new Set(), startedAt: Date.now(), cancelled: false };
          jobs.set(next.id, next);
          const sourcePath = job.plan?.source || body.path;
          if (!sourcePath) return json(res, 400, { error: '找不到源码路径，请重新扫描' });
          runJob(next, {
            path: sourcePath,
            overrides,
            envFile: decision === 'retry-env' ? (body.envFile || job.envFile) : job.envFile,
            skipSmoke: decision === 'skip-smoke',
            noCache: Boolean(body.noCache),
          });
          return json(res, 202, { jobId: next.id });
        }
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      const message = String(error.message || error);
      const badInput = /路径不存在|既不是目录|不是目录|解压失败|需要代码目录/.test(message);
      return json(res, error.statusCode || (badInput ? 400 : 500), { error: message });
    }
  });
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
  return { server, port: server.address().port, url: `http://${host}:${server.address().port}` };
}

export const _internals = { jobs, uploads, FIELDS, cleanupUploads };
