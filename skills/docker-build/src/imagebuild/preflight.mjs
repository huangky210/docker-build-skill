import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { inspectPrivacy } from './privacy.mjs';

export async function applyPrivacy(plan, { envFile, secrets = [], signal, privacyStrict, allowSensitive, save, archive }) {
  const { sensitiveFiles, notes, blockers } = await inspectPrivacy(plan.sourceDir, plan, {
    envFile, secretFiles: secrets.map((entry) => entry.file), signal, privacyStrict, allowSensitive,
  });
  if (save) {
    const target = path.resolve(save);
    const parent = await realpath(path.dirname(target)).catch(() => path.dirname(target));
    const file = path.join(parent, path.basename(target));
    const info = await lstat(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && (!info.isFile() || info.nlink > 1)) throw new Error('--save 不能覆盖目录、符号链接或硬链接');
    const normalize = (p) => ['darwin', 'win32'].includes(process.platform) ? p.normalize('NFC').toLowerCase() : p;
    const relative = path.relative(normalize(await realpath(plan.sourceDir)), normalize(file));
    if (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) {
      if (info && !/\.tar$/i.test(file)) throw new Error('--save 不能覆盖源码目录中的已有非 tar 文件');
      notes.push('导出 tar 位于源码目录内，后续构建可能打包旧镜像。建议将 --save 指向源码外。');
    }
    for (const input of [archive, envFile, ...secrets.map((entry) => entry.file)].filter(Boolean)) {
      const original = await realpath(input);
      if (normalize(file) === normalize(original) || normalize(target) === normalize(path.resolve(input))) {
        throw new Error('--save 不能覆盖源码压缩包、运行时环境文件或构建凭据');
      }
    }
  }
  plan.sensitiveFiles = sensitiveFiles;
  plan.notes = [...new Set([...(plan.notes || []), ...notes])];
  return blockers;
}
