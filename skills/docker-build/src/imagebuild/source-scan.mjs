import { prepareSource } from './scan.mjs';
import { publish, validateScanOptions, inspectSourceVulnerabilities } from './image-scan.mjs';
import { inspectSourcePrivacy } from './source-privacy.mjs';

const severity = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const modes = new Map([['privacy', inspectSourcePrivacy], ['vuln', inspectSourceVulnerabilities]]);

// Never enter project analysis, Docker, a build hook or the other scanner here.
export async function inspectSource(mode, input, { signal, scanFailOn, scanOutput } = {}) {
  if (!modes.has(mode) || typeof input !== 'string' || !input.trim()) throw new Error('请指定隐私或漏洞扫描以及源码目录或压缩包路径');
  const request = { scanScanners: mode === 'privacy' ? 'secret' : 'vuln', scanFailOn, scanOutput };
  signal?.throwIfAborted();
  const prepared = await prepareSource(input, { signal, keepArchiveRoot: true }).catch(() => {
    throw new Error('无法读取源码，请检查目录、压缩包格式及解压工具');
  });
  try {
    const { failOn, output } = await validateScanOptions({
      ...request, sourceDir: prepared.dir, protectedFiles: [prepared.archive],
    });
    const { findings, coverage } = await modes.get(mode)(prepared.dir, { signal }).catch(error => {
      signal?.throwIfAborted();
      throw new InspectionError(error.code ? '无法读取待扫描文件' : error.message);
    });
    signal?.throwIfAborted();
    const counts = Object.fromEntries(severity.map(level => [level, 0]));
    for (const finding of findings) counts[finding.severity] += 1;
    const thresholdHit = failOn !== 'NONE' && severity.slice(severity.indexOf(failOn)).some(level => counts[level]);
    const blocked = failOn !== 'NONE' && (thresholdHit || coverage.partial);
    const report = {
      ok: !blocked, mode, status: blocked ? 'blocked' : coverage.partial ? 'partial' : 'completed',
      failOn, thresholdHit, summary: { total: findings.length, counts }, coverage, findings,
    };
    if (output) await publish(output, report, signal).catch(() => { throw new Error('无法保存扫描报告，请核对目录权限'); });
    // Limit interactive output. The external JSON contains all collected results.
    return { ...report, findings: findings.slice(0, 100), truncated: findings.length > 100 };
  } finally {
    await prepared.cleanup();
  }
}

class InspectionError extends Error {}

export async function cmdInspect(mode, input, options) {
  if (Object.keys(options).some(key => !['json', 'source', 'path', 'scan-fail-on', 'scan-output'].includes(key))) {
    throw new Error('独立扫描只支持路径、--json、--scan-fail-on 和 --scan-output');
  }
  const paths = [input, options.source, options.path].filter(value => value != null);
  if (paths.length !== 1) throw new Error('请指定一个源码目录或压缩包');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    return await inspectSource(mode, paths[0], { signal: controller.signal,
      scanFailOn: options['scan-fail-on'], scanOutput: options['scan-output'] });
  } catch (error) {
    if (controller.signal.aborted) return { ok: false, mode, cancelled: true, status: 'cancelled' };
    if (!(error instanceof InspectionError)) throw error;
    return { ok: false, mode, status: 'error', error: error.message };
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

export function renderInspection(report) {
  if (report.cancelled) return '已中断扫描';
  if (report.error) return report.error;
  const { coverage, mode, summary } = report;
  const lines = [mode === 'privacy' ? '源码隐私扫描 · 已检查 ' + coverage.scanned + ' 个文本文件'
    : '依赖漏洞扫描 · 已分析 ' + coverage.analyzed + ' 份依赖清单，' + coverage.packages + ' 个包'];
  lines.push('发现 ' + (coverage.truncated ? '至少 ' : '') + summary.total + ' 项');
  for (const item of report.findings) {
    lines.push([item.severity, item.rule, item.target + (item.line ? ':' + item.line : ''),
      item.package, item.installed, item.fixed && '修复版本 ' + item.fixed].filter(Boolean).join('  '));
  }
  if (report.truncated) lines.push('只显示前 100 项，使用 --scan-output 保存已收集的明细。');
  if (mode === 'privacy') {
    const names = { directories: '排除目录', links: '链接', special: '特殊文件', binary: '二进制文件', oversized: '过大文件', unreadable: '不可读' };
    const skipped = Object.entries(coverage.skipped).filter(([, n]) => n > 0);
    if (skipped.length) lines.push('跳过 ' + skipped.map(([key, n]) => names[key] + ' ' + n).join('，'));
  } else if (coverage.partial) {
    lines.push('发现清单 ' + coverage.manifests + '，跳过 ' + coverage.skipped + '，缺少锁文件 ' + coverage.missingLocks + '，未锁定版本 ' + coverage.unpinned);
  }
  if (coverage.partial) lines.push('覆盖不完整，请核对跳过的文件或依赖。');
  if (!report.ok) lines.push('未通过检查，原因是' + (report.thresholdHit ? '命中 ' + report.failOn + ' 或更高等级。' : '覆盖不完整。'));
  return lines.join('\n');
}
