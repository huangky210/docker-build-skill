// docker-build 的 Web 前端：与 CLI 同一套语义。
// 状态机：scan → confirm → build → (failed? decide) → done/cancelled
const $ = (selector) => document.querySelector(selector);

const STATUS_TEXT = { ok: '已确定', confirm: '需确认', missing: '必填未填', skip: '可跳过' };
let busy = false;
let plan = null;
let initialBlockers = [];
let jobId = null;
let source = null;
let uploaded = null;   // 浏览器上传的压缩包：{ path, name, size }
let eventSource = null;

function toast(text, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'bad' ? 'alert' : 'status');
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

// ---------------------------------------------------------------- 扫描
function setBusy(value) {
  busy = value;
  for (const selector of ['#source', '#scan', '#check-privacy', '#check-vuln', '#upload', '#service', '#module', '#plan-list', '#env-file', '#network', '#build-secret', '#privacy', '#image-scan', '#revert', '#build']) {
    $(selector).disabled = value;
  }
  $('#decide-actions').querySelectorAll('button').forEach((button) => { button.disabled = value; });
  if (!busy && plan && !plan.needsService && (!plan.modules?.length || plan.module)) refreshForm();
  else $('#build').disabled = true;
}

function clearPlan() {
  $('#check-result').classList.add('hidden');
  $('#check-result').textContent = '';
  plan = null;
  editBase = null;
  $('#env-file').value = '';
  $('#network').value = '';
  $('#build-secret').value = '';
  $('#module-row').classList.add('hidden');
  $('#step-confirm').classList.add('hidden');
  $('#service-row').classList.add('hidden');
  $('#plan-list').innerHTML = '';
  $('#build').disabled = true;
}

function clearUpload() {
  uploaded = null;
  $('#upload-hint').textContent = '';
  $('#scan-hint').textContent = '已清理上传文件。再次构建时请重新上传。';
  clearPlan();
}

async function dropUpload() {
  if (!uploaded) return;
  await api('/api/upload', { method: 'DELETE', body: { path: uploaded.path } });
  clearUpload();
}

async function scan(service, module) {
  if (busy) return;
  const typed = $('#source').value.trim();
  const value = typed || uploaded?.path;
  if (!value) return toast('先填源码路径或上传压缩包', 'bad');
  setBusy(true);
  clearPlan();
  $('#step-run').classList.add('hidden');
  $('#subtitle').textContent = '扫描源码并确认参数后再开始构建';
  try {
    if (typed && typed !== uploaded?.path) await dropUpload();
    $('#scan-hint').textContent = '扫描中…';
    const result = await api('/api/plan', { method: 'POST', body: { path: value, service, module } });
    source = value;
    plan = result.plan;
    initialBlockers = result.blockers || [];
    const choices = plan.services || [];
    const selector = $('#service');
    selector.innerHTML = '';
    if (plan.needsService) selector.add(new Option('请选择一个服务目录', '', true, true));
    for (const dir of choices) selector.add(new Option(dir === '.' ? '项目根目录' : dir, dir));
    selector.value = plan.service || '';
    $('#service-row').classList.toggle('hidden', choices.length < 2 && !plan.needsService);
    if (plan.needsService) {
      $('#scan-hint').textContent = `发现 ${choices.length} 个服务。选择要构建的目录后，页面会重新扫描。`;
      return;
    }
    const modules = plan.modules || [];
    const targetModule = $('#module');
    targetModule.innerHTML = '';
    $('#module-row').classList.toggle('hidden', !modules.length);
    if (!plan.module) targetModule.add(new Option('请选择目标模块', '', true, true));
    for (const dir of modules) targetModule.add(new Option(dir, dir));
    targetModule.value = plan.module || '';
    if (modules.length && !plan.module) {
      $('#scan-hint').textContent = '请选择目标模块。构建会保留共同根目录和共享依赖。';
      return;
    }
    $('#secret-row').classList.toggle('hidden', plan.hasDockerfile || !['node', 'python', 'java'].includes(plan.stack));
    renderPlan(plan);
    const cov = plan.coverage;
    const covText = cov ? ` · 扫描 ${cov.scannedFiles} 个文件${cov.unparsed?.length ? ` · ${cov.unparsed.length} 项未解析` : ''}` : '';
    const target = plan.stackRoot ? ` · 服务目录 ${plan.stackRoot}` : '';
    $('#scan-hint').textContent = `扫描完成 · ${plan.stackLabel}${target}${plan.hasDockerfile ? ' · 沿用 Dockerfile' : ''}${covText}`;
    $('#step-confirm').classList.remove('hidden');
  } catch (error) {
    $('#scan-hint').textContent = error.message;
    toast(error.message, 'bad');
  } finally {
    setBusy(false);
  }
}

async function uploadArchive(file) {
  if (!file || busy) return;
  const hint = $('#upload-hint');
  setBusy(true);
  try {
    await dropUpload();
    clearPlan();
    $('#step-run').classList.add('hidden');
    hint.textContent = `上传中 · ${file.name}（${(file.size / 1024 / 1024).toFixed(1)} MB）`;
    const form = new FormData();
    form.append('file', file, file.name);
    const response = await fetch('/api/upload', { method: 'POST', body: form });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `上传失败（${response.status}）`);
    uploaded = data;
    $('#source').value = '';
    hint.textContent = `已上传 ${data.name}（${(data.size / 1024 / 1024).toFixed(1)} MB）`;
  } catch (error) {
    hint.textContent = error.message;
    toast(error.message, 'bad');
    return;
  } finally {
    $('#upload').value = '';
    setBusy(false);
  }
  $('#scan-hint').textContent = '请选择独立扫描或预览构建计划。';
}

const PLATFORMS = ['linux/amd64', 'linux/arm64'];
const LANGUAGE_OPTIONS = ['Node.js', 'Python', 'Go', '静态站点', 'Java', 'Ruby', 'PHP', 'Rust', '.NET'];
const LIST_KEYS = ['envNames', 'frontendDeps', 'backendPackages', 'pythonPackages', 'systemPackages'];
// 依赖环境分组在页面上拆成「前端依赖 / 后端依赖」两块可折叠面板
const DEPS_PANELS = {
  frontend: { title: '前端依赖', keys: ['frontendDeps'] },
  backend: { title: '后端依赖', keys: ['backendPackages', 'pythonPackages', 'systemPackages', 'backendDeps'] },
};
const DEPS_PANEL_KEYS = new Set([...DEPS_PANELS.frontend.keys, ...DEPS_PANELS.backend.keys]);
let editBase = null; // 渲染时的基准计划（用于判断哪些字段被人工改过）

function valueToString(item) {
  if (Array.isArray(item.value)) return item.value.join(', ');
  return item.value === null || item.value === undefined ? '' : String(item.value);
}

function normalizeForCompare(key, value) {
  const text = String(value ?? '');
  if (LIST_KEYS.includes(key)) return text.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean).join(',');
  if (key === 'stackLabel') return text.split(/[,，+、]+/).map((item) => item.trim()).filter(Boolean).join(' + ');
  return text.trim();
}

/** 渲染计划：按模块分组；所有字段都可人工修改；依赖拆成前端/后端折叠面板。 */
function renderPlan(data) {
  const list = $('#plan-list');
  editBase = data;
  $('#plan-summary').textContent = '标记为“仅记录”的字段只供核对。修改源码或切换服务后，请重新确认计划。';

  // 按 groups 顺序分组；没有 groups 时退化为单组（向后兼容旧 payload）
  const groups = data.groups?.length ? data.groups : [{ id: 'all', label: '全部字段', desc: '', items: data.items.map((item) => item.key) }];
  const byKey = new Map(data.items.map((item) => [item.key, item]));
  const candidates = data.healthCandidates || [];
  list.innerHTML = groups.map((group) => renderGroup(group, byKey, candidates)).join('')
    + (candidates.length ? `<datalist id="health-candidates">${candidates.map((candidate) => `<option value="${escapeAttr(candidate.path)}">${escapeHtml(candidate.file || '')}</option>`).join('')}</datalist>` : '')
    + `<datalist id="language-options">${LANGUAGE_OPTIONS.map((lang) => `<option value="${escapeAttr(lang)}"></option>`).join('')}</datalist>`;

  // 健康路径候选快捷按钮：点一下填进输入框
  list.querySelectorAll('[data-hp]').forEach((button) => {
    button.onclick = () => {
      const input = list.querySelector('input[data-key="healthPath"]');
      if (!input) return;
      input.value = button.dataset.hp;
      input.focus();
      refreshForm();
    };
  });
  // 语言多选 chips：点击切换该语言是否包含在「语言 / 运行时」里
  list.querySelectorAll('[data-lang]').forEach((button) => {
    button.onclick = () => {
      const input = list.querySelector('input[data-key="stackLabel"]');
      if (!input) return;
      const langs = input.value.split(/[,，+、]+/).map((item) => item.trim()).filter(Boolean);
      const lang = button.dataset.lang;
      const at = langs.indexOf(lang);
      if (at >= 0) langs.splice(at, 1); else langs.push(lang);
      input.value = langs.join(' + ');
      refreshForm();
      list.querySelectorAll('[data-lang]').forEach((chip) => {
        chip.classList.toggle('active', langs.includes(chip.dataset.lang));
      });
    };
  });

  for (const item of data.items) {
    const input = list.querySelector(`[data-key="${item.key}"]`);
    if (!input) continue;
    input.setAttribute('aria-label', item.label);
    input.required = Boolean(item.required);
    if (item.effect === 'ignored') input.disabled = true;
  }
  refreshForm();
}

function refreshForm() {
  if (!plan || plan.needsService) return;
  const overrides = collectOverrides();
  const changedSource = Boolean(overrides.source?.trim());
  const customPython = plan.stack === 'python' && 'pythonPackages' in overrides;
  // 跟随扫描器生成的 Python 启动命令，不覆盖用户手工改写的命令。
  if (plan.pythonServer && !('startCommand' in overrides)) {
    const command = $('#plan-list [data-key="startCommand"]');
    const port = $('#plan-list [data-key="port"]').value.trim();
    command.value = `${plan.pythonServer} --port ${port}`;
    command.dataset.autoStart = command.value;
  }
  $('#decide-actions').querySelectorAll('button').forEach((button) => {
    button.disabled = busy || (changedSource && button.dataset.action !== 'abort');
  });
  const errors = [];
  let pending = 0;
  for (const input of document.querySelectorAll('#plan-list [data-key]')) {
    const key = input.dataset.key;
    const item = plan.items.find((entry) => entry.key === key);
    const value = input.value.trim();
    const row = input.closest('.plan-row');
    const skipInstall = key === 'installCommand' && customPython;
    if (key === 'installCommand') {
      input.disabled = skipInstall || item.effect === 'ignored';
      input.required = item.required && !skipInstall;
      const required = row.querySelector('.req');
      if (required) required.hidden = skipInstall;
    }
    let invalid = '';
    if (input.required && !value) invalid = `请填写${item.label}`;
    else if (key === 'port' && !(/^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 65535)) invalid = '端口应为 1 到 65535 的整数';
    else if (key === 'healthPath' && value && !/^none$/i.test(value)
      && (!/^\/(?!\/)/.test(value) || /[\s\\\x00-\x1f\x7f#]/.test(value))) invalid = '健康路径应以单个 / 开头，不含空白、反斜杠或片段。留空使用 TCP。';
    if (invalid) errors.push(invalid);
    const state = skipInstall ? 'skip' : invalid ? 'missing' : (key in overrides ? 'ok' : item.status);
    const chip = row.querySelector('.chip');
    chip.className = `chip ${state}`;
    chip.textContent = skipInstall ? '已用 Python 清单' : invalid ? (value ? '请修正' : '必填未填') : (key in overrides ? '已修改' : STATUS_TEXT[state]);
    row.className = `plan-row ${state}`;
    input.setAttribute('aria-invalid', Boolean(invalid));
    if (state === 'confirm' || state === 'missing') pending++;
  }
  $('#plan-count').textContent = pending ? `${pending} 项待确认` : '参数已填写';
  $('#build').textContent = changedSource ? '重新扫描新源码' : '确认并构建';
  // 扫描返回的缺项会随着输入消失。最终校验始终由服务端执行。
  const blockers = Object.keys(overrides).length || errors.length ? errors : initialBlockers;
  const notes = [...(plan.notes || [])];
  if (customPython) notes.unshift('手工填写的 Python 依赖清单优先，安装命令不会执行。');
  $('#build').disabled = busy || (!changedSource && blockers.length > 0);
  $('#blockers').textContent = changedSource
    ? '源码已更改。重新扫描会清空原计划的手工修改，待确认后再构建。'
    : [...blockers, ...notes].join(' · ');
}

function renderGroup(group, byKey, candidates) {
  const heading = `<h3 class="plan-group-title">${escapeHtml(group.label)}${group.desc ? `<span class="muted"> · ${escapeHtml(group.desc)}</span>` : ''}</h3>`;
  if (group.id !== 'deps') {
    const rows = (group.items || []).map((key) => byKey.get(key)).filter(Boolean).map((item) => planRow(item, candidates)).join('');
    return `<section class="plan-group" data-group="${escapeAttr(group.id)}">${heading}${rows}</section>`;
  }
  // 依赖环境：装依赖 / 环境变量是普通行；依赖清单分前端、后端两块折叠面板
  const rows = (group.items || []).map((key) => byKey.get(key)).filter(Boolean);
  const before = rows.filter((item) => !DEPS_PANEL_KEYS.has(item.key) && item.key !== 'envNames');
  const after = rows.filter((item) => item.key === 'envNames');
  const panel = (id, countText, items) => {
    const cfg = DEPS_PANELS[id];
    const body = items.map((item) => planRow(item, candidates)).join('');
    return `<details class="dep-panel" data-panel="${id}"><summary><span class="dep-title">${cfg.title}</span><span class="dep-count">${countText}</span><span class="dep-hint">点击展开查看 / 修改 / 确认全部</span></summary><div class="dep-body">${body}</div></details>`;
  };
  const frontendItems = DEPS_PANELS.frontend.keys.map((key) => byKey.get(key)).filter(Boolean);
  const backendItems = DEPS_PANELS.backend.keys.map((key) => byKey.get(key)).filter(Boolean);
  const count = (key) => (byKey.get(key)?.value || []).length;
  return `<section class="plan-group" data-group="deps">${heading}
    ${before.map((item) => planRow(item, candidates)).join('')}
    ${panel('frontend', `${count('frontendDeps')} 个`, frontendItems)}
    ${panel('backend', `包 ${count('backendPackages')} 个 · Python ${count('pythonPackages')} 个 · 系统包 ${count('systemPackages')} 个`, backendItems)}
    ${after.map((item) => planRow(item, candidates)).join('')}
  </section>`;
}

function planRow(item, candidates = []) {
  const value = valueToString(item);
  const editable = item.overridable !== false; // 所有字段默认都可人工修改
  let input;
  if (item.key === 'healthPath') {
    input = `<input data-key="healthPath" list="health-candidates" value="${escapeAttr(value)}" placeholder="留空＝TCP 探活" />`;
  } else if (item.key === 'platform') {
    const options = [...new Set([...PLATFORMS, value].filter(Boolean))];
    input = `<select data-key="platform">${options.map((platform) => `<option value="${escapeAttr(platform)}"${platform === value ? ' selected' : ''}>${escapeHtml(platform)}</option>`).join('')}</select>`;
  } else if (item.key === 'stackLabel') {
    input = `<input data-key="stackLabel" list="language-options" value="${escapeAttr(value)}" placeholder="可多种语言，如 Node.js + Python" />`;
  } else if (LIST_KEYS.includes(item.key)) {
    input = `<input data-key="${item.key}" value="${escapeAttr(value)}" placeholder="逗号分隔，可增删；留空表示清空" />`;
  } else {
    input = `<input data-key="${item.key}" value="${escapeAttr(value)}" />`;
  }
  const healthCandidates = item.key === 'healthPath' && candidates.length
    ? `<div class="cand-line">候选：${candidates.map((candidate) => `<button type="button" class="cand" data-hp="${escapeAttr(candidate.path)}" title="${escapeAttr(candidate.file || '')}">${escapeHtml(candidate.path)}</button>`).join('')}<button type="button" class="cand" data-hp="" title="不用健康路径，用 TCP 探活">TCP 探活</button></div>`
    : '';
  const currentLangs = item.key === 'stackLabel' ? value.split(/[,，+、]+/).map((x) => x.trim()).filter(Boolean) : [];
  const languageChips = item.key === 'stackLabel'
    ? `<div class="cand-line">常用语言：${LANGUAGE_OPTIONS.map((lang) => `<button type="button" class="cand${currentLangs.includes(lang) ? ' active' : ''}" data-lang="${escapeAttr(lang)}">${escapeHtml(lang)}</button>`).join('')}</div>`
    : '';
  const effect = item.effect === 'ignored' ? '由构建文件或模板决定' : item.effect === 'record' ? '仅记录' : '';
  const sourceLine = `<span class="muted">← ${escapeHtml(item.source || '')}${item.desc ? ` · ${escapeHtml(item.desc)}` : ''}</span>`;
  return `<div class="plan-row ${item.status}" data-row="${item.key}" data-group="${escapeAttr(item.group || '')}">
    <div class="plan-label">${escapeHtml(item.label)}${item.required ? '<span class="req">必填</span>' : ''}${effect ? `<span class="ovr">${effect}</span>` : ''}</div>
    <div class="plan-value">${editable ? input : `<code>${escapeHtml(value)}</code>`}${healthCandidates}${languageChips}</div>
    <div class="plan-status"><span class="chip ${item.status}">${STATUS_TEXT[item.status] || item.status}</span></div>
    <div class="plan-source">${sourceLine}</div>
  </div>`;
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const escapeAttr = escapeHtml;

/** 收集被人工改过的字段（只提交与扫描结果不同的值，避免把未改的推断值当成人工覆盖）。 */
function collectOverrides() {
  const overrides = {};
  for (const input of document.querySelectorAll('#plan-list [data-key]')) {
    const key = input.dataset.key;
    const raw = input.value;
    if (raw === input.dataset.autoStart) continue;
    const baseItem = editBase?.items?.find((item) => item.key === key);
    const baseValue = baseItem ? (Array.isArray(baseItem.value) ? baseItem.value.join(',') : (baseItem.value ?? '')) : '';
    if (normalizeForCompare(key, raw) === normalizeForCompare(key, baseValue)) continue;
    overrides[key] = String(raw);
  }
  if (plan?.stack === 'python' && 'pythonPackages' in overrides) delete overrides.installCommand;
  return overrides;
}

// ---------------------------------------------------------------- 构建
async function build() {
  if (busy || !source || !plan || plan.needsService) return;
  const overrides = collectOverrides();
  if (overrides.source?.trim()) {
    $('#source').value = overrides.source.trim();
    await scan();
    return;
  }
  if ($('#build').disabled) return;
  const config = $('#build-secret').value.trim();
  const policy = $('#image-scan').value;
  const body = { privacyStrict: $('#privacy').value === 'strict', scan: Boolean(policy),
    scanScanners: policy === 'secret' ? 'secret' : 'vuln,secret', scanFailOn: policy === 'secret' ? 'unknown' : policy,
    path: source, service: plan.service, module: plan.module, overrides, envFile: $('#env-file').value.trim(),
    network: $('#network').value.trim() || undefined, buildSecrets: config ? [config] : [] };
  await submit('/api/build', body);
}

async function submit(url, body) {
  if (busy) return;
  setBusy(true);
  try {
    const result = await api(url, { method: 'POST', body });
    if (body.action === 'retry-env') $('#env-file').value = body.envFile.trim();
    if (body.action === 'retry-health') $('#plan-list [data-key="healthPath"]').value = body.healthPath.trim();
    jobId = result.jobId;
    $('#step-run').classList.remove('hidden');
    $('#decide').classList.add('hidden');
    $('#steps').innerHTML = '';
    $('#log').textContent = '';
    $('#job-id').textContent = jobId;
    $('#cancel').disabled = false;
    $('#cancel').classList.remove('hidden');
    $('#step-run').scrollIntoView({ block: 'nearest' });
    follow(jobId);
  } catch (error) {
    setBusy(false);
    toast(error.message, 'bad');
  }
}

function complete(payload) {
  $('#cancel').classList.add('hidden');
  if (uploaded && ['done', 'cancelled'].includes(payload.status)) clearUpload();
  setBusy(false);
  renderReport(payload.report, payload.status);
}

function follow(id) {
  eventSource?.close();
  const stream = new EventSource(`/api/jobs/${id}/events`);
  eventSource = stream;
  stream.onmessage = (event) => {
    if (id !== jobId) return;
    const payload = JSON.parse(event.data);
    if (payload.line !== undefined) {
      const log = $('#log');
      log.textContent += `${payload.line}\n`;
      log.scrollTop = log.scrollHeight;
      $('#steps').innerHTML = extractSteps(log.textContent);
    } else if (payload.done) {
      stream.close();
      eventSource = null;
      complete(payload);
    }
  };
  // SSE 中断时用状态接口补齐结果，避免页面一直锁在构建中。
  stream.onerror = async () => {
    stream.close();
    eventSource = null;
    const poll = async () => {
      if (jobId !== id) return;
      try {
        const state = await api(`/api/jobs/${id}`);
        $('#log').textContent = state.lines.join('\n');
        if (state.status !== 'running') return complete(state);
        setTimeout(poll, 1000);
      } catch (error) {
        $('#cancel').classList.add('hidden');
        setBusy(false);
        toast(`无法确认任务状态，重试前请检查任务 ${id}。 ${error.message}`, 'bad');
      }
    };
    await poll();
  };
}

/** 从日志文本里实时抽取步骤状态（构建/冒烟/测试）。 */
function extractSteps(text) {
  const steps = [
    { name: '构建镜像', match: /构建完成|构建失败/ },
    { name: '冒烟检查', match: /冒烟通过|冒烟失败/ },
    { name: '运行测试', match: /测试通过|测试失败/ },
  ];
  return steps.map((step) => {
    const line = text.split('\n').reverse().find((item) => step.match.test(item)) || '';
    const failed = /失败/.test(line);
    const done = Boolean(line);
    return `<div class="step ${done ? (failed ? 'failed' : 'ok') : 'pending'}">${done ? (failed ? '✗' : '✓') : '·'} ${step.name}</div>`;
  }).join('');
}

function renderReport(report, status) {
  if (status === 'cancelled') {
    $('#steps').innerHTML = '';
    showDecide('构建已中断', ['确认参数后可重新构建'], [], 'ok');
    return;
  }
  if (!report) return;
  $('#steps').innerHTML = (report.steps || []).map((step) => {
    const icon = step.status === 'ok' ? '✓' : step.status === 'failed' ? '✗' : '·';
    return `<div class="step ${step.status}">${icon} ${escapeHtml(step.name)} <span class="muted">${escapeHtml(step.detail || '')}</span></div>`;
  }).join('');
  if (report.ok) {
    toast(report.smokeSkipped ? '构建完成（冒烟被跳过，不代表服务可访问）' : '构建完成，冒烟通过', 'ok');
    $('#subtitle').textContent = `镜像 ${report.image} · ${(report.sizeBytes / 1024 ** 2).toFixed(0)} MB · ${report.platform}`;
    return;
  }
  // 失败：停下问用户下一步
  const options = [];
  if (report.failedAt === 'smoke') {
    options.push({ action: 'retry-env', label: '注入环境变量文件后重试', prompt: '请填本机 env 文件路径，无需输入密钥' });
    const candidates = (plan?.healthCandidates || []).map((candidate) => candidate.path);
    options.push({ action: 'retry-health', label: '改健康路径重试', prompt: `健康路径（候选 ${candidates.join('、') || '无'}，留空使用 TCP 探活）` });
    options.push({ action: 'skip-smoke', label: '跳过探活继续' });
  }
  if (report.failedAt === 'scan') options.push({ action: 'retry', label: '按原策略重试' });
  if (['build', 'smoke', 'test'].includes(report.failedAt)) {
    options.push({ action: 'retry', label: '重试（保持参数）' });
    options.push({ action: 'retry-no-cache', label: '无缓存重试' });
  }
  options.push({ action: 'abort', label: '结束' });
  const tail = report.buildLogTail || report.containerLogTail || report.test?.tail || '';
  showDecide(`构建没通过：卡在「${report.failedAt}」`, report.nextSteps || [], options, 'bad', tail);
}

function showDecide(title, nextSteps, options, kind, tail = '') {
  $('#decide').classList.remove('hidden');
  $('#decide').classList.toggle('ok', kind === 'ok');
  $('#decide-title').textContent = title;
  const actions = $('#decide-actions');
  actions.innerHTML = nextSteps.map((step) => `<div class="next">→ ${escapeHtml(step)}</div>`).join('') + options.map((option) => `<button data-action="${option.action}" data-prompt="${escapeAttr(option.prompt || '')}" class="${option.action === 'abort' ? 'ghost' : 'primary'}">${escapeHtml(option.label)}</button>`).join('');
  $('#decide-tail').textContent = tail;
  actions.querySelectorAll('button').forEach((button) => {
    button.onclick = async () => {
      const action = button.dataset.action;
      if (busy) return;
      let answer = '';
      if (button.dataset.prompt) {
        const raw = window.prompt(button.dataset.prompt, '');
        if (raw === null) return; // 取消弹窗：什么都不做，不能当成「清空」
        answer = raw;
      }
      if (action === 'retry-env' && !answer.trim()) { toast('需要填 env 文件路径', 'bad'); return; }
      const body = { action };
      if (action === 'retry-health') body.healthPath = answer;
      if (action === 'retry-env') body.envFile = answer;
      const url = `/api/jobs/${jobId}/decide`;
      if (action !== 'abort') return submit(url, body);
      setBusy(true);
      try {
        await api(url, { method: 'POST', body });
        if (uploaded) clearUpload();
        $('#decide').classList.add('hidden');
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        setBusy(false);
      }
    };
  });
}

// ---------------------------------------------------------------- 中断
async function cancel() {
  if (!jobId) return;
  $('#cancel').disabled = true;
  try {
    await api(`/api/jobs/${jobId}/cancel`, { method: 'POST', body: {} });
    toast('构建已中断', 'ok');
  } catch (error) {
    $('#cancel').disabled = false;
    toast(error.message, 'bad');
  }
}

async function inspect(mode) {
  if (busy) return;
  const typed = $('#source').value.trim();
  const path = typed || uploaded?.path;
  if (!path) return toast('先填源码路径或上传压缩包', 'bad');
  const controller = new AbortController();
  const stop = $('#stop-check');
  const hint = $('#scan-hint');
  const output = $('#check-result');
  setBusy(true);
  clearPlan();
  $('#step-run').classList.add('hidden');
  $('#subtitle').textContent = '仅检查源码，不构建镜像';
  stop.classList.remove('hidden');
  stop.onclick = () => controller.abort();
  try {
    if (typed) await dropUpload();
    hint.textContent = mode === 'privacy' ? '正在检查敏感文件和疑似密钥…' : '正在检查依赖漏洞，首次更新漏洞库可能需要几分钟…';
    const report = await api('/api/inspect', { method: 'POST', body: { mode, path }, signal: controller.signal });
    hint.textContent = report.coverage.partial ? '覆盖不完整，请查看跳过项。' : '扫描完成，请复核发现和检查范围。';
    output.textContent = report.detail;
    output.classList.remove('hidden');
  } catch (error) {
    hint.textContent = controller.signal.aborted ? '已停止扫描' : error.message;
  } finally {
    stop.onclick = null;
    stop.classList.add('hidden');
    setBusy(false);
  }
}

$('#check-privacy').onclick = () => inspect('privacy');
$('#check-vuln').onclick = () => inspect('vuln');
$('#scan').onclick = () => scan();
$('#module').onchange = () => scan(plan?.service, $('#module').value || undefined);
$('#service').onchange = () => scan($('#service').value);
$('#plan-list').oninput = refreshForm;
$('#source').onkeydown = (event) => { if (event.key === 'Enter') scan(); };
$('#source').oninput = () => {
  if (busy) return;
  clearPlan();
  $('#step-run').classList.add('hidden');
  $('#scan-hint').textContent = '请先扫描新路径';
};
$('#upload').onchange = () => uploadArchive($('#upload').files[0]);
$('#build').onclick = build;
$('#cancel').onclick = cancel;
$('#revert').onclick = () => { if (plan) renderPlan(plan); };
