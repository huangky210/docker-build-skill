// Only pass config files to BuildKit. Never turn their contents into a build
// argument, a Dockerfile instruction, a command-line value or a plan field.
import { redactSecrets } from '../redaction.mjs';
import path from 'node:path';
import { access, constants, realpath, stat, readFile } from 'node:fs/promises';

const mounts = {
  npmrc: ['node', '/root/.npmrc'],
  pipconf: ['python', '/etc/pip.conf'],
  'maven-settings': ['maven', '/root/.m2/settings.xml'],
  'gradle-properties': ['gradle', '/root/.gradle/gradle.properties'],
};

export function runtimeNetwork(name) {
  if (name == null) return null;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name) || /^(host|none)$/i.test(name)) {
    throw new Error('--network 需要一个已有的 Docker 网络名称，不支持 host、none 或共享容器网络模式');
  }
  return name;
}

export async function buildInputs(plan, network, specs = []) {
  const secrets = [];
  if (!Array.isArray(specs)) throw new Error('--build-secret 需要配置标识和文件路径');
  for (const spec of specs) {
    const at = typeof spec === 'string' ? spec.indexOf('=') : -1;
    const id = at > 0 ? spec.slice(0, at) : '';
    if (!Object.hasOwn(mounts, id) || !spec.slice(at + 1).trim() || /[\0\r\n,]/.test(spec)) {
      throw new Error('--build-secret 请用 npmrc、pipconf、maven-settings 或 gradle-properties 加 = 和外部文件路径，路径不能含逗号');
    }
    if (secrets.some((s) => s.id === id)) throw new Error('--build-secret 重复指定 ' + id);
    const [manager] = mounts[id];
    if (plan.hasDockerfile || (plan.stack === 'java' ? plan.manager : plan.stack) !== manager ||
        (id === 'npmrc' && plan.manager === 'yarn') ||
        (plan.stack === 'java' ? !plan.value('buildCommand') : !plan.value('installCommand') || plan.pythonEdited)) {
      throw new Error('--build-secret ' + id + ' 与当前自动模板或依赖安装步骤不匹配');
    }
    const file = await realpath(spec.slice(at + 1)).catch(() => null);
    if (!file || /[,\r\n]/.test(file) || !(await stat(file).catch(() => null))?.isFile()) {
      throw new Error('--build-secret ' + id + ' 需要真实可读的外部配置文件');
    }
    try { await access(file, constants.R_OK); }
    catch { throw new Error('--build-secret ' + id + ' 配置文件不可读'); }
    const rel = path.relative(await realpath(plan.sourceDir), file);
    if (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) {
      throw new Error('--build-secret 的凭据必须放在源码目录之外');
    }
    secrets.push({ id, file });
  }
  return { network: runtimeNetwork(network), secrets };
}

export function secretRun(instruction, ids) {
  if (!ids.length) return instruction;
  const flags = ids.map((id) => {
    if (!Object.hasOwn(mounts, id)) throw new Error('不支持的构建配置');
    return '--mount=type=secret,id=' + id + ',target=' + mounts[id][1] + ',required=true';
  });
  return 'RUN ' + flags.join(' ') + ' ' + instruction.slice(4);
}

// Runtime errors and failing tests may echo a DSN or just its password.
// Process the supplied env file only for an actual run, never during scanning.
export async function runtimeRedactor(file) {
  if (!file) return redactSecrets;
  if (!(await stat(file).catch(() => null))?.isFile()) throw new Error('env 文件不存在或不是文件');
  const values = new Set();
  for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
    const key = line.split('=', 1)[0].trim();
    if (!/^[A-Z_][A-Z_0-9]*$/i.test(key) || !/(?:PASS|PWD|SECRET|TOKEN|KEY|CRED|AUTH|URL|URI|DSN|CONNECTION)/i.test(key)) continue;
    const value = line.includes('=') ? line.slice(line.indexOf('=') + 1) : process.env[key];
    if (!value) continue;
    values.add(value);
    const password = /:\/\/[^/\s@]*?:([^/\s@]+)@/.exec(value)?.[1];
    if (password) {
      values.add(password);
      try { values.add(decodeURIComponent(password)); } catch {}
    }
    for (const match of value.matchAll(/(?:^|[;?&])\s*(?:password|pwd)\s*=\s*([^;&]+)/gi)) values.add(match[1]);
  }
  for (const value of [...values]) values.add(encodeURIComponent(value));
  const ordered = [...values].filter(Boolean).sort((a, b) => b.length - a.length);
  return (text) => {
    for (const value of ordered) text = text.replaceAll(value, '[REDACTED]');
    return redactSecrets(text);
  };
}
