// `tc build <路径>`：给一个代码目录或压缩包，扫描 → 确认 → 构建 → 冒烟 → 测试。
//
// 这是这套工具现在的主入口：不需要 profile、不需要契约、不需要门禁。
import { createInterface } from 'node:readline';
import { stat } from 'node:fs/promises';
import { prepareSource, scanSource } from './scan.mjs';
import { buildPlan, validatePlan, renderPlan, applyAnswers, FIELDS } from './plan.mjs';
import { buildImage, renderReport, abortBuild } from './build.mjs';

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
  return Boolean(item.keyField) || ((item.status === 'missing' || item.status === 'confirm') && item.ask !== false);
}

function displayValue(item) {
  if (Array.isArray(item.value)) return item.value.join(', ');
  return item.value === null || item.value === undefined ? '' : String(item.value);
}

/** 问单个字段：回车保留当前值；健康检查可输候选编号；健康检查空值表示 TCP 探活。 */
async function askField(item, plan, rl, write) {
  const ask = (question) => new Promise((resolve) => rl.question(question, (answer) => resolve(String(answer).trim())));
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
  let answer = await ask(prompt);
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
      const retry = await new Promise((resolve) => rl.question(`  ${C.red('这项必须有值')}，请填 ${item.label}：`, (a) => resolve(String(a).trim())));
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
  const answer = await new Promise((resolve) => rl.question(question, (a) => resolve(String(a).trim().toLowerCase())));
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
    overrides[pair.slice(0, at).trim()] = pair.slice(at + 1);
  }
  return overrides;
}

/**
 * @param {object} args
 * @param {string} args.input 代码目录或压缩包
 * @param {object} args.options 命令行选项
 * @param {object} args.io 注入的 io（测试用）
 */
export async function cmdBuild({ input, options = {}, io = {} }) {
  const out = io.stdout || process.stdout;
  // --json 时 stdout 必须只有 JSON（给 agent/脚本解析），人读信息走 stderr
  const human = options.json ? (io.stderr || process.stderr) : out;
  const write = (text = '') => human.write(`${text}\n`);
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
  let source = await prepareSource(inputPath);
  let rl = null;
  try {
    write(paint(C.bold, '扫描源码'));
    let scan = await scanSource(source.dir);
    if (scan.stack === 'unknown' && !scan.hasDockerfile) {
      write(paint(C.amber, '⚠ 没识别出语言栈（没有 package.json / requirements.txt / go.mod / index.html）'));
      write(paint(C.dim, '  可以继续，但需要用 --base 和 --start 明确指定基础镜像与启动命令'));
    }

    // ② 生成计划（--set / 具体参数覆盖任意字段）
    let plan = buildPlan({
      scan,
      overrides,
      sourceLabel: source.archive || source.dir,
    });

    write('');
    write(paint(C.bold, '打镜像需要这些信息'));
    write(renderPlan(plan, { color }));

    // ③ 确认
    if (options.dryRun || options['dry-run']) {
      if (options.json) {
        // 给 agent 用的结构化计划：它据此决定要问用户什么
        out.write(`${JSON.stringify({
          ok: true,
          source: plan.value('source') || plan.sourceDir,
          sourceDir: plan.sourceDir,
          stack: plan.stack,
          stackLabel: plan.items.find((item) => item.key === 'stackLabel')?.value,
          languages: plan.languages || [],
          hasDockerfile: plan.hasDockerfile,
          edited: plan.edited || [],
          items: plan.items.map((item) => ({
            key: item.key, label: item.label, group: item.group, groupLabel: item.groupLabel,
            value: item.value, source: item.source,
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
          notes: plan.notes,
          ignoredOverrides: plan.ignoredOverrides || [],
          coverage: plan.coverage || null,
          stackRoot: plan.stackRoot || '',
        }, null, 2)}\n`);
        return { plan, built: false, json: true };
      }
      write('');
      write(paint(C.dim, '（--dry-run：只扫描和确认，不构建）'));
      return { plan, built: false };
    }
    const needInput = (errors) => {
      write('');
      for (const error of errors) write(paint(C.red, `✗ ${error}`));
      write('');
      write(paint(C.dim, '用对应的命令行参数补上；或去掉 --yes / --json 后在终端里交互确认。'));
      if (options.json) {
        out.write(`${JSON.stringify({
          ok: false,
          error: 'NEED_INPUT',
          blockers: errors,
          missing: plan.items.filter((item) => item.status === 'missing').map((item) => item.key),
          toConfirm: plan.items.filter((item) => item.status === 'confirm').map((item) => item.key),
        }, null, 2)}\n`);
      }
    };
    const blockers = validatePlan(plan);
    if (blockers.length && !interactive) {
      needInput(blockers);
      throw Object.assign(new Error('还有必填项没确定'), { code: 'NEED_INPUT' });
    }

    if (interactive) {
      write('');
      write(paint(C.bold, '确认或修改关键字段（直接回车＝接受方括号里的值；输入新值即可覆盖）'));
      rl = createInterface({ input: io.stdin || process.stdin, output: out });
      const answers = await confirmInteractively(plan, rl, write);
      const askedKeys = new Set(plan.items.filter(isDefaultAsked).map((item) => item.key));
      const rest = plan.items.filter((item) => !askedKeys.has(item.key));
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
        const nextSource = await prepareSource(String(answers.source).trim());
        const nextScan = await scanSource(nextSource.dir);
        await source.cleanup?.();
        source = nextSource;
        scan = nextScan;
        Object.assign(overrides, merged);
        plan = buildPlan({ scan, overrides, sourceLabel: source.archive || source.dir });
        write(paint(C.dim, `已按新源码重新扫描：${plan.value('source')}`));
      } else {
        Object.assign(overrides, merged);
        plan = buildPlan({ scan, overrides, sourceLabel: source.archive || source.dir });
      }
    }
    const remaining = validatePlan(plan);
    if (remaining.length) {
      needInput(remaining);
      throw Object.assign(new Error('还有必填项没确定'), { code: 'NEED_INPUT' });
    }

    // ④ 执行（带中断处理 + 失败后的决策）
    write('');
    write(paint(C.bold, `开始构建 → ${plan.value('tag')}`));

    // 运行时 env 文件：--runtime-env-file 是不撞 Node 自带选项的规范写法；
    // --env-file 保留兼容（注意：Node 22 会先校验该参数，文件不存在时在进入本程序前就会报错）
    let envFile = options['runtime-env-file'] || options['env-file'] || options.envFile || null;
    if (envFile) {
      const info = await stat(envFile).catch(() => null);
      if (!info?.isFile()) throw new Error(`env 文件不存在或不是文件：${envFile}`);
    }

    // Ctrl+C：停容器、删临时上下文，然后退出。用户随时可以打断。
    let cancelled = false;
    const onSignal = async () => {
      if (cancelled) return;
      cancelled = true;
      write('');
      write(paint(C.amber, '⏸ 已中断，正在清理（停容器 / 删临时上下文）…'));
      await abortBuild();
      write(paint(C.dim, '已清理，可以重新开始。'));
      process.exit(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    let report;
    try {
      report = await buildImage({
        plan,
        onLog: log,
        envFile,
        skipSmoke: Boolean(options['skip-smoke']),
        noCache: Boolean(options['no-cache']),
      });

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
          const choice = await new Promise((resolve) => rl.question(`  ${menu}  > `, (a) => resolve(String(a).trim())));
          if (failedAt === 'test') break;
          if (choice === '3') break;

          if (failedAt === 'build') {
            if (choice === '1') {
              write('');
              write(paint(C.bold, '无缓存重试构建（--no-cache）'));
              report = await buildImage({ plan, onLog: log, envFile, noCache: true });
              continue;
            }
            break;
          }

          if (failedAt === 'smoke') {
            if (hasMissingEnv && choice === '1') {
              const file = await new Promise((resolve) => rl.question('  给一个 env 文件路径（KEY=VALUE 每行一个，不会打进镜像）> ', (a) => resolve(String(a).trim())));
              if (!file) continue;
              const info = await stat(file).catch(() => null);
              if (!info?.isFile()) { write(paint(C.red, `✗ 找不到 env 文件：${file}`)); continue; }
              envFile = file;
              write('');
              write(paint(C.bold, '带环境变量重试（构建有缓存，会很快）'));
              report = await buildImage({ plan, onLog: log, envFile });
              continue;
            }
            if (!hasMissingEnv && choice === '1') {
              const candidates = plan.healthCandidates || [];
              if (candidates.length > 1) {
                write(`  健康路径候选：${candidates.map((candidate, index) => `${index + 1}) ${candidate.path}`).join('  ')}`);
              }
              const next = await new Promise((resolve) => rl.question(`  新的健康路径（输编号/路径；none 用 TCP 探活；回车保持当前）[${plan.value('healthPath') || 'none'}] > `, (a) => resolve(String(a).trim())));
              let value = next;
              if (/^\d+$/.test(next)) value = candidates[Number(next) - 1]?.path || next;
              if (value) {
                const item = plan.items.find((entry) => entry.key === 'healthPath');
                item.value = value.toLowerCase() === 'none' ? null : value;
                item.status = 'ok';
                item.source = '你确认的';
              }
              write('');
              write(paint(C.bold, '用新的健康路径重试（构建有缓存，会很快）'));
              report = await buildImage({ plan, onLog: log, envFile });
              continue;
            }
            if (choice === '2') {
              write('');
              write(paint(C.bold, '忽略探活、继续跑测试（--skip-smoke，报告会标明不代表服务可访问）'));
              report = await buildImage({ plan, onLog: log, envFile, skipSmoke: true });
              continue;
            }
            break;
          }
          break;
        }
      }
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }

    write('');
    write(paint(C.bold, '结果'));
    write(renderReport(report, { color }));
    if (report.smokeSkipped) write(paint(C.amber, '注意：冒烟检查是用户主动跳过的，不代表服务可访问。'));
    if (options.json) {
      // 构建结果也给机器读：stdout 输出 JSON，人读信息在 stderr
      const payload = {
        ok: report.ok,
        failedAt: report.failedAt || null,
        image: report.tag,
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
      out.write(`${JSON.stringify(payload, null, 2)}\n`);
    }

    // ⑤ 可选导出 tar
    if (report.ok && options.save) {
      const file = String(options.save);
      log(`导出镜像 tar → ${file}`);
      const { runCommand } = await import('../runtime.mjs');
      const result = await runCommand({ command: 'docker', args: ['save', '-o', file, report.tag], timeoutMs: 3600_000 });
      if (result.code === 0) {
        const info = await import('node:fs/promises').then((m) => m.stat(file));
        write(`  ${paint(C.green, '✓')} 已导出 ${file}（${(info.size / 1024 ** 3).toFixed(2)} GB）`);
      } else {
        write(`  ${paint(C.red, '✗')} 导出失败`);
      }
    }
    if (options.rm && report.ok) {
      const { docker } = await import('../runtime.mjs');
      await docker(['rmi', report.tag], { timeoutMs: 120000 }).catch(() => {});
      write(`  ${paint(C.dim, `已删除本地镜像 ${report.tag}`)}`);
    }
    return { plan, report, built: true };
  } finally {
    if (rl) rl.close();
    await source.cleanup?.();
  }
}

export { FIELDS };
