#!/usr/bin/env node
// skill 标准化审计：对照清单逐项检查 docker-build 是否「装得上、触发得准、按协议能跑、失败有交代」。
//   node scripts/audit-skill.mjs                 # 默认审计 docker-build
//   node scripts/audit-skill.mjs --json          # 机器可读
// 只读检查，不改任何文件。有缺口时退出码 1（CI/测试用）。
// 审计会检查「已安装到本机宿主的副本」与仓库源是否逐字节一致，因此先跑 node bin/install-skill.mjs 再审计。
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TOOLCHAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.HOME || process.env.USERPROFILE || '';

const SKILLS = {
  'docker-build': { dir: path.join('skills', 'docker-build') },
};

const HOSTS = {
  dsh: path.join(HOME, '.agents'),
  claude: path.join(HOME, '.claude'),
  codex: path.join(HOME, '.codex'),
  gemini: path.join(HOME, '.gemini'),
};
const TARGET_HOSTS = ['claude', 'codex', 'gemini'];

/** 检查项：id / 分组 / 说明 / 期望 / 如何补齐。 */
export const CHECKS = [
  // ── 结构 ──
  { id: 'S1', group: '结构', label: 'SKILL.md 存在且可读', fix: '在 skill 目录放 SKILL.md' },
  { id: 'S2', group: '结构', label: 'references/ 存在且被 SKILL.md 链接的文件都在', fix: '补齐被引用的参考文件，或删掉失效链接' },
  { id: 'S3', group: '结构', label: '完整启动器与安装器存在', fix: '保留技能目录的 bin/tc 与仓库的 bin/install-skill.mjs' },
  // ── 元数据 ──
  { id: 'M1', group: '元数据', label: 'frontmatter 的 name 与目录名一致', fix: '让 name 和安装目录同名（小写连字符）' },
  { id: 'M2', group: '元数据', label: 'description 写清「做什么 + 何时用」，含触发关键词', fix: '在 description 里补齐用户会说到的说法（如「帮我打个镜像」「构建失败」）' },
  { id: 'M3', group: '元数据', label: '触发条件写在 description，首部字段兼容 Codex 校验器', fix: '将使用场景合并到 description，移除不支持的顶层字段' },
  { id: 'M4', group: '元数据', label: 'allowed-tools 声明所需工具', fix: '在 frontmatter 加 allowed-tools' },
  // ── 触发条件 ──
  { id: 'T1', group: '触发条件', label: '有正向路由（什么诉求 → 用什么命令）', fix: '在 SKILL.md 里加路由表/步骤' },
  { id: 'T2', group: '触发条件', label: '有反向路由（什么时候不该用这个技能）', fix: '加「什么时候不要用」小节，并给出替代做法' },
  // ── 安装 ──
  { id: 'I1', group: '安装', label: '四个宿主（agents/claude/codex/gemini）安装内容逐字节一致', fix: '运行 node bin/install-skill.mjs --skill <名字>' },
  { id: 'I2', group: '安装', label: '启动器品牌与 skill 名一致，且不含其它 skill 的品牌名', fix: '核对技能包自带启动器' },
  // ── 交互契约 ──
  { id: 'P1', group: '交互契约', label: '先扫描不构建（--dry-run --json）已写入协议', fix: '在 SKILL.md 的协议节写清第一步是 --dry-run --json' },
  { id: 'P2', group: '交互契约', label: '计划字段与 status（ok/confirm/missing/skip）有说明', fix: '补充 plan 的 JSON 结构说明' },
  { id: 'P3', group: '交互契约', label: '「一次问完 confirm/missing」的提问规则明确', fix: '写明只问 confirm/missing 并附依据' },
  { id: 'P4', group: '交互契约', label: '失败 → 重跑参数对照表（--env-file / --health / --skip-smoke / --no-cache）', fix: '补充失败重跑对照表' },
  { id: 'P5', group: '交互契约', label: '退出码表（0/2/3/130）', fix: '补充退出码含义表' },
  { id: 'P6', group: '交互契约', label: '中断（Ctrl+C）语义：退出码 130 + 清理说明', fix: '写明中断后的清理与退出码' },
  { id: 'P7', group: '交互契约', label: '健康检查候选全部暴露（CLI JSON / Web / 文档）且用户可选', fix: 'scan 返回 healthCandidates，plan/JSON/Web 带出，SKILL 说明可用 --health 或候选编号选择' },
  { id: 'P8', group: '交互契约', label: '关键字段（基础镜像/启动命令/端口/健康检查/平台/镜像名）可覆盖', fix: 'FIELDS 标 overridable；CLI 交互逐项展示可改；Web 确认页可编辑；SKILL 写明' },
  { id: 'P9', group: '交互契约', label: '--json 非交互契约：NEED_INPUT/错误也输出到 stdout JSON；提供 --runtime-env-file', fix: 'cli.mjs 输出 JSON 错误；文档说明 Node --env-file 冲突' },
  { id: 'P10', group: '交互契约', label: 'Web 支持在浏览器上传压缩包（与填本机路径同级）', fix: '/api/upload + 页面文件选择 + 临时文件清理 + 文档' },
  { id: 'P11', group: '交互契约', label: '所有字段都可人工修改（防扫描误判）：全量 overridable + --set + 交互逐项编辑 + Web 全输入框', fix: 'FIELDS 全部 overridable；CLI 支持 --set 与逐项编辑；Web 全部字段输入可改且只提交改动；SKILL 写明' },
  { id: 'P12', group: '交互契约', label: '语言支持多种（多语言展示、编辑与展示为 A + B）', fix: 'scan 输出 languages / 多语言 stackLabel；Web 语言多选 chips；CLI --languages / --set；SKILL/README 说明' },
  { id: 'P13', group: '交互契约', label: '依赖分前端/后端，Web 可折叠展开查看与确认全部', fix: 'scan 输出 frontendDeps/backendPackages；Web 依赖面板 details；SKILL/README 说明' },
  // ── 错误处理 ──
  { id: 'E1', group: '错误处理', label: '失败排查手册覆盖构建/冒烟/测试三类', fix: '补齐 references/failure-playbook.md' },
  { id: 'E2', group: '错误处理', label: 'CLI 失败输出带「下一步」建议', fix: '在失败报告里输出 nextSteps' },
  { id: 'E3', group: '错误处理', label: '退出码在 CLI 里真实生效（0/2/3/130）', fix: '在 bin/toolchain.mjs 映射 NEED_INPUT=2、失败=3；在 cli.mjs 里中断退出 130' },
  { id: 'E4', group: '错误处理', label: '失败报告同时给出日志（构建失败贴构建日志、冒烟失败贴容器日志）', fix: '在 renderReport 里按 failedAt 输出对应日志尾部' },
  { id: 'E5', group: '错误处理', label: '失败决策真正执行对应动作（忽略探活继续跑测试 / env·健康重试保留 env / 无缓存重试）', fix: 'cli.mjs 失败循环按选择重跑 buildImage，不再只改报告' },
  { id: 'E6', group: '错误处理', label: '探活期间容器退出快速失败（不空等 60s）', fix: 'probeHttp/probeTcp 周期性检查容器状态并按「启动后退出」失败' },
  // ── 隐私与镜像扫描 ──
  { id: 'V1', group: '隐私与镜像扫描', label: '敏感文件预检、严格阻断与上下文过滤', fix: '核对 --privacy-strict、sensitiveFiles、复制前阻断及 references/privacy.md 链接' },
  { id: 'V2', group: '隐私与镜像扫描', label: '日志脱敏、交付文件权限与分享前检查', fix: '检查日志采集、运行时脱敏、tar 和扫描产物发布前的 0600 权限及分享说明' },
  { id: 'V3', group: '隐私与镜像扫描', label: '独立扫描与构建扫描均支持按严重性阻断，摘要不含密钥值', fix: '核对 tc scan、构建参数 --scan、--scan-fail-on、脱敏摘要及隐私说明' },
  // ── 文档 ──
  { id: 'D1', group: '文档', label: 'SKILL.md 保持精简（≤250 行），细节放 references', fix: '把长内容移到 references' },
  { id: 'D2', group: '文档', label: 'README 写清技能安装方式', fix: '在 README 加「作为 agent 技能使用」' },
  { id: 'D3', group: '文档', label: 'skill 文件里不含密钥/令牌', fix: '删除任何形似密钥的字面量' },
  { id: 'D4', group: '文档', label: 'skill 打包有自动化测试覆盖', fix: '在 tests/skill-packaging.test.mjs 增加断言' },
  { id: 'D5', group: '文档', label: '文档里的本地链接都指向真实存在的文件（README/SKILL/references/docs）', fix: '修正失效链接或补齐文件' },
  { id: 'D6', group: '文档', label: 'SKILL/README 写明 --rm/--save/--runtime-env-file、系统依赖安装与 .dockerignore 合并', fix: '更新用法与字段说明，避免文档与实现不一致' },
  { id: 'D7', group: '文档', label: '交付说明覆盖安装、交互、故障恢复、移植步骤与已知边界', fix: '维护 docs/DOCKER-BUILD-SKILL.md' },
  { id: 'A1', group: '独立检查', label: 'CLI 与网页可单独检查隐私与依赖漏洞', fix: '核对 privacy / vuln、/api/inspect 以及技能说明' },
  { id: 'A2', group: '独立检查', label: '独立安装包版本、环境检查与升级入口', fix: '核对版本、doctor 及安装器检查参数' },
  // ── 可移植性 ──
  { id: 'R1', group: '可移植性', label: '安装器支持 gemini / codex / claude / dsh 四宿主', fix: 'HOSTS 增加 gemini（~/.gemini/skills），--host 可选' },
  { id: 'R2', group: '可移植性', label: '启动器跨平台：Node 脚本 + Windows tc.cmd，不依赖 /bin/sh', fix: '技能包自带 bin/tc 与 bin/tc.cmd' },
  { id: 'R3', group: '可移植性', label: 'Gemini / Codex / Claude Code 三宿主均已安装且内容一致', fix: '运行 node bin/install-skill.mjs --skill docker-build' },
  { id: 'R4', group: '可移植性', label: '三平台适配与安装说明齐全（gemini/codex/claude code）', fix: 'docs/HOSTS.md + docs/DOCKER-BUILD-SKILL.md + SKILL.md 运行器表' },
];

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return {};
  const out = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

function targetHostsCovered(installed) {
  return TARGET_HOSTS.every((host) => installed.some(([key]) => key === host));
}

async function auditSkill(skillId) {
  const spec = SKILLS[skillId];
  if (!spec) throw new Error(`未知 skill：${skillId}（可选 ${Object.keys(SKILLS).join(' / ')}）`);
  const dir = path.join(TOOLCHAIN, spec.dir);
  const results = [];
  const record = (id, ok, detail) => results.push({ id, ok, detail: detail || '' });
  const skillFile = path.join(dir, 'SKILL.md');
  // 统一成 LF：Windows 上如果文件被 checkout 成 CRLF，frontmatter/行内正则也能正常匹配
  const skillText = ((await exists(skillFile)) ? await readFile(skillFile, 'utf8') : '').replace(/\r\n/g, '\n');
  const front = parseFrontmatter(skillText);
  const refDir = path.join(dir, 'references');
  const refs = (await exists(refDir)) ? (await readdir(refDir)).filter((name) => name.endsWith('.md')) : [];

  record('S1', Boolean(skillText), skillText ? `${skillText.split('\n').length} 行` : 'SKILL.md 缺失');
  // 引用完整性
  const links = [...skillText.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => m[1].replace(/^references\//, ''));
  const missingLinks = links.filter((name) => !refs.includes(name));
  record('S2', refs.length > 0 && missingLinks.length === 0, `references ${refs.length} 篇${missingLinks.length ? `，缺：${missingLinks.join(', ')}` : ''}`);
  const launcher = await readFile(path.join(dir, 'bin', 'tc'), 'utf8').catch(() => '');
  const installerText = await readFile(path.join(TOOLCHAIN, 'bin', 'install-skill.mjs'), 'utf8').catch(() => '');
  record('S3', Boolean(launcher && installerText && await exists(path.join(dir, 'bin', 'toolchain.mjs'))), '独立 Node 启动器和安装器');

  record('M1', front.name === skillId, `name=${front.name || '（缺失）'}`);
  const desc = front.description || '';
  const triggers = ['镜像', '构建', '确认', '中断'];
  const missingTriggers = triggers.filter((word) => !desc.includes(word));
  record('M2', desc.length > 40 && missingTriggers.length === 0, `description ${desc.length} 字${missingTriggers.length ? `，缺触发词：${missingTriggers.join('、')}` : ''}`);
  const extraKeys = Object.keys(front).filter((key) => !['name', 'description', 'allowed-tools', 'license', 'metadata'].includes(key));
  record('M3', desc.length > 0 && !extraKeys.length, extraKeys.length ? '不支持的顶层字段 ' + extraKeys.join('、') : '使用 description');
  record('M4', Boolean(front['allowed-tools']), front['allowed-tools'] ? `allowed-tools: ${front['allowed-tools']}` : '缺 allowed-tools');

  record('T1', /(怎么用|步骤|协议契约)/.test(skillText) && /tc build/.test(skillText), '正向路由：诉求 → 命令');
  record('T2', /(什么时候不要用|不要用这个技能)/.test(skillText), '反向路由');

  const binSrc = await readFile(path.join(dir, 'bin', 'toolchain.mjs'), 'utf8').catch(() => '');
  const cliSrc = await readFile(path.join(dir, 'src', 'imagebuild', 'cli.mjs'), 'utf8').catch(() => '');
  const readme = (await readFile(path.join(TOOLCHAIN, 'README.md'), 'utf8').catch(() => '')).replace(/\r\n/g, '\n');

  // 所有宿主都应能脱离仓库运行。
  const runtimeFiles = ['package.json', 'LICENSE'];
  for (const sub of ['bin', 'src', 'src/imagebuild', 'src/lib', 'web-build']) {
    for (const entry of await readdir(path.join(dir, sub), { withFileTypes: true }).catch(() => [])) {
      if (entry.isFile() && !entry.name.startsWith('.')) runtimeFiles.push(path.join(sub, entry.name));
    }
  }
  const installed = Object.entries(HOSTS).filter(([, root]) => existsSync(path.join(root, 'skills', skillId)));
  let installOk = false;
  let installDetail = '未安装到任何宿主';
  let launcherOk = true;
  let launcherDetail = '';
  let geminiOk = false;
  let geminiDetail = '';
  if (installed.length) {
    const mismatched = [];
    for (const [host, root] of installed) {
      const target = path.join(root, 'skills', skillId);
      for (const file of runtimeFiles) {
        const original = await readFile(path.join(dir, file));
        const copy = await readFile(path.join(target, file)).catch(() => null);
        if (!copy || !original.equals(copy)) mismatched.push(host + ':' + file);
      }
      const targetSkill = await readFile(path.join(target, 'SKILL.md'), 'utf8').catch(() => '');
      if (targetSkill !== skillText) mismatched.push(`${host}:SKILL.md`);
      for (const name of refs) {
        const a = await readFile(path.join(refDir, name), 'utf8').catch(() => '');
        const b = await readFile(path.join(target, 'references', name), 'utf8').catch(() => '');
        if (a !== b) mismatched.push(`${host}:${name}`);
      }
      const bin = await readFile(path.join(target, 'bin', 'tc'), 'utf8').catch(() => '');
      if (!bin || !bin.includes(skillId)) mismatched.push(`${host}:bin/tc 缺 skill 名`);
      if (bin && /__SKILL_NAME__|__TC_HOME__|__ENV_HOME__/.test(bin)) { launcherOk = false; launcherDetail = `${host} 的启动器占位符未替换`; }
      const cmd = await readFile(path.join(target, 'bin', 'tc.cmd'), 'utf8').catch(() => '');
      if (!cmd || !/node .*%~dp0tc/.test(cmd)) mismatched.push(`${host}:bin/tc.cmd 缺失或内容不对`);
      if (!/^#!\/usr\/bin\/env node/m.test(bin)) { launcherOk = false; launcherDetail = `${host} 的启动器不是 Node 脚本（仍依赖 /bin/sh？）`; }
    }
    installOk = mismatched.length === 0 && installed.length === Object.keys(HOSTS).length;
    installDetail = mismatched.length ? `不一致：${mismatched.join(', ')}` : `已装 ${installed.length}/${Object.keys(HOSTS).length} 个宿主，内容一致`;
    geminiOk = targetHostsCovered(installed);
    geminiDetail = geminiOk ? 'gemini / codex / claude 均已安装' : `缺少：${TARGET_HOSTS.filter((host) => !installed.some(([key]) => key === host)).join('、')}`;
  }
  record('I1', installOk, installDetail);
  record('I2', launcherOk, launcherDetail || '启动器品牌与 skill 名一致');
  record('R3', geminiOk, geminiDetail);

  record('P1', /--dry-run/.test(skillText) && /--json/.test(skillText), '先扫描不构建');
  record('P2', /confirm/.test(skillText) && /missing/.test(skillText) && /status/.test(skillText), '字段与状态说明');
  record('P3', /(一次问完|汇总问|一次问)/.test(skillText), '一次问完 confirm/missing');
  record('P4', /--env-file/.test(skillText) && /--health/.test(skillText) && /--skip-smoke/.test(skillText) && /--no-cache/.test(skillText), '失败重跑参数对照');
  record('P5', /退出码/.test(skillText) && /130/.test(skillText), '退出码表');
  record('P6', /(Ctrl\+C|中断)/.test(skillText) && /清理/.test(skillText), '中断语义');

  // P7：健康检查候选暴露且可选
  const webSrc = await readFile(path.join(dir, 'src', 'imagebuild', 'web.mjs'), 'utf8').catch(() => '');
  const appSrc = await readFile(path.join(dir, 'web-build', 'app.js'), 'utf8').catch(() => '');
  const indexHtml = await readFile(path.join(dir, 'web-build', 'index.html'), 'utf8').catch(() => '');
  record('P7',
    /healthCandidates/.test(cliSrc) && /healthCandidates/.test(webSrc) && /healthCandidates/.test(appSrc)
      && /healthCandidates|候选/.test(skillText) && /候选/.test(readme),
    'scan→plan→CLI JSON→Web→文档均带 healthCandidates');
  // P8：关键字段可覆盖 + 所有字段都可改
  const overridableKeys = ['baseImage', 'startCommand', 'port', 'healthPath', 'platform', 'tag'];
  const planSrc = await readFile(path.join(dir, 'src', 'imagebuild', 'plan.mjs'), 'utf8').catch(() => '');
  const fieldsBlock = /export const FIELDS = \[([\s\S]*?)\n\];/.exec(planSrc)?.[1] || '';
  const fieldLines = fieldsBlock.split('\n').filter((line) => /key: '[a-zA-Z]+'/.test(line));
  const missingOverride = overridableKeys.filter((key) => {
    const line = fieldLines.find((item) => item.includes(`key: '${key}'`)) || '';
    return !/overridable: true/.test(line);
  });
  const missingOverridable = fieldLines.filter((line) => !/overridable: true/.test(line)).map((line) => /key: '([a-zA-Z]+)'/.exec(line)?.[1]);
  record('P8',
    missingOverride.length === 0 && missingOverridable.length === 0 && /keyField: true/.test(fieldsBlock)
      && /overridable/.test(cliSrc) && /item\.overridable/.test(appSrc) && /可覆盖|可修改/.test(skillText),
    missingOverridable.length ? `未标 overridable：${missingOverridable.join(', ')}` : `${fieldLines.length} 个字段全部可覆盖（6 个关键字段默认询问）`);
  // P9：--json 非交互契约 + 规范 env 参数
  record('P9',
    /NEED_INPUT/.test(cliSrc) && /runtime-env-file/.test(cliSrc) && /runtime-env-file/.test(skillText)
      && /NEED_INPUT/.test(skillText) && /不交互/.test(skillText),
    'JSON NEED_INPUT/错误契约 + --runtime-env-file');
  // P10：Web 上传
  record('P10',
    /\/api\/upload/.test(webSrc) && /id="upload"/.test(indexHtml) && /uploadArchive/.test(appSrc) && /上传/.test(skillText),
    '浏览器上传压缩包（上传接口 + 页面控件 + 文档）');
  // P11：所有字段可人工修改
  const binSrcText = await readFile(path.join(dir, 'bin', 'toolchain.mjs'), 'utf8').catch(() => '');
  record('P11',
    /--set/.test(binSrcText) && /optionOverrides/.test(cliSrc) && /editRemainingInteractively/.test(cliSrc)
      && /item\.overridable !== false/.test(appSrc) && /normalizeForCompare/.test(appSrc)
      && /--set/.test(skillText) && /所有字段/.test(skillText) && /--set/.test(readme),
    '全部字段可改：--set / 交互逐项编辑 / Web 全输入框（只提交改动）');
  // P12：多语言
  const scanSrc = await readFile(path.join(dir, 'src', 'imagebuild', 'scan.mjs'), 'utf8').catch(() => '');
  record('P12',
    /languages/.test(scanSrc) && /languages/.test(planSrc) && /LANGUAGE_OPTIONS/.test(appSrc) && /data-lang/.test(appSrc)
      && /languages/.test(binSrcText) && /多种语言|多语言/.test(skillText) && /多种语言|多语言/.test(readme),
    '多语言：scan languages + A + B 语义 + Web chips + CLI --languages/--set');
  // P13：依赖前端/后端分层 + 折叠
  record('P13',
    /frontendDeps/.test(scanSrc) && /backendPackages/.test(scanSrc) && /frontendDeps/.test(fieldsBlock) && /backendPackages/.test(fieldsBlock)
      && /DEPS_PANELS/.test(appSrc) && /<details class="dep-panel"/.test(appSrc) && /前端依赖/.test(appSrc) && /后端依赖/.test(appSrc)
      && /前端依赖/.test(skillText) && /后端依赖/.test(skillText) && /折叠/.test(skillText),
    '依赖分前端/后端 + Web 可折叠面板（展开查看/修改/确认）');

  const playbook = (await readFile(path.join(refDir, 'failure-playbook.md'), 'utf8').catch(() => '')).replace(/\r\n/g, '\n');
  record('E1', /构建失败/.test(playbook) && /冒烟失败/.test(playbook) && /测试失败/.test(playbook), '排查手册覆盖三类失败');
  const buildSrc = await readFile(path.join(dir, 'src', 'imagebuild', 'build.mjs'), 'utf8').catch(() => '');
  record('E2', /nextSteps/.test(buildSrc) && /下一步/.test(buildSrc), '失败报告带 nextSteps / 下一步');
  record('E3', /process\.exit\(2\)/.test(binSrc) && /process\.exit\(3\)/.test(binSrc) && /process\.exit\(130\)/.test(binSrc) && /cancelled: true/.test(cliSrc), '退出码 2/3/130 生效');
  record('E4', /构建日志/.test(buildSrc) && /容器日志/.test(buildSrc), '构建/冒烟失败都带日志');
  record('E5',
    /skipSmoke: true/.test(cliSrc) && /noCache: true/.test(cliSrc) && /ignoreProbe|忽略探活/.test(cliSrc) && /envFile/.test(cliSrc),
    '失败决策真实重跑（skip-smoke 跑测试 / 无缓存 / env 保留）');
  record('E6', /checkExited/.test(buildSrc) && /probeHttp\([^)]*readState\)/.test(buildSrc), '探活期间检测容器退出并快速失败');

  const source = (name) => readFile(path.join(dir, 'src', name), 'utf8').catch(() => '');
  const privacyDoc = await readFile(path.join(refDir, 'privacy.md'), 'utf8').catch(() => '');
  const privacySrc = await source('imagebuild/privacy.mjs');
  const dockerSrc = await source('imagebuild/dockerfile.mjs');
  record('V1', links.includes('privacy.md') && privacyDoc.includes('--privacy-strict') &&
    binSrc.includes('--privacy-strict') && cliSrc.includes('await applyPrivacy(') && cliSrc.includes('privacyStrict') && cliSrc.includes('sensitiveFiles') &&
    privacySrc.includes('privacyStrict') && privacySrc.includes('blockers.push(') && privacySrc.includes('sensitiveFiles') &&
    /contextPrivacy\([\s\S]*?blockers\.length[\s\S]*?await cp\(/.test(dockerSrc) && dockerSrc.includes('accept(src,') &&
    buildSrc.includes('privacyStrict') && buildSrc.includes('report.sensitiveFiles'),
    '检查 CLI 预检、复制前阻断、文件过滤、构建报告及隐私说明');

  // 用合成数据验证纯函数，不调用 Docker 或 Trivy，不读取真实凭据。
  const sample = 'audit-fixture-value';
  const redaction = await import('../skills/docker-build/src/redaction.mjs').catch(() => null);
  const scanner = await import('../skills/docker-build/src/imagebuild/image-scan.mjs').catch(() => null);
  const scanSrcText = await source('imagebuild/image-scan.mjs');
  const privatePublish = /await chmod\(staged,\s*0o600\)[\s\S]*?await rename\(staged,/;
  const redacted = redaction?.redactSecrets?.('Authorization: Bearer ' + sample + '\nhttps://u:' + sample + '@example.invalid/?token=' + sample) || '';
  record('V2', redacted.includes('[REDACTED]') && !redacted.includes(sample) &&
    (await source('runtime.mjs')).includes('collectLines(') && buildSrc.includes('runtimeRedactor(') &&
    privatePublish.test(cliSrc) && privatePublish.test(scanSrcText) &&
    privacyDoc.includes('0600') && privacyDoc.includes('分享前检查'),
    '验证令牌和 URL 脱敏，核对日志入口、原子发布前权限和分享说明');

  const imageId = 'sha256:' + 'a'.repeat(64);
  let check;
  try {
    check = scanner?.summarizeScan?.({
      SchemaVersion: 2, Metadata: { ImageID: imageId },
      Results: [{ Target: 'sample.txt', Secrets: [{ Severity: 'HIGH', RuleID: 'audit', Match: sample, Code: { Lines: [sample] } }] }],
    }, imageId, { scanners: ['secret'], failOn: 'HIGH' });
  } catch { /* 接口不兼容时记录缺口，继续检查其余项。 */ }
  record('V3', /command === 'scan'/.test(binSrc) && binSrc.includes('await cmdScan(') &&
    (await source('imagebuild/scan-cli.mjs')).includes('await scanImage(imageId,') &&
    cliSrc.includes('await requestedScan(') && buildSrc.includes('await scanImage(imageId,') && /failedAt: 'scan'/.test(buildSrc) &&
    check?.ok === false && check.status === 'blocked' && check.summary?.secrets === 1 && !JSON.stringify(check).includes(sample) &&
    /--scan(?![\w-])/.test(privacyDoc) && privacyDoc.includes('--scan-fail-on'),
    '验证 HIGH 合成密钥命中的阻断与摘要，核对两个 CLI 入口及阈值说明');

  const inspector = await import('../skills/docker-build/src/imagebuild/source-scan.mjs').catch(() => null);
  record('A1', typeof inspector?.inspectSource === 'function' && ['privacy', 'vuln'].every(mode =>
    binSrc.includes("command === '" + mode + "'") && skillText.includes('tc ' + mode) &&
    indexHtml.includes('id="check-' + mode + '"') && appSrc.includes("inspect('" + mode + "')")) &&
    webSrc.includes('/api/inspect') && appSrc.includes('/api/inspect'), '独立命令及页面入口');
  const pkg = async (root) => JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8').catch(() => '{}'));
  const version = (await pkg(dir)).version;
  record('A2', Boolean(version && version === (await pkg(TOOLCHAIN)).version && binSrc.includes('await doctor()') &&
    installerText.includes('--check') && installerText.includes('--remove')), '运行版本 ' + version);

  const lines = skillText.split('\n').length;
  record('D1', lines <= 250, `${lines} 行`);
  record('D2', /install-skill\.mjs --skill docker-build/.test(readme), 'README 写了安装方式');
  const secretPattern = /(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|BEGIN (RSA |EC )?PRIVATE KEY)/;
  const leaked = [skillText, ...(await Promise.all(refs.map((name) => readFile(path.join(refDir, name), 'utf8').catch(() => ''))))].some((text) => secretPattern.test(text));
  record('D3', !leaked, leaked ? '发现疑似密钥' : '无密钥字面量');
  const testsText = await readFile(path.join(TOOLCHAIN, 'tests', 'skill-packaging.test.mjs'), 'utf8').catch(() => '');
  record('D4', /docker-build/.test(testsText), 'skill 打包测试覆盖');

  // D5：文档本地链接真实存在
  const docFiles = ['README.md', path.join('skills', 'docker-build', 'SKILL.md'), path.join('docs', 'HOSTS.md'), path.join('docs', 'DOCKER-BUILD-SKILL.md')];
  for (const folder of ['docs', path.join('skills', 'docker-build', 'references')]) {
    for (const name of await readdir(path.join(TOOLCHAIN, folder)).catch(() => [])) {
      if (name.endsWith('.md')) docFiles.push(path.join(folder, name));
    }
  }
  const brokenLinks = [];
  for (const rel of [...new Set(docFiles)]) {
    const text = await readFile(path.join(TOOLCHAIN, rel), 'utf8').catch(() => null);
    if (text === null) { brokenLinks.push(`${rel}（文件缺失）`); continue; }
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1].split('#')[0];
      if (!target || /^(https?:|mailto:|#)/.test(target)) continue;
      const abs = path.resolve(TOOLCHAIN, path.dirname(rel), target);
      if (!existsSync(abs)) brokenLinks.push(`${rel} → ${match[1]}`);
    }
  }
  record('D5', brokenLinks.length === 0, brokenLinks.length ? `失效：${brokenLinks.slice(0, 4).join('; ')}` : `${new Set(docFiles).size} 篇文档的本地链接全部有效`);
  // D6：文档与实现一致（新参数/新行为写进文档）
  const referenceDocs = await Promise.all(refs.map((name) => readFile(path.join(refDir, name), 'utf8').catch(() => '').then((text) => text.replace(/\r\n/g, '\n'))));
  const allDocs = `${skillText}\n${readme}\n${referenceDocs.join('\n')}`;
  const missingDoc = [
    ['--rm', /--rm/, skillText],
    ['--save', /--save/, skillText],
    ['--runtime-env-file', /--runtime-env-file/, allDocs],
    ['系统依赖自动安装', /自动装|会装进|按基础镜像的包管理器安装/, allDocs],
    ['.dockerignore 合并', /合并[^\n]*\.dockerignore|\.dockerignore[^\n]*合并/, allDocs],
    ['健康候选', /候选/, skillText],
  ].filter(([, pattern, text]) => !pattern.test(text)).map(([label]) => label);
  record('D6', missingDoc.length === 0, missingDoc.length ? `文档缺：${missingDoc.join('、')}` : '新参数与新行为已写入 SKILL/README/references');
  // D7：交付说明
  const deliveryDoc = (await readFile(path.join(TOOLCHAIN, 'docs', 'DOCKER-BUILD-SKILL.md'), 'utf8').catch(() => '')).replace(/\r\n/g, '\n');
  const deliveryNeed = ['安装', '交互', '故障', '移植', 'gemini', 'codex', 'claude code', '已知边界'];
  const missingDelivery = deliveryNeed.filter((word) => !deliveryDoc.toLowerCase().includes(word.toLowerCase()));
  record('D7', deliveryDoc.length > 500 && missingDelivery.length === 0, deliveryDoc.length > 500 ? (missingDelivery.length ? `交付说明缺：${missingDelivery.join('、')}` : `交付说明 ${deliveryDoc.split('\n').length} 行`) : '缺 docs/DOCKER-BUILD-SKILL.md');

  // 可移植性
  record('R1', /gemini/.test(installerText) && /\.gemini/.test(installerText) && /dsh/.test(installerText) && /claude/.test(installerText) && /codex/.test(installerText), '安装器支持 dsh/claude/codex/gemini');
  record('R2', launcher.startsWith('#!/usr/bin/env node') && launcher.includes('./toolchain.mjs') &&
    !launcher.includes('process.cwd(') && await exists(path.join(dir, 'bin', 'tc.cmd')), '随附本机启动器，不查找项目内执行代码');
  const hostsDoc = (await readFile(path.join(TOOLCHAIN, 'docs', 'HOSTS.md'), 'utf8').catch(() => '')).replace(/\r\n/g, '\n');
  const skillPlatforms = ['gemini', 'codex', 'claude code', '.gemini/skills', '.codex/skills', '.claude/skills'];
  const missingPlatforms = skillPlatforms.filter((word) => !skillText.toLowerCase().includes(word) && !hostsDoc.toLowerCase().includes(word));
  record('R4', missingPlatforms.length === 0 && /gemini/.test(deliveryDoc), missingPlatforms.length ? `缺平台说明：${missingPlatforms.join('、')}` : 'SKILL/HOSTS/交付说明覆盖三平台');

  const byId = new Map(CHECKS.map((check) => [check.id, check]));
  const items = results.map((item) => ({ ...byId.get(item.id), ...item }));
  return { skill: skillId, dir: spec.dir, items, gaps: items.filter((item) => !item.ok), passed: items.filter((item) => item.ok).length };
}

const args = process.argv.slice(2);
const skillArgIndex = args.indexOf('--skill');
const skillId = skillArgIndex >= 0 ? args[skillArgIndex + 1] : 'docker-build';
const asJson = args.includes('--json');

try {
  const result = await auditSkill(skillId);
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`skill 标准化审计：${result.skill}（${result.dir}）`);
    console.log(`通过 ${result.passed}/${result.items.length}，缺口 ${result.gaps.length} 项\n`);
    let group = '';
    for (const item of result.items) {
      if (item.group !== group) { group = item.group; console.log(`【${group}】`); }
      console.log(`  ${item.ok ? '✓' : '✗'} ${item.id.padEnd(3)} ${item.label}${item.detail ? `  — ${item.detail}` : ''}`);
      if (!item.ok) console.log(`       补齐：${item.fix}`);
    }
  }
  process.exit(result.gaps.length ? 1 : 0);
} catch (error) {
  console.error(`审计失败：${error.message}`);
  process.exit(2);
}
