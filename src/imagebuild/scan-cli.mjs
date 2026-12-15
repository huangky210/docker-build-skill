import { docker } from '../runtime.mjs';
import { scanImage, validateScanOptions } from './image-scan.mjs';

const flags = ['scan-scanners', 'scan-fail-on', 'scan-output', 'scan-sbom'];

export async function requestedScan(options, sourceDir, protectedFiles = []) {
  if (!options.scan) {
    if (flags.some((name) => options[name] != null)) throw new Error('构建时使用 --scan-* 参数需要同时指定 --scan');
    return null;
  }
  const request = { sourceDir, protectedFiles, scanScanners: options['scan-scanners'],
    scanFailOn: options['scan-fail-on'], scanOutput: options['scan-output'], scanSbom: options['scan-sbom'] };
  await validateScanOptions(request);
  return request;
}

export { scanDetail } from './image-scan.mjs';

export async function cmdScan(image, options) {
  if (!image || /[\s\0]/.test(image) || image.startsWith('-')) throw new Error('用法：tc scan <本地镜像标签或 ID> [--json]');
  for (const key of Object.keys(options)) {
    if (!['json', ...flags].includes(key)) throw new Error('tc scan 不支持 --' + key);
  }
  const settings = await requestedScan({ ...options, scan: true });
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    // image inspect is local-only. Pass the immutable ID to every scanner call.
    const result = await docker(['image', 'inspect', '--format', '{{.Id}}', image], { signal, timeoutMs: 30000 })
      .catch(() => { throw new Error('无法确认本地镜像，请检查镜像标签、ID 和 Docker 连接'); });
    const imageId = result.tail.trim().split('\n').at(-1);
    const scan = await scanImage(imageId, { ...settings, signal });
    signal.throwIfAborted();
    return { ok: scan.ok, imageId, scan, failedAt: scan.ok ? null : 'scan' };
  } catch (error) {
    if (signal.aborted) return { ok: false, cancelled: true, failedAt: 'cancelled' };
    throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
