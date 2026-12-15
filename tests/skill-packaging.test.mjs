// docker-build 技能打包：SKILL 结构/协议关键词、审计全绿、CLI 帮助与退出码、README/包元数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, cp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(ROOT, 'skills', 'docker-build');
const INSTALLER = path.join(ROOT, 'bin', 'install-skill.mjs');
const AUDIT = path.join(ROOT, 'scripts', 'audit-skill.mjs');
const CLI = path.join(ROOT, 'bin', 'toolchain.mjs');

function run(args, { env = {}, cwd = ROOT } = {}) {
  return new Promise((resolve) => execFile(process.execPath, args, { cwd, env: { ...process.env, ...env }, timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr, out: `${stdout}${stderr}` })));
}
async function makeHome() {
  const home = await mkdtemp(path.join(tmpdir(), 'db-skill-pack-'));
  for (const dir of ['.agents', '.claude', '.codex', '.gemini']) await mkdir(path.join(home, dir), { recursive: true });
  return home;
}

test('SKILL.md：frontmatter 完整、references 链接有效、协议关键词齐全、保持精简', async () => {
  const text = (await readFile(path.join(SKILL_DIR, 'SKILL.md'), 'utf8')).replace(/\r\n/g, '\n');
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1] || '';
  assert.match(front, /^name: docker-build$/m);
  const desc = /^description: (.+)$/m.exec(front)?.[1] || '';
  for (const word of ['镜像', '构建', '确认', '中断']) assert.ok(desc.includes(word), `description 缺触发词：${word}`);
  assert.doesNotMatch(front, /^when_to_use:/m);
  assert.match(front, /^allowed-tools: Read Bash Glob Grep Write Edit$/m);
  assert.ok(text.split(/\r?\n/).length <= 250, 'SKILL.md 应保持精简（≤250 行）');

  const links = [...text.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 2, 'SKILL 应链接 references');
  assert.ok(links.includes('references/privacy.md'), '需链接隐私与镜像扫描说明');
  for (const link of links) assert.ok(existsSync(path.join(SKILL_DIR, link)), `SKILL 链接失效：${link}`);

  // 协议与最近能力关键词
  for (const word of ['--dry-run', '--json', '--yes', 'confirm', 'missing', 'healthCandidates', 'overridable', '退出码', '130', '中断', '清理',
    '--skip-smoke', '--no-cache', '--runtime-env-file', '--set', '--rm', '--save', '所有字段', '多语言', '前端依赖', '后端依赖', '折叠',
    '上传', '候选', 'NEED_INPUT', 'tc privacy', 'tc vuln', 'tc doctor']) {
    assert.ok(text.includes(word), `SKILL 缺关键词：${word}`);
  }
  // 反向路由
  assert.match(text, /什么时候不要用这个技能/);
});

test('审计装到四宿主后 46/46 通过，能识别已安装副本的改动并返回 JSON', async () => {
  const home = await makeHome();
  try {
    const install = await run([INSTALLER, '--skill', 'docker-build'], { env: { HOME: home } });
    assert.equal(install.code, 0, install.out);
    for (const host of ['.agents', '.claude', '.codex', '.gemini']) {
      assert.ok(existsSync(path.join(home, host, 'skills', 'docker-build', 'SKILL.md')), `缺宿主安装：${host}`);
    }
    const audit = await run([AUDIT], { env: { HOME: home } });
    assert.equal(audit.code, 0, audit.out);
    assert.match(audit.out, /通过 46\/46，缺口 0 项/);

    const json = JSON.parse((await run([AUDIT, '--json'], { env: { HOME: home } })).stdout);
    assert.equal(json.gaps.length, 0);
    assert.equal(json.passed, 46);
    assert.equal(new Set(json.items.map(({ id }) => id)).size, 46);
    assert.deepEqual(json.items.filter(({ group }) => group === '隐私与镜像扫描').map(({ id }) => id), ['V1', 'V2', 'V3']);

    // 审计有牙齿：某宿主装的内容被改 → I1 失败并退出 1
    const target = path.join(home, '.claude', 'skills', 'docker-build', 'SKILL.md');
    const original = await readFile(target, 'utf8');
    await writeFile(target, `${original}\n<!-- tampered -->\n`);
    const bad = await run([AUDIT], { env: { HOME: home } });
    assert.equal(bad.code, 1, '内容不一致时审计应失败');
    assert.match(bad.out, /I1/);
    await writeFile(target, original);
    assert.equal((await run([AUDIT], { env: { HOME: home } })).code, 0);
    await writeFile(path.join(home, '.codex/skills/docker-build/src/doctor.mjs'), '// changed');
    assert.match((await run([AUDIT], { env: { HOME: home } })).out, /codex:src[\\/]doctor.mjs/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('审计能识别隐私说明缺失、导出权限放宽和扫描路径断开', async (t) => {
  const home = await makeHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'toolchain');
  await mkdir(cwd);
  for (const name of ['scripts/audit-skill.mjs', 'skills/docker-build', 'bin', 'docs', 'package.json', 'README.md', 'LICENSE',
    'tests/skill-packaging.test.mjs', 'tests/acceptance/README.md']) {
    await cp(path.join(ROOT, name), path.join(cwd, name), { recursive: true });
  }
  const env = { HOME: home, USERPROFILE: home };
  const install = await run(['bin/install-skill.mjs', '--skill', 'docker-build'], { cwd, env });
  assert.equal(install.code, 0, install.out);
  const audit = () => run(['scripts/audit-skill.mjs', '--json'], { cwd, env });
  const checks = ({ stdout }) => JSON.parse(stdout).gaps.map(({ id }) => id).filter((id) => id.startsWith('V'));
  assert.deepEqual(checks(await audit()), []);
  for (const [name, pattern, replacement] of [
    ['skills/docker-build/references/privacy.md', /--privacy-strict/g, 'removed'],
    ['skills/docker-build/src/imagebuild/cli.mjs', /0o600/g, '0o644'],
    ['skills/docker-build/bin/toolchain.mjs', /await cmdScan\(/g, 'await disabled('],
  ]) {
    const file = path.join(cwd, name);
    await writeFile(file, (await readFile(file, 'utf8')).replace(pattern, replacement));
  }
  const broken = await audit();
  assert.equal(broken.code, 1, broken.stderr);
  assert.deepEqual(checks(broken), ['V1', 'V2', 'V3']);
});

test('CLI 帮助与退出码：--help 退出 0、无命令/未知命令退出 2', async () => {
  const help = await run([CLI, '--help']);
  assert.equal(help.code, 0, help.out);
  for (const word of ['自动打镜像（docker-build）', 'build <目录|压缩包>', 'build-serve', '--set', '--rm', '--runtime-env-file', '--languages',
    '--privacy-strict', 'scan <', '--scan-scanners', '--scan-fail-on', '--scan-output', '--scan-sbom']) {
    assert.ok(help.out.includes(word), `帮助缺：${word}`);
  }
  assert.equal((await run([CLI])).code, 2, '无命令应退出 2');
  const unknown = await run([CLI, 'deploy']);
  assert.equal(unknown.code, 2, '未知命令应退出 2');
  assert.match(unknown.out, /未知命令/);
  assert.equal((await run([CLI, 'build', '--dry-run', '--json'])).code, 1, '缺源码路径应退出 1');
});

test('README / package / 文档：GitHub 安装入口、必需说明、本地链接有效', async () => {
  const readme = (await readFile(path.join(ROOT, 'README.md'), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(readme, /github\.com\/huangky210\/docker-build-skill/);
  assert.match(readme, /install-skill\.mjs --skill docker-build/);
  assert.match(readme, /git clone https:\/\/github\.com\/huangky210\/docker-build-skill\.git/);
  for (const word of ['--set', '多语言', '候选', '前端依赖', '后端依赖', '折叠', 'build-serve', 'tc privacy', 'tc vuln', 'tc doctor']) {
    assert.ok(readme.includes(word), `README 缺：${word}`);
  }
  const pkg = JSON.parse((await readFile(path.join(ROOT, 'package.json'), 'utf8')).replace(/\r\n/g, '\n'));
  assert.equal(pkg.name, 'docker-build-skill');
  assert.equal(pkg.type, 'module');
  assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, '仓库应零外部依赖（无需 npm install）');
  assert.match(pkg.scripts.audit, /audit-skill/);
  assert.equal(pkg.license, 'MIT', 'package.json 应声明 MIT 许可');
  const license = (await readFile(path.join(ROOT, 'LICENSE'), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(license, /^MIT License/m);
  assert.match(license, /Copyright \(c\) 2026/);
  assert.match(readme, /\[MIT\]\(LICENSE\)/);
  // GitHub Actions：Ubuntu 全量测试+审计；三平台可移植性；不依赖仓库密钥
  const workflow = (await readFile(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')).replace(/\r\n/g, '\n');
  for (const word of ['node --test tests/*.test.mjs', 'audit-skill.mjs', 'windows-latest', 'macos-latest', 'ubuntu-latest', 'node-version', 'install-skill.mjs']) {
    assert.ok(workflow.includes(word), `CI workflow 缺：${word}`);
  }
  assert.ok(!/secrets\./.test(workflow), 'CI 不应依赖仓库 secrets');

  // README 本地链接都指向真实文件
  for (const match of readme.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1].split('#')[0];
    if (!target || /^(https?:|mailto:|#)/.test(target)) continue;
    assert.ok(existsSync(path.resolve(ROOT, target)), `README 链接失效：${match[1]}`);
  }

  // 文档覆盖三平台 + 交付说明齐全 + 不再引用已移除的 algorithm-delivery/旧目录
  const hosts = (await readFile(path.join(ROOT, 'docs', 'HOSTS.md'), 'utf8')).replace(/\r\n/g, '\n');
  const delivery = (await readFile(path.join(ROOT, 'docs', 'DOCKER-BUILD-SKILL.md'), 'utf8')).replace(/\r\n/g, '\n');
  for (const word of ['gemini', 'codex', 'claude code', '.gemini/skills', '.codex/skills', '.claude/skills']) {
    assert.ok(hosts.toLowerCase().includes(word) || readme.toLowerCase().includes(word), `缺平台说明：${word}`);
  }
  for (const word of ['安装', '交互', '故障', '移植', 'gemini', 'codex', 'claude code', '已知边界']) {
    assert.ok(delivery.toLowerCase().includes(word), `交付说明缺：${word}`);
  }
  assert.ok(!/algorithm-delivery/.test(hosts + delivery + readme), '仓库文档不应再引用已移除的 algorithm-delivery');
  assert.ok(!existsSync(path.join(ROOT, 'skill')), '不应包含 algorithm-delivery 源目录');
});

test('示例项目可被扫描（hello-api 契约）', async () => {
  const { scanSource } = await import('../skills/docker-build/src/imagebuild/scan.mjs');
  const scan = await scanSource(path.join(ROOT, 'examples', 'hello-api'));
  assert.equal(scan.stack, 'node');
  assert.equal(scan.stackLabel, 'Node.js');
  const result = await run([CLI, 'build', path.join(ROOT, 'examples', 'hello-api'), '--dry-run', '--json']);
  assert.equal(result.code, 0, result.out);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.ok, true);
  assert.ok(plan.items.every((item) => item.overridable === true));
});
