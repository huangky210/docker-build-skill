// `tc build <路径>`：给一个代码目录或压缩包，扫描 → 确认 → 构建 → 冒烟 → 测试。
//
// 这是这套工具现在的主入口：不需要 profile、不需要契约、不需要门禁。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { chmod, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { docker } from '../runtime.mjs';
import { prepareSource, scanSource } from './scan.mjs';
import { buildPlan, validatePlan, renderPlan, FIELDS } from './plan.mjs';
import { redactSecrets, redactPayload } from '../redaction.mjs';
import { requestedScan } from './scan-cli.mjs';
import { applyPrivacy } from './preflight.mjs';
import { buildInputs, runtimeRedactor } from './inputs.mjs';
import { buildImage, renderReport, abortBuild, buildTimeout } from './build.mjs';

const C = {
  dim: (t) => `\u001b[2m${t}\u001b[0m`,
  bold: (t) => `\u001b[1m${t}\u001b[0m`,
  green: (t) => `\u001b[32m${t}\u001b[0m`,
  red: (t) => `\u001b[31m${t}\u001b[0m`,
  amber: (t) => `\u001b[33m${t}\u001b[0m`,
  cyan: (t) => `\u001b[36m${t}\u001b[0m`,
};

/** 默认就会问的字段：关键字段 + 需要确认/缺失的可问项。 */
function isDefaultAsked(item) {
  if (item.effect === 'ignored') return false;
  return Boolean(item.keyField) || ((item.status === 'missing' || item.status === 'confirm') && item.ask !== false);
}

function displayValue(item) {
  if (Array.isArray(item.value)) return item.value.join(', ');
  return item.value === null || item.value === undefined ? '' : String(item.value);
}

async function promptValue(rl, text) {
  return (await rl.question(rl.redact(text), { signal: rl.cancelSignal })).trim();
}

/** 问单个字段：回车保留当前值；健康检查可输候选编号；健康检查空值表示 TCP 探活。 */
async function askField(item, plan, rl, write) {
  const current = displayValue(item);
  const healthCandidates = (plan.healthCandidates || []).map((candidate) => candidate.path);
  let hint;
  if (item.status === 'missing') hint = C.red('必填');
  else if (item.status === 'confirm') hint = C.dim(`推测：${item.source}`);
  else hint = C.dim(`自动识别：${item.source}（回车保留，输入新值可覆盖）`);
  if (item.key === 'healthPath' && healthCandidates.length > 1) {
    write(`  ${item.label} 候选：${healthCandidates.map((path, index) => `${index + 1}) ${path}`).join('  ')}（输编号、路径或 none；留空=保留当前）`);
  }
  if (item.key === 'stackLabel') write(`  ${item.label} 可写多种语言（如 "Node.js + Python"）`);
  if (item.key === 'source') write(`  ${item.label} 改成新路径后，会按新路径重新扫描再构建`);
  // 空值也给出明确的 `[空] ` 占位，提示「回车保留为空」；同时让提示以 `] ` 结尾便于脚本识别
  const placeholder = item.key === 'healthPath' ? '[留空=TCP 探活] ' : '[空] ';
  const prompt = `  ${item.label}${item.desc ? C.dim(`（${item.desc}）`) : ''} ${hint}\n    ${current ? `[${current}] ` : placeholder}`;
  let answer = await promptValue(rl, prompt);
  if (item.key === 'healthPath' && /^\d+$/.test(answer)) {
    const picked = healthCandidates[Number(answer) - 1];
    if (picked) answer = picked;
  }
  return answer;
}

/** 第一轮：逐项确认关键字段 + 需要确认/缺必填的字段。 */
async function confirmInteractively(plan, rl, write) {
  const answers = {};
  for (const item of plan.items) {
    if (!isDefaultAsked(item)) continue;
    if (item.status === 'ok' && !item.keyField) continue;
    const answer = await askField(item, plan, rl, write);
    if (answer) answers[item.key] = answer;
    else if (item.status === 'missing') {
      // 必填项不能空着往下走
      const retry = await promptValue(rl, `  ${C.red('这项必须有值')}，请填 ${item.label}：`);
      if (retry) answers[item.key] = retry;
    }
  }
  return answers;
}

/** 第二轮（可选）：逐项查看/修改其余全部字段（依赖清单、语言、环境变量、报告字段等）。 */
async function editRemainingInteractively(plan, rl, write, items) {
  const answers = {};
  write('');
  write('逐项修改其余字段（直接回车＝保留当前值）');
  for (const item of items) {
    const answer = await askField(item, plan, rl, write);
    if (answer) answers[item.key] = answer;
  }
  return answers;
}

async function askYesNo(rl, question) {
  const answer = (await promptValue(rl, question)).toLowerCase();
  return answer === 'y' || answer === 'yes' || answer === '是';
}

/** 命令行选项 → overrides（含 --set key=value 的任意字段）。 */
function optionOverrides(options) {
  const overrides = {
    tag: options.tag,
    platform: options.platform,
    port: options.port,
    baseImage: options.base,
    startCommand: options.start,
    healthPath: options.health === undefined ? undefined : options.health,
    testCommand: options.test,
    installCommand: options.install,
    buildCommand: options.compile,
    envNames: options.env,
    pythonPackages: options['python-packages'],
    systemPackages: options['system-packages'],
    frontendDeps: options['frontend-deps'],
    backendPackages: options['backend-packages'],
    stackLabel: options.languages,
  };
  for (const pair of options.set || []) {
    const at = String(pair).indexOf('=');
    if (at <= 0) throw new Error(`--set 需要 key=value 形式：${pair}`);
    const key = pair.slice(0, at).trim();
    if (!FIELDS.some((field) => field.key === key)) throw new Error(`--set 未知字段：${key}`);
    overrides[key] = pair.slice(at + 1);
  }
  return overrides;
}

// 只有所有请求的步骤都结束后，才能给调用方返回最终状态。
// 在同一文件系统上暂存，避免失败时用残缺 tar 覆盖上一次交付。
export async function finishDelivery(report, options, runDocker = docker) {
  if (!report.ok) return;
  const { signal } = options;
  // 冒烟与测试使用不可变 ID。save/rmi 需要标签，避免其它进程改写标签后误交付或误删。
  async function checkTag() {
    signal?.throwIfAborted();
    if (!report.imageId) return;
    const result = await runDocker(['image', 'inspect', '--format', '{{.Id}}', report.tag], { signal, timeoutMs: 30000 });
    if (result.tail.trim().split('\n').at(-1) !== report.imageId) {
      throw new Error(`标签 ${report.tag} 已指向其他镜像，已停止交付与清理`);
    }
  }
  if (options.save) {
    const file = String(options.save);
    let tmp;
    try {
      tmp = await mkdtemp(path.join(path.dirname(file), '.tc-save-'));
      const staged = path.join(tmp, 'image.tar');
      await checkTag();
      await runDocker(['save', '-o', staged, report.tag], { signal, timeoutMs: 3600_000 });
      const info = await stat(staged);
      if (!info.isFile() || !info.size) throw new Error('导出文件为空或类型错误');
      if (process.platform !== 'win32') await chmod(staged, 0o600);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(staged, { signal })) hash.update(chunk);
      const sha256 = hash.digest('hex');
      await checkTag();
      signal?.throwIfAborted();
      await rename(staged, file);
      report.export = { ok: true, path: file, sizeBytes: info.size, sha256 };
      report.steps.push({ name: '导出镜像', status: 'ok', detail: `${file}（${info.size} 字节） SHA-256 ${sha256}` });
    } catch (error) {
      signal?.throwIfAborted();
      report.ok = false;
      report.failedAt = 'export';
      report.export = { ok: false, path: file, error: error.message };
      report.steps.push({ name: '导出镜像', status: 'failed', detail: error.message });
      report.nextSteps = [`未主动删除标签 ${report.tag}。核对镜像 ID、导出目录、权限和磁盘空间后重新导出。`];
      return;
    } finally {
      if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (options.rm) {
    try {
      await checkTag();
      signal?.throwIfAborted();
      await runDocker(['rmi', report.tag], { signal, timeoutMs: 120000 });
      report.cleanup = { ok: true };
      report.steps.push({ name: '清理镜像', status: 'ok', detail: `已移除本地标签 ${report.tag}` });
    } catch (error) {
      signal?.throwIfAborted();
      report.ok = false;
      report.failedAt = 'cleanup';
      report.cleanup = { ok: false, error: error.message };
      report.steps.push({ name: '清理镜像', status: 'failed', detail: error.message });
      report.nextSteps = [`请检查本地镜像 ${report.tag} 的使用情况，再决定是否清理。`];
    }
  }
}

/**
 * @param {object} args
 * @param {string} args.input 代码目录或压缩包
 * @param {object} args.options 命令行选项
 * @param {object} args.io 注入的 io（测试用）
 */
export async function cmdBuild({ input, options = {}, io = {} }) {
  let redact = redactSecrets;
  const out = io.stdout || process.stdout;
  // --json 时 stdout 必须只有 JSON（给 agent/脚本解析），人读信息走 stderr
  // CLI 可能立即退出。等待管道写完，避免大型计划被截成无效的 JSON。
  const writeJson = (value) => new Promise((resolve, reject) => {
    out.write(JSON.stringify(redactPayload(value, redact), null, 2) + '\n', (error) => error ? reject(error) : resolve());
  });
  const human = options.json ? (io.stderr || process.stderr) : out;
  const write = (text = '') => human.write(`${redact(text)}\n`);
  const color = Boolean(out.isTTY);
  const paint = (fn, text) => (color ? fn(text) : text);
  const log = (message) => write(`  ${paint(C.dim, message)}`);
  // --json 是给 agent/脚本的机器协议：不接受交互输入，缺信息时用退出码 2 + JSON 报告
  const interactive = Boolean((io.stdin || process.stdin).isTTY && !options.yes && !options.json);
  // --set source=<路径> 等价于把输入换成新路径（任何字段都能覆盖）
  const overrides = optionOverrides(options);
  const inputPath = typeof overrides.source === 'string' && overrides.source.trim() ? overrides.source.trim() : input;
  delete overrides.source;
  if (!inputPath) throw new Error('用法：tc build <代码目录或压缩包> [选项]');

  // ① 准备源码
  const controller = new AbortController();
  const { signal } = controller;
  let source, rl, stopping;
  const onSignal = () => {
    if (signal.aborted) return;
    controller.abort();
    write(paint(C.amber, '已中断，正在清理容器和临时文件…'));
    stopping = abortBuild();
  };
  function terminal() {
    const input = createInterface({ input: io.stdin || process.stdin, output: out });
    input.cancelSignal = signal;
    input.redact = (text) => redact(text);
    input.on('SIGINT', onSignal);
    return input;
  }
  function detach() {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    source = await prepareSource(inputPath, { signal });
    signal.throwIfAborted();
    write(paint(C.bold, '扫描源码'));
    const dryRun = Boolean(options.dryRun || options['dry-run']);
    const privacyStrict = Boolean(options['privacy-strict']);
    const allowSensitive = Boolean(options['allow-sensitive']);
    const timeout = buildTimeout(options['build-timeout']);
    let envFile = options['runtime-env-file'] || options['env-file'] || options.envFile || null;
    if (!dryRun) redact = await runtimeRedactor(envFile);
    let scan = await scanSource(source.dir, { service: options.service, module: options.module });
    if (interactive && !dryRun && scan.needsService) {
      rl = terminal();
      const entries = scan.services;
      write('选择构建目标（源码相对目录）');
      entries.forEach((service, i) => write(`  ${i + 1}) ${service}`));
      const pick = await promptValue(rl, '  服务编号或目录 > ');
      const service = entries[Number(pick) - 1] || pick;
      if (service) scan = await scanSource(source.dir, { service, module: options.module });
    }
    signal.throwIfAborted();
    if (interactive && !dryRun && scan.modules.length > 1 && !scan.module) {
      rl ??= terminal();
      write('选择运行模块（保留共同根目录和共享包）');
      scan.modules.forEach((name, i) => write('  ' + (i + 1) + ') ' + name));
      const pick = await promptValue(rl, '  模块编号或目录 > ');
      const module = scan.modules[Number(pick) - 1] || pick;
      if (module) scan = await scanSource(source.dir, { service: scan.service, module });
    }
    if (!scan.needsService && scan.stack === 'unknown' && !scan.hasDockerfile) {
      write(paint(C.amber, '⚠ 没有识别出可构建的项目清单或服务入口'));
      write(paint(C.dim, '  可以继续，但需要用 --base 和 --start 明确指定基础镜像与启动命令'));
    }

    // ② 生成计划（--set / 具体参数覆盖任意字段）
    let plan = buildPlan({
      scan,
      overrides,
      sourceLabel: source.archive || source.dir,
    });

    let inputs, scanOptions, privacyBlockers;
    const prepare = async () => {
      inputs = await buildInputs(plan, options.network, options['build-secret']);
      const reserved = [envFile, options.save, source.archive, ...inputs.secrets.map((entry) => entry.file)];
      scanOptions = await requestedScan(options, source.dir, reserved);
      privacyBlockers = await applyPrivacy(plan, { ...inputs, envFile, signal, privacyStrict, allowSensitive,
        save: options.save, archive: source.archive });
      if (scanOptions) plan.notes.push('将使用本地 Trivy 扫描，漏洞库可能联网更新。报告和 SBOM 含敏感元数据。');
    };
    await prepare();
    write('');
    write(paint(C.bold, '打镜像需要这些信息'));
    write(renderPlan(plan, { color }));

    // ③ 确认
    if (inputs.network) write('冒烟与测试网络：' + inputs.network);
    if (inputs.secrets.length) write('临时挂载构建配置：' + inputs.secrets.map((s) => s.id).join('、'));
    const choices = { services: plan.services, service: plan.service, needsService: plan.needsService,
      module: plan.module, modules: plan.modules, network: inputs.network, buildSecrets: inputs.secrets.map((s) => s.id) };
    const blockers = [...validatePlan(plan), ...privacyBlockers];
    for (const reason of privacyBlockers) write(paint(C.red, reason));
    if (dryRun) {
      const invalid = validatePlan(plan, { allowMissing: true });
      if (invalid.length) throw new Error(invalid.join('、'));
      if (options.json) {
        // 给 agent 用的结构化计划：它据此决定要问用户什么
        await writeJson({
          ok: true, ...choices, blockers, executable: blockers.length === 0,
          source: plan.value('source') || plan.sourceDir,
          sourceDir: plan.sourceDir,
          stack: plan.stack,
          stackLabel: plan.items.find((item) => item.key === 'stackLabel')?.value,
          languages: plan.languages || [],
          hasDockerfile: plan.hasDockerfile, testStage: plan.testStage,
          edited: plan.edited || [],
          items: plan.items.map((item) => ({
            key: item.key, label: item.label, group: item.group, groupLabel: item.groupLabel,
            value: item.value, source: item.source, effect: item.effect,
            status: item.status, required: item.required, overridable: Boolean(item.overridable),
            keyField: Boolean(item.keyField), desc: item.desc,
          })),
          groups: plan.groups.map((group) => ({
            id: group.id, label: group.label, desc: group.desc,
            items: group.items.map((item) => item.key),
          })),
          toConfirm: plan.items.filter((item) => item.status === 'confirm').map((item) => item.key),
          missing: plan.items.filter((item) => item.status === 'missing').map((item) => item.key),
          healthCandidates: plan.healthCandidates || [],
          notes: plan.notes, sensitiveFiles: plan.sensitiveFiles, privacyStrict, buildTimeout: timeout,
          scan: scanOptions ? { scanners: scanOptions.scanScanners ?? 'vuln,secret', failOn: scanOptions.scanFailOn ?? 'none',
            output: Boolean(scanOptions.scanOutput), sbom: Boolean(scanOptions.scanSbom) } : null,
          ignoredOverrides: plan.ignoredOverrides || [],
          coverage: plan.coverage || null,
          stackRoot: plan.stackRoot || '',
        });
        return { plan, built: false, json: true };
      }
      write('');
      write(paint(C.dim, '（--dry-run：只扫描和确认，不构建）'));
      return { plan, built: false };
    }
    const needInput = async (errors) => {
      write('');
      for (const error of errors) write(paint(C.red, `✗ ${error}`));
      write('');
      write(paint(C.dim, '用对应的命令行参数补上；或去掉 --yes / --json 后在终端里交互确认。'));
      if (options.json) {
        await writeJson({
          ok: false,
          error: 'NEED_INPUT', ...choices,
          blockers: errors, sensitiveFiles: plan.sensitiveFiles,
          missing: plan.items.filter((item) => item.status === 'missing').map((item) => item.key),
          toConfirm: plan.items.filter((item) => item.status === 'confirm').map((item) => item.key),
        });
      }
    };
    if (!interactive && !options.yes && !blockers.length) blockers.push('非交互构建必须确认。先用 --dry-run 扫描，确认后传 --yes');
    if (plan.needsService || privacyBlockers.length || (blockers.length && !interactive)) {
      await needInput(blockers);
      throw Object.assign(new Error('还有必填项没确定'), { code: 'NEED_INPUT' });
    }

    if (interactive) {
      write('');
      write(paint(C.bold, '确认或修改关键字段（直接回车＝接受方括号里的值；输入新值即可覆盖）'));
      rl ??= terminal();
      const answers = await confirmInteractively(plan, rl, write);
      const askedKeys = new Set(plan.items.filter(isDefaultAsked).map((item) => item.key));
      const rest = plan.items.filter((item) => !askedKeys.has(item.key) && item.effect !== 'ignored');
      if (rest.length) {
        const yes = await askYesNo(rl, `  还要逐项查看/修改其它 ${rest.length} 个字段吗？（语言、依赖清单、环境变量、扫描覆盖等）[y/N] > `);
        if (yes) Object.assign(answers, await editRemainingInteractively(plan, rl, write, rest));
      }
      // 有改动就按「扫描结果 + 人工覆盖」重建计划，保证列表/多语言/系统包等覆盖语义统一；
      // 若改了源码路径，先按新路径重新扫描。
      const merged = { ...overrides, ...answers };
      const sourceChanged = Boolean(answers.source) && String(answers.source).trim() !== String(plan.value('source'));
      delete merged.source;
      if (sourceChanged) {
        // 新源码可能拥有不同的服务、启动命令与标签。丢弃刚才的交互答案，重新确认。
        rl.close();
        rl = null;
        const { service, module, network, 'build-secret': secrets, 'runtime-env-file': env,
          'env-file': alias, 'allow-sensitive': priorApproval, envFile: previousEnv, source: original, path: originalPath, ...reset } = options;
        reset.set = (reset.set || []).filter((pair) => !/^\s*source\s*=/.test(pair));
        detach();
        return cmdBuild({ input: answers.source.trim(), options: reset, io });
      } else {
        Object.assign(overrides, merged);
        plan = buildPlan({ scan, overrides, sourceLabel: source.archive || source.dir });
        await prepare();
      }
    }
    const remaining = [...validatePlan(plan), ...privacyBlockers];
    if (remaining.length) {
      await needInput(remaining);
      throw Object.assign(new Error('还有必填项没确定'), { code: 'NEED_INPUT' });
    }

    // ④ 执行（带中断处理 + 失败后的决策）
    write('');
    write(paint(C.bold, `开始构建 → ${plan.value('tag')}`));

    // 重试仅改变用户明确选择的选项，保留之前的 env、健康路径和构建参数。
    const settings = { scanOptions, privacyStrict, allowSensitive, timeout, skipSmoke: Boolean(options['skip-smoke']), noCache: Boolean(options['no-cache']) };
    const execute = async (changes = {}) => {
      if (changes.envFile) {
        envFile = changes.envFile;
        redact = await runtimeRedactor(envFile);
        await prepare();
        if (privacyBlockers.length) throw new Error(privacyBlockers.join('、'));
        settings.scanOptions = scanOptions;
      }
      Object.assign(settings, changes);
      return buildImage({ plan, onLog: log, envFile, signal, ...inputs, ...settings });
    };
    let report = await execute();

    // 失败后停下来问用户下一步（只在交互时）。每个选择都真正执行对应动作：
    //   给 env 文件 → 带着 env 重试；改健康路径 → 用新路径重试；
    //   忽略探活 → 用 --skip-smoke 重跑（继续跑测试）；无缓存 → --no-cache 重试。
    if (!report.ok && interactive && rl) {
      for (let round = 0; round < 6 && !report.ok; round += 1) {
        const failedAt = report.failedAt;
        const hasMissingEnv = (report.missingEnv || []).length > 0;
        let menu;
        if (failedAt === 'smoke' && hasMissingEnv) menu = '[1] 给 env 文件重试  [2] 忽略探活、继续跑测试  [3] 结束';
        else if (failedAt === 'smoke') menu = '[1] 改健康路径重试  [2] 忽略探活、继续跑测试  [3] 结束';
        else if (failedAt === 'build') menu = '[1] 无缓存重试  [2] 结束';
        else if (failedAt === 'test') menu = '[1] 结束（修好代码或换 --test 后重跑）';
        else menu = '[1] 重试  [2] 结束';

        write('');
        write(paint(C.amber, `构建没通过：卡在「${failedAt}」`));
        if (hasMissingEnv) write(`  → 服务需要运行环境变量：${report.missingEnv.join('、')}（准备 KEY=VALUE 的 env 文件，不要打进镜像）`);
        const choice = await promptValue(rl, `  ${menu}  > `);
        if (failedAt === 'scan') {
          if (choice !== '1') break;
          report = await execute();
          continue;
        }
        if (failedAt === 'test') break;
        if (choice === '3') break;

        if (failedAt === 'build') {
          if (choice === '1') {
            write('');
            write(paint(C.bold, '无缓存重试构建（--no-cache）'));
            report = await execute({ noCache: true });
            continue;
          }
          break;
        }

        if (failedAt === 'smoke') {
          if (hasMissingEnv && choice === '1') {
            const file = await promptValue(rl, '  给一个 env 文件路径（KEY=VALUE 每行一个，不会打进镜像）> ');
            if (!file) continue;
            const info = await stat(file).catch(() => null);
            if (!info?.isFile()) { write(paint(C.red, `✗ 找不到 env 文件：${file}`)); continue; }
            write('');
            write(paint(C.bold, '带环境变量重试（构建有缓存，会很快）'));
            report = await execute({ envFile: file });
            continue;
          }
          if (!hasMissingEnv && choice === '1') {
            const candidates = plan.healthCandidates || [];
            if (candidates.length > 1) {
              write(`  健康路径候选：${candidates.map((candidate, index) => `${index + 1}) ${candidate.path}`).join('  ')}`);
            }
            const next = await promptValue(rl, `  新的健康路径（输编号/路径；none 用 TCP 探活；回车保持当前）[${plan.value('healthPath') || 'none'}] > `);
            let value = next;
            if (/^\d+$/.test(next)) value = candidates[Number(next) - 1]?.path || next;
            if (value) {
              const candidate = buildPlan({ scan, overrides: { ...overrides, healthPath: value }, sourceLabel: source.archive || source.dir });
              const errors = validatePlan(candidate);
              if (errors.length) { write(errors.join('、')); continue; }
              overrides.healthPath = value;
              plan = candidate;
            }
            write('');
            write(paint(C.bold, '用新的健康路径重试（构建有缓存，会很快）'));
            report = await execute();
            continue;
          }
          if (choice === '2') {
            write('');
            write(paint(C.bold, '忽略探活、继续跑测试（--skip-smoke，报告会标明不代表服务可访问）'));
            report = await execute({ skipSmoke: true });
            continue;
          }
          break;
        }
        break;
      }
    }

    if (report.ok && options.save) log(`导出镜像 tar → ${options.save}`);
    await finishDelivery(report, { ...options, signal });
    signal.throwIfAborted();
    detach();
    write('');
    write(paint(C.bold, '结果'));
    write(renderReport(report, { color }));
    if (report.smokeSkipped) write(paint(C.amber, '注意：冒烟检查是用户主动跳过的，不代表服务可访问。'));
    if (options.json) {
      // 构建结果也给机器读：stdout 输出 JSON，人读信息在 stderr
      const payload = {
        ok: report.ok,
        failedAt: report.failedAt || null,
        image: report.tag, ...choices,
        stack: plan.stack, testStage: plan.testStage, port: report.port, ignoredOverrides: plan.ignoredOverrides,
        scan: report.scan, sensitiveFiles: report.sensitiveFiles,
        totalMs: report.totalMs, buildMs: report.buildMs, notes: report.notes,
        export: report.export,
        cleanup: report.cleanup,
        imageId: report.imageId || null,
        sizeBytes: report.sizeBytes || null,
        platform: report.platform,
        steps: report.steps,
        smoke: report.smoke || null,
        smokeSkipped: Boolean(report.smokeSkipped),
        test: report.test || null,
        missingEnv: report.missingEnv || [],
        containerState: report.containerState || null,
        nextSteps: report.nextSteps || [],
        dockerfile: report.dockerfile,
        buildLogTail: report.failedAt === 'build' ? (report.buildLog || '').split('\n').slice(-15).join('\n') : undefined,
        containerLogTail: report.failedAt === 'smoke' ? (report.containerLog || '').split('\n').filter((line) => line.trim()).slice(-10).join('\n') : undefined,
      };
      await writeJson(payload);
    }

    return { plan, report, built: true };
  } catch (error) {
    if (!signal.aborted) { error.message = redact(error.message); throw error; }
    await stopping;
    if (options.json) await writeJson({ ok: false, cancelled: true, failedAt: 'cancelled' });
    return { cancelled: true, built: false };
  } finally {
    detach();
    rl?.close();
    await source?.cleanup?.();
  }
}

export { FIELDS };
