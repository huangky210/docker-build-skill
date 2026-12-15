import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

export async function version() {
  return JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
}

function probe(cwd, name, args) {
  return new Promise(resolve => {
    execFile(name, args, { cwd, timeout: 10000, windowsHide: true, maxBuffer: 65536 },
      (error, stdout) => {
        if (error) return resolve({ ok: false, reason: error.code === 'ENOENT' ? '未找到可执行文件' : '无法连接或读取版本' });
        const found = stdout.match(/\b\d+\.\d+(?:\.\d+)?\b/)?.[0];
        resolve(found ? { ok: true, version: found } : { ok: false, reason: '无法识别版本' });
      });
  });
}

// Probe optional tools only when the user explicitly asks. Never run in the project directory.
export async function doctor() {
  const cwd = await mkdtemp(path.join(tmpdir(), 'tc-doctor-'));
  try {
    const node = { ok: Number(process.versions.node.split('.')[0]) >= 18, version: process.versions.node };
    const [docker, trivy] = await Promise.all([
      probe(cwd, 'docker', ['version', '--format', '{{.Server.Version}}']),
      probe(cwd, 'trivy', ['--version']),
    ]);
    return { version: await version(), ok: node.ok, node, docker, trivy,
      available: { privacy: node.ok, vuln: node.ok && trivy.ok, build: node.ok && docker.ok, scan: node.ok && docker.ok && trivy.ok } };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function renderDoctor(status) {
  return ['docker-build ' + status.version, ...['node', 'docker', 'trivy'].map(name =>
    name + '  ' + (status[name].version || status[name].reason)),
    '可用命令  ' + Object.keys(status.available).filter(key => status.available[key]).join('  '),
    ...(!status.docker.ok ? ['构建和已有镜像扫描需要安装并启动 Docker。'] : []),
    ...(!status.trivy.ok ? ['依赖漏洞扫描和已有镜像扫描需要将 Trivy 加入 PATH。'] : []),
  ].join('\n');
}
