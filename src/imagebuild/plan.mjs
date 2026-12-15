// 打镜像前需要确认的「环境事实」清单——这是这套工具要回答的核心问题：
// 给一个代码目录，究竟还需要用户提供/确认哪些东西，才能建出能跑的镜像。
//
// 每个字段分三态：
//   ok       已确定（扫描可信 或 用户明确给了）
//   confirm  有推测值，需要人点头（会显示来源，让人判断）
//   missing  必填但推不出来，必须人给
export const PLATFORMS = ['linux/amd64', 'linux/arm64'];

/**
 * 模块分组：只决定「怎么组织、按什么顺序展示」，不改字段名和取值。
 * 顺序即页面/输出顺序。
 */
export const GROUPS = [
  { id: 'source', label: '源码与运行时', desc: '给的是什么、什么技术栈' },
  { id: 'deps', label: '依赖环境', desc: '装什么依赖、需要什么运行环境' },
  { id: 'build', label: '构建参数', desc: '怎么构建、怎么启动' },
  { id: 'network', label: '端口与网络', desc: '容器里监听哪个端口' },
  { id: 'health', label: '健康检查', desc: '怎么判断服务起来了' },
  { id: 'platform', label: '平台与镜像', desc: '给什么架构、打成什么名字' },
  { id: 'verify', label: '验证', desc: '构建后跑什么测试' },
];

/**
 * 字段定义：顺序即展示顺序。每个字段归属一个模块分组。
 * - overridable: 所有字段都可以人工修改（扫描可能出错，确认页/交互里都能改）
 * - keyField: 交互式默认就会问的关键字段（其余字段通过「逐项编辑全部字段」或 --set 修改）
 */
export const FIELDS = [
  // 源码与运行时
  { key: 'source', group: 'source', label: '源码', required: true, ask: false, overridable: true, desc: '目录或压缩包（改了会按新路径重新扫描构建）' },
  { key: 'stackLabel', group: 'source', label: '语言 / 运行时', required: true, ask: true, overridable: true, keyField: false, desc: '可包含多种语言，用 + 分隔' },
  { key: 'scanCoverage', group: 'source', label: '扫描覆盖', required: false, ask: false, overridable: true, desc: '扫了多少文件、识别了什么、有没有未解析项' },
  // 依赖环境
  { key: 'installCommand', group: 'deps', label: '装依赖', required: false, ask: true, overridable: true, desc: '镜像里安装依赖的命令' },
  { key: 'frontendDeps', group: 'deps', label: '前端依赖', required: false, ask: false, overridable: true, desc: '前端包/构建工具（可增删）' },
  { key: 'backendPackages', group: 'deps', label: '后端依赖包', required: false, ask: false, overridable: true, desc: 'Node 后端包 + Python/Go/Java 等生态的包（可增删）' },
  { key: 'pythonPackages', group: 'deps', label: 'Python 依赖', required: false, ask: false, overridable: true, desc: '决定镜像里 pip 安装什么（可增删）' },
  { key: 'systemPackages', group: 'deps', label: '系统依赖', required: false, ask: false, overridable: true, desc: '决定镜像里 apt/apk 安装什么（可增删）' },
  { key: 'envNames', group: 'deps', label: '运行时环境变量', required: false, ask: false, overridable: true, desc: '只记名字，不收集值' },
  { key: 'backendDeps', group: 'deps', label: '后端依赖核查', required: false, ask: false, overridable: true, desc: '是否扫到后端依赖，避免误读成漏扫' },
  // 构建参数
  { key: 'baseImage', group: 'build', label: '基础镜像', required: true, ask: true, overridable: true, keyField: true, desc: 'FROM 谁' },
  { key: 'buildCommand', group: 'build', label: '编译', required: false, ask: true, overridable: true, desc: '需要构建产物时执行' },
  { key: 'startCommand', group: 'build', label: '启动命令', required: true, ask: true, overridable: true, keyField: true, desc: '容器起来后怎么跑' },
  // 端口与网络
  { key: 'port', group: 'network', label: '服务端口', required: true, ask: true, overridable: true, keyField: true, desc: '容器内监听端口，冒烟要用' },
  // 健康检查
  { key: 'healthPath', group: 'health', label: '健康检查', required: false, ask: true, overridable: true, keyField: true, desc: '留空则用 TCP 探活' },
  // 平台与镜像
  { key: 'platform', group: 'platform', label: '目标平台', required: true, ask: true, overridable: true, keyField: true, desc: '部署机器的架构' },
  { key: 'tag', group: 'platform', label: '镜像名', required: true, ask: false, overridable: true, keyField: true, desc: 'repository:tag' },
  // 验证
  { key: 'testCommand', group: 'verify', label: '测试命令', required: false, ask: true, overridable: true, desc: '构建后在容器里跑' },
];

const LIST_FIELDS = new Set(['envNames', 'pythonPackages', 'systemPackages', 'frontendDeps', 'backendPackages']);

/** 列表字段：数组或逗号/空白分隔字符串 → 去重数组。 */
function toList(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/[,，\s]+/);
  return [...new Set(items.map((item) => String(item).trim()).filter(Boolean))];
}

/** 语言字段：可多语言，统一成 "A + B"。 */
export function normalizeLanguages(value) {
  if (Array.isArray(value)) return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
  return [...new Set(String(value ?? '').split(/[,，+、]+/).map((item) => item.trim()).filter(Boolean))];
}

/** 静态站点不需要启动命令。 */
const NOT_REQUIRED_FOR = new Set(['static', 'dockerfile']);

/**
 * 把扫描结果 + 用户覆盖合成一份可执行计划。
 * @param {object} args
 * @param {object} args.scan scanSource() 的返回值
 * @param {object} args.overrides 用户显式给的值（优先级最高）
 */
export function buildPlan({ scan, overrides = {}, sourceLabel }) {
  const values = {};
  const fields = {};

  const put = (key, value, source, confidence) => {
    values[key] = value;
    fields[key] = { value, source, confidence };
  };

  const fromScan = (key) => scan.facts[key];

  // 源码
  put('source', sourceLabel || scan.sourceDir, '命令行传入', 'high');
  put('stackLabel', scan.stackLabel, fromScan('stack')?.source || '扫描', fromScan('stack')?.confidence || 'medium');
  for (const key of ['baseImage', 'installCommand', 'buildCommand', 'startCommand', 'port', 'healthPath', 'testCommand', 'envNames', 'pythonPackages', 'systemPackages', 'frontendDeps', 'backendPackages', 'backendDeps', 'scanCoverage']) {
    const item = fromScan(key);
    if (!item) continue;
    put(key, item.value, item.source, item.confidence);
  }
  put('platform', 'linux/amd64', '默认（部署机常见）；本机是 arm64 请改', 'low');
  put('tag', scan.suggestedTag || 'app:latest', '按项目名推断', 'medium');

  // 用户覆盖：一律视为已确认。
  // 注意：不能要求 fields[key] 已存在——扫描推不出来的项（比如未知栈的基础镜像）
  // 正是最需要用户用参数补上的。
  const known = new Set(FIELDS.map((def) => def.key));
  const edited = new Set();
  for (const [key, value] of Object.entries(overrides)) {
    // 健康检查允许显式清空（空串/null = 改用 TCP 探活）；其它字段空值视为「没覆盖」
    if (!known.has(key)) continue;
    if (key === 'healthPath' && (value === '' || value === null)) { put('healthPath', null, '明确清空：用 TCP 探活', 'high'); edited.add(key); continue; }
    // 列表字段允许显式清空（空串/空数组 = 清空清单）
    if (LIST_FIELDS.has(key) && (value === '' || value === null || (Array.isArray(value) && value.length === 0))) {
      put(key, [], '命令行指定：清空', 'high'); edited.add(key); continue;
    }
    if (value === undefined || value === null || value === '') continue;
    edited.add(key);
    if (key === 'port') { put('port', Number(value), '命令行指定', 'high'); continue; }
    if (key === 'stackLabel') { const langs = normalizeLanguages(value); put('stackLabel', langs.join(' + '), '命令行指定', 'high'); continue; }
    if (LIST_FIELDS.has(key)) { put(key, toList(value), '命令行指定', 'high'); continue; }
    if (key === 'healthPath' && String(value).toLowerCase() === 'none') { put('healthPath', null, '命令行指定：用 TCP 探活', 'high'); continue; }
    put(key, String(value), '命令行指定', 'high');
  }

  // 逐字段定状态
  const items = FIELDS.map((def) => {
    const current = fields[def.key] || { value: null, source: '未提供', confidence: 'low' };
    let required = def.required;
    if (def.key === 'startCommand' && NOT_REQUIRED_FOR.has(scan.stack)) required = false;
    // 列表型字段（环境变量、依赖清单）：空数组等于「没有」，不该算需确认
    const hasValue = Array.isArray(current.value)
      ? current.value.length > 0
      : (current.value !== null && current.value !== undefined && current.value !== '');
    let status;
    if (!hasValue) status = required ? 'missing' : 'skip';
    else if (current.confidence === 'high') status = 'ok';
    else status = 'confirm';
    const groupLabel = GROUPS.find((group) => group.id === def.group)?.label || '';
    return { ...def, groupLabel, required, overridable: Boolean(def.overridable), ...current, status };
  });

  // 源码里有 Dockerfile 时，构建完全按它来；这几个参数改了也不会生效。
  // 静默忽略会让人以为改过了，所以显式记下来，由 CLI/Web 提示。
  const ignoredOverrides = scan.hasDockerfile
    ? Object.keys(overrides).filter((key) => ['baseImage', 'installCommand', 'buildCommand', 'startCommand'].includes(key) && overrides[key])
    : [];
  const notes = [...(scan.notes || [])];
  if (ignoredOverrides.length) {
    const labels = { baseImage: '--base', installCommand: '--install', buildCommand: '--compile', startCommand: '--start' };
    notes.push(`源码里有 Dockerfile，构建按它执行：${ignoredOverrides.map((key) => labels[key]).join('、')} 不会生效（要改就改 Dockerfile，或删掉它让工具生成）`);
  }

  // 按分组归拢（只影响组织与顺序）
  const groups = GROUPS.map((group) => ({
    ...group,
    items: items.filter((item) => item.group === group.id),
  })).filter((group) => group.items.length > 0);

  return {
    sourceDir: scan.sourceDir,
    stack: scan.stack,
    hasDockerfile: scan.hasDockerfile,
    ignoredOverrides,
    items,
    groups,
    // 语言（多语言）：扫描到的全部语言；stackLabel 可人工修改
    languages: scan.languages || [],
    // 人工修改过的字段（下游据此判断：系统包/Python 包是否被人工覆盖等）
    edited: [...edited],
    systemEdited: edited.has('systemPackages'),
    pythonEdited: edited.has('pythonPackages'),
    // 覆盖报告：供 CLI/Web/JSON 展示「扫了什么、没解析什么」
    coverage: scan.analysis?.coverage || null,
    // 健康检查的全部候选（推荐值仍是 healthPath 字段；候选供 CLI/Web 选择与 JSON 展示）
    healthCandidates: scan.healthCandidates || [],
    // 下游构建用：栈根（monorepo 子目录）、系统包管理器归类、Python 清单路径
    stackRoot: scan.stackRoot || '',
    systemByManager: scan.analysis?.dependencies?.system?.byManager || null,
    pythonManifests: scan.analysis?.dependencies?.python?.manifests || [],
    notes,
    // 需要人处理的问题
    questions: items.filter((item) => item.status === 'confirm' || item.status === 'missing'),
    blockers: items.filter((item) => item.status === 'missing'),
    value(key) { const found = items.find((item) => item.key === key); return found ? found.value : null; },
  };
}

/** 计划能不能直接执行。 */
export function validatePlan(plan) {
  const errors = [];
  for (const item of plan.blockers) errors.push(`${item.label}：没有值，必须提供`);
  const port = plan.value('port');
  if (port !== null && !(Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) < 65536)) {
    errors.push(`服务端口不合法：${port}`);
  }
  const platform = plan.value('platform');
  if (platform && !PLATFORMS.includes(platform)) errors.push(`目标平台只能是 ${PLATFORMS.join(' / ')}`);
  const tag = plan.value('tag');
  if (tag && !/^[a-z0-9][a-z0-9._/-]*(:[a-zA-Z0-9._-]+)?$/.test(String(tag))) errors.push(`镜像名不合法：${tag}`);
  if (plan.stack === 'unknown' && !plan.hasDockerfile) errors.push('没能识别语言栈，也没有 Dockerfile：请用 --base 和 --start 指定');
  return errors;
}

const MARK = { ok: '✓', confirm: '?', missing: '✗', skip: '·' };
const LIST_KEYS = new Set(['envNames', 'pythonPackages', 'systemPackages', 'frontendDeps', 'backendPackages']);

function displayValue(item) {
  if (LIST_KEYS.has(item.key)) {
    const list = item.value || [];
    if (!list.length) return '（无）';
    // 列表类只列前几个，其余给数量，避免一屏文字
    return list.length <= 6 ? list.join(', ') : `${list.slice(0, 6).join(', ')} …共 ${list.length} 个`;
  }
  return item.value === null || item.value === undefined || item.value === '' ? '—' : String(item.value);
}

/** 人读的计划表：按模块分组展示。 */
export function renderPlan(plan, { color = false } = {}) {
  const paint = (fn, text) => (color ? fn(text) : text);
  const lines = [];
  lines.push(`源码：${plan.value('source')}`);
  const stackLabel = plan.items.find((item) => item.key === 'stackLabel')?.value || plan.stack;
  lines.push(`类型：${stackLabel}${plan.hasDockerfile ? '（有 Dockerfile，直接用它）' : ''}`);
  lines.push('');
  lines.push('打镜像需要这些信息：');
  const width = Math.max(...plan.items.map((item) => item.label.length));
  const groups = plan.groups || [{ id: 'all', label: '', items: plan.items }];
  for (const group of groups) {
    if (group.label) {
      lines.push('');
      lines.push(paint((t) => `\u001b[1m${t}\u001b[0m`, `【${group.label}】${group.desc ? ` ${group.desc}` : ''}`));
    }
    for (const item of group.items) {
      const mark = MARK[item.status];
      const value = displayValue(item);
      const why = item.status === 'ok' ? '' : paint((t) => `\u001b[33m${t}\u001b[0m`, `  ← ${item.source}`);
      lines.push(`  ${mark} ${item.label.padEnd(width)}  ${value}${why}`);
      if (item.key === 'healthPath' && (plan.healthCandidates || []).length > 1) {
        const list = plan.healthCandidates.map((candidate, index) => `${index + 1}) ${candidate.path}`).join('  ');
        lines.push(`  ${' '.repeat(width + 4)}候选：${list}`);
      }
    }
  }
  lines.push('');
  if (plan.notes.length) {
    lines.push('扫描提示：');
    for (const note of plan.notes) lines.push(`  ⚠ ${note}`);
    lines.push('');
  }
  const missing = plan.items.filter((item) => item.status === 'missing');
  const confirm = plan.items.filter((item) => item.status === 'confirm');
  if (missing.length) lines.push(`✗ 缺必填：${missing.map((item) => item.label).join('、')}`);
  if (confirm.length) lines.push(`? 需确认 ${confirm.length} 项（带 ← 的是推测值，来源见上）`);
  lines.push('关键字段可用参数覆盖：--base --start --port --health --platform --tag');
  return lines.join('\n');
}

/** 把用户答案套回计划（交互式确认用）。 */
export function applyAnswers(plan, answers) {
  for (const [key, value] of Object.entries(answers)) {
    const item = plan.items.find((entry) => entry.key === key);
    if (!item) continue;
    if (value === '' || value === null || value === undefined) continue;
    if (key === 'port') item.value = Number(value);
    else if (key === 'stackLabel') item.value = normalizeLanguages(value).join(' + ');
    else if (LIST_FIELDS.has(key)) item.value = toList(value);
    else if (key === 'healthPath' && String(value).toLowerCase() === 'none') item.value = null;
    else item.value = value;
    item.status = 'ok';
    item.source = '你确认的';
    item.confidence = 'high';
    item.confirmed = true;
  }
  plan.blockers = plan.items.filter((item) => item.status === 'missing');
  plan.questions = plan.items.filter((item) => item.status === 'confirm' || item.status === 'missing');
  if (!plan.edited) plan.edited = [];
  for (const key of Object.keys(answers)) if (!plan.edited.includes(key)) plan.edited.push(key);
  plan.systemEdited = plan.edited.includes('systemPackages');
  plan.pythonEdited = plan.edited.includes('pythonPackages');
  return plan;
}
