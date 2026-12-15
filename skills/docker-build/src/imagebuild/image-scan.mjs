// Opt-in local image scanning. Never pass scanner output through a log collector:
// stderr, ImageConfig, Match and Code can all contain original credentials.
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectDependencies, DependencyError } from './source-vuln.mjs';
import { redactSecrets } from '../redaction.mjs';

const levels = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const maxFindings = 100;
const maxBuffer = 64 * 1024 * 1024;
class ScanError extends Error {}

function policy({ scanScanners = 'vuln,secret', scanFailOn = 'none' }) {
  const scanners = typeof scanScanners === 'string' ? scanScanners.toLowerCase().split(',').map((s) => s.trim()) : [];
  if (!scanners.length || scanners.some((s) => !['vuln', 'secret'].includes(s)) || new Set(scanners).size !== scanners.length) {
    throw new ScanError('--scan-scanners 需要 vuln、secret 或 vuln,secret');
  }
  const failOn = typeof scanFailOn === 'string' && scanFailOn.toUpperCase();
  if (failOn !== 'NONE' && !levels.includes(failOn)) {
    throw new ScanError('--scan-fail-on 需要 none、unknown、low、medium、high 或 critical');
  }
  return { scanners, failOn };
}

function normalized(file) {
  return ['darwin', 'win32'].includes(process.platform) ? file.normalize('NFC').toLowerCase() : file;
}
function inside(base, file) {
  const rel = path.relative(normalized(base), normalized(file));
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// The destination parent must already exist, just like --save. Resolve its
// symlinks even if the output or a protected future tar does not exist yet.
async function destination(file) {
  if (typeof file !== 'string' || !file.trim() || /[\0\r\n]/.test(file) || file.endsWith(path.sep)) {
    throw new ScanError('--scan-output 和 --scan-sbom 需要文件路径');
  }
  const target = path.resolve(file);
  const parent = await realpath(path.dirname(target));
  return path.join(parent, path.basename(target));
}

export async function validateScanOptions(options = {}) {
  const selected = policy(options);
  const { scanOutput, scanSbom, sourceDir, protectedFiles = [] } = options;
  if (scanOutput == null && scanSbom == null) return selected;
  try {
    const reserved = new Set();
    for (const file of protectedFiles.filter(Boolean)) {
      reserved.add(normalized(await destination(file)));
      const resolved = await realpath(file).catch(() => null);
      if (resolved) reserved.add(normalized(resolved));
    }
    const root = sourceDir && await realpath(sourceDir);
    for (const [key, file] of [['output', scanOutput], ['sbom', scanSbom]]) {
      if (file == null) continue;
      const target = await destination(file);
      if (root && (inside(root, target) || inside(path.resolve(sourceDir), path.resolve(file)))) {
        throw new ScanError('扫描报告和 SBOM 必须保存在源码目录之外');
      }
      if (reserved.has(normalized(target))) throw new ScanError('扫描报告、SBOM、镜像和凭据文件不能使用相同路径');
      const info = await lstat(target).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info && (!info.isFile() || info.nlink > 1)) throw new ScanError('扫描输出不能覆盖目录、符号链接或硬链接');
      selected[key] = target;
      reserved.add(normalized(target));
    }
    return selected;
  } catch (error) {
    if (error instanceof ScanError) throw error;
    throw new ScanError('无法核验扫描输出路径，请检查父目录是否已存在及访问权限');
  }
}

function scannerEnv(cwd) {
  // Avoid a project-local trivy.yaml / .trivyignore, TRIVY_SERVER, output
  // plugins and unrelated API keys. Retain Docker client and DB cache settings.
  const keep = /^(?:PATH|PATHEXT|SYSTEMROOT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_(?:CONFIG|RUNTIME|CACHE)_DIR|XDG_CONFIG_HOME|XDG_CACHE_HOME|DOCKER_(?:HOST|CONFIG|CONTEXT|TLS_VERIFY|CERT_PATH)|HTTPS?_PROXY|NO_PROXY|SSL_CERT_(?:FILE|DIR))$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
  if (process.env.TRIVY_CACHE_DIR) env.TRIVY_CACHE_DIR = path.resolve(process.env.TRIVY_CACHE_DIR);
  return { ...env, TMPDIR: cwd, TMP: cwd, TEMP: cwd };
}

async function trivy(imageId, scanners, cwd, signal) {
  const args = [
    'image', '--image-src', 'docker', '--cache-backend', 'memory',
    '--disable-telemetry', '--skip-version-check', '--offline-scan', '--quiet', '--timeout', '10m',
    '--format', ...(scanners ? ['json', '--scanners', scanners.join(','), '--list-all-pkgs=false'] : ['cyclonedx']),
    imageId,
  ];
  return executeTrivy(args, { cwd, signal, env: scannerEnv(cwd) });
}

async function executeTrivy(args, { cwd, signal, env, executable = 'trivy' }) {
  signal?.throwIfAborted();
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(executable, args, {
      cwd, env, maxBuffer, timeout: 660_000, killSignal: 'SIGKILL', windowsHide: true,
    }, (error, output) => {
      signal?.removeEventListener('abort', cancel);
      if (!error) return resolve(output);
      let message = args[0] === 'fs'
        ? 'Trivy 依赖扫描失败，请检查版本、清单格式和漏洞数据库可用性'
        : 'Trivy 扫描失败，请检查版本、Docker 连接和数据库可用性';
      if (error.code === 'ENOENT') message = '未找到 Trivy，请先安装可信版本并加入 PATH';
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') message = 'Trivy 输出超过 64 MiB，无法完成扫描';
      else if (error.killed) message = 'Trivy 扫描超时或被中断';
      reject(new ScanError(message));
    });
    const cancel = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', cancel, { once: true });
  });
  signal?.throwIfAborted();
  try { return JSON.parse(stdout); }
  catch { throw new ScanError('Trivy 未返回有效的 JSON，无法确认扫描结果'); }
}

export async function inspectSourceVulnerabilities(root, { signal } = {}) {
  signal?.throwIfAborted();
  try {
    return await inspectDependencies(root, signal, executeTrivy);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ScanError || error instanceof DependencyError) throw error;
    throw new ScanError('无法读取依赖清单或创建临时扫描目录，请检查权限与磁盘空间');
  }
}

function text(value, match) {
  if (typeof value !== 'string' || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value) ||
      (typeof match === 'string' && match && value.includes(match))) return '[REDACTED]';
  return redactSecrets(value);
}

// A positive projection, never a copy of a scanner record with known fields
// removed. Trivy omits Results when there are no findings or scanned packages.
export function summarizeScan(raw, imageId, { scanners, failOn }) {
  const malformed = () => { throw new ScanError('Trivy 返回的数据结构不完整，无法确认扫描结果'); };
  if (raw?.Metadata?.ImageID !== imageId) throw new ScanError('无法核验 Trivy 报告中的本地镜像 ID');
  if (raw.SchemaVersion !== 2 || (raw.Results !== undefined && !Array.isArray(raw.Results))) malformed();
  const summary = { vulnerabilities: 0, secrets: 0, bySeverity: Object.fromEntries(levels.map((s) => [s, 0])) };
  const findings = [];
  for (const result of raw.Results || []) {
    if (typeof result?.Target !== 'string') malformed();
    for (const [field, kind] of [['Secrets', 'secret'], ['Vulnerabilities', 'vuln']]) {
      if (result[field] === undefined) continue;
      if (!Array.isArray(result[field]) || (!scanners.includes(kind) && result[field].length)) malformed();
      for (const item of result[field]) {
        const severity = item?.Severity;
        const rule = kind === 'secret' ? item?.RuleID : item?.VulnerabilityID;
        if (!levels.includes(severity) || typeof rule !== 'string' || !rule) malformed();
        summary.bySeverity[severity]++;
        const finding = { kind, severity, rule: text(rule, item.Match), target: text(result.Target, item.Match) };
        if (kind === 'secret') {
          summary.secrets++;
          if (Number.isSafeInteger(item.StartLine) && item.StartLine > 0) finding.line = item.StartLine;
        } else {
          summary.vulnerabilities++;
          finding.package = text(item.PkgName);
          finding.installed = text(item.InstalledVersion);
          if (item.FixedVersion) finding.fixed = text(item.FixedVersion);
        }
        findings.push(finding);
      }
    }
  }
  findings.sort((a, b) => levels.indexOf(b.severity) - levels.indexOf(a.severity));
  const blocked = failOn !== 'NONE' && levels.slice(levels.indexOf(failOn)).some((s) => summary.bySeverity[s]);
  return {
    ok: !blocked, status: blocked ? 'blocked' : 'passed', imageId, scanners, failOn, summary, findings,
    ...(blocked && { error: '存在达到或超过 ' + failOn + ' 阈值的发现，已阻断交付' }),
  };
}

// Publish each complete file atomically with owner-only POSIX permissions.
export async function publish(file, value, signal) {
  const dir = await mkdtemp(path.join(path.dirname(file), '.tc-scan-'));
  try {
    const staged = path.join(dir, 'scan.json');
    await writeFile(staged, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, signal });
    if (process.platform !== 'win32') await chmod(staged, 0o600);
    signal?.throwIfAborted();
    await rename(staged, file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function scanImage(imageId, options = {}) {
  const { signal } = options;
  let cwd;
  try {
    signal?.throwIfAborted();
    if (typeof imageId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(imageId)) {
      throw new ScanError('扫描需要已核验的本地镜像完整 SHA-256 ID');
    }
    const settings = await validateScanOptions(options);
    cwd = await mkdtemp(path.join(tmpdir(), 'tc-trivy-'));
    const report = summarizeScan(await trivy(imageId, settings.scanners, cwd, signal), imageId, settings);
    const sbom = settings.sbom && await trivy(imageId, null, cwd, signal);
    if (settings.sbom && (sbom?.bomFormat !== 'CycloneDX' || typeof sbom.specVersion !== 'string')) {
      throw new ScanError('Trivy 未返回有效的 CycloneDX SBOM');
    }
    if (settings.output) await publish(settings.output, report, signal);
    if (settings.sbom) await publish(settings.sbom, sbom, signal);
    return { ...report, findings: report.findings.slice(0, maxFindings), truncated: report.findings.length > maxFindings };
  } catch (error) {
    signal?.throwIfAborted();
    return { ok: false, status: 'error', error: error instanceof ScanError ? error.message : '无法执行扫描或保存扫描产物，请检查权限与磁盘空间' };
  } finally {
    if (cwd) await rm(cwd, { force: true, recursive: true }).catch(() => {});
  }
}

export function scanDetail(scan) {
  if (!scan.summary) return scan.error || '无法完成扫描';
  const { vulnerabilities, secrets } = scan.summary;
  const result = '漏洞 ' + vulnerabilities + '，疑似密钥 ' + secrets + '，阻断阈值 ' + scan.failOn;
  return scan.error ? scan.error + '（' + result + '）' : result;
}
