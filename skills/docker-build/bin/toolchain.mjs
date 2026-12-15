#!/usr/bin/env node
// docker-build CLI entry: build | scan | privacy | vuln | build-serve | doctor
import { redactSecrets } from '../src/redaction.mjs';
// 只依赖 Node 内置模块；无需 npm install。


function usage() {
  console.log(`自动打镜像（docker-build）
给一个代码目录或压缩包，自动打出能跑的镜像，并验证它真的能跑

用法: tc <command> [options]

独立扫描（无需构建或 Docker，可加 --json、--scan-fail-on、--scan-output）:
  privacy <目录|压缩包>     本地检查敏感文件名和疑似凭据，只需要 Node.js
  vuln <目录|压缩包>        用 Trivy 检查依赖锁文件的已知漏洞
  doctor [--json]          检查 Node.js、Docker 引擎与 Trivy
  version | --version      查看已安装版本

核心:
  build <目录|压缩包>     给一个代码目录/压缩包，自动扫描 → 确认 → 打镜像 → 冒烟 → 测试
                          --dry-run 只看要确认什么；--json 输出结构化计划（给 agent 用）
                          --yes 非交互构建确认，--service <相对目录> 选择服务（根目录用 .）
                          --save f.tar 导出并核验 tar，--rm 成功后移除本地标签
                          --skip-smoke 跳过探活；--no-cache 不用构建缓存；--source <路径> 等价于位置参数
                          --module <相对目录> 由根项目构建目标模块及共享依赖（Maven、npm workspaces）
                          --network <网络名> 为冒烟和容器测试加入一个已有 Docker 网络
                          --build-secret <标识=文件路径> 临时挂载外部私有仓库配置（npmrc、pipconf、maven-settings、gradle-properties）
                          --runtime-env-file 注入运行环境变量（--env-file 兼容别名）
                          --set key=value 覆盖任意字段（可重复；列表用逗号，如 --set pythonPackages=fastapi,uvicorn）
                          --languages "Node.js + Python" / --python-packages a,b / --system-packages a,b
                          --frontend-deps a,b / --backend-packages a,b
                          --tag/--platform/--port/--base/--start/--install/--compile/--test/--health/--env 覆盖推断
                          --privacy-strict 在上下文有敏感文件风险时停止；--allow-sensitive 确认告警
                          --build-timeout <秒> 单次构建时限（默认 3600，最大 86400）
                          --scan 在运行镜像前调用本地 Trivy（默认关闭）
  scan <本地镜像标签或 ID>   单独扫描，无需重新构建，不会拉取镜像
      扫描选项             --scan-scanners vuln,secret  --scan-fail-on none|unknown|low|medium|high|critical
                          --scan-output <脱敏 JSON>  --scan-sbom <CycloneDX JSON>（含敏感元数据）
  build-serve [--port 4820]  起 Web 界面：填路径/上传压缩包 → 扫描 → 折叠确认 → 构建 → 失败决策/中断

安装成 agent 技能（人执行）: node bin/install-skill.mjs --skill docker-build

选项:
  --port <n>              build-serve 端口（默认 4820，0 表示随机）
  -h, --help              帮助
`);
}

function parseArgs(argv) {
  const out = { options: {}, positional: [] };
  const takesValue = new Set([
    '--port', '--tag', '--base', '--start', '--compile', '--install', '--test', '--env', '--save', '--health',
    '--service', '--module', '--network', '--build-secret', '--platform', '--env-file', '--runtime-env-file', '--set', '--python-packages', '--system-packages',
    '--scan-scanners', '--scan-fail-on', '--scan-output', '--scan-sbom', '--build-timeout',
    '--frontend-deps', '--backend-packages', '--languages', '--source', '--path',
  ]);
  const allowEmpty = new Set(['--health', '--env', '--frontend-deps', '--backend-packages', '--python-packages', '--system-packages']);
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const item = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined;
    if (inline !== undefined && !takesValue.has(item)) throw new Error(`选项不接受值或不存在：${item}`);
    if (item === '--version' || item === '-v') { out.positional.push('version'); continue; }
    if (item === '-h' || item === '--help') { out.options.help = true; continue; }
    if (item === '--yes') { out.options.yes = true; continue; }
    if (item === '--dry-run') { out.options.dryRun = true; continue; }
    if (item === '--skip-smoke') { out.options['skip-smoke'] = true; continue; }
    if (item === '--no-cache') { out.options['no-cache'] = true; continue; }
    if (['--privacy-strict', '--allow-sensitive', '--scan'].includes(item)) { out.options[item.slice(2)] = true; continue; }
    if (item === '--rm') { out.options.rm = true; continue; }
    if (takesValue.has(item)) {
      const value = inline ?? argv[++i];
      if (value === undefined || (!value.trim() && !allowEmpty.has(item)) || (inline === undefined && value.startsWith('--'))) throw new Error(`${item} 需要一个值`);
      if (item === '--set' || item === '--build-secret') (out.options[item.slice(2)] ??= []).push(value);
      else out.options[item.slice(2)] = value;
      continue;
    }
    if (item === '--json') { out.options.json = true; continue; }
    if (item.startsWith('-')) throw new Error(`未知选项：${item}`);
    out.positional.push(item);
  }
  return out;
}

const args = process.argv.slice(2);
let parsed;
try {
  parsed = parseArgs(args);
  if (parsed.positional[0] === 'build-serve' && Object.keys(parsed.options).some((key) => !['port', 'help'].includes(key))) {
    throw new Error('build-serve 仅接受 --port，请在页面选择构建与检查选项');
  }
  if (parsed.positional.length > 2) throw new Error('请只提供一个源码路径，含空格时请加引号');
} catch (error) {
  error.message = redactSecrets(error.message);
  if (args.includes('--json')) process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
  console.error('✗ ' + error.message);
  process.exit(1);
}
const { options, positional } = parsed;
const [command, ...rest] = positional;
if (!command || options.help) {
  usage();
  // --help 是正常请求（退出 0）；完全没给命令才按用法错误（退出 2）
  process.exit(options.help ? 0 : 2);
}

async function execute() {
  try {
    if (command === 'version' || command === 'doctor') {
      if (rest.length || Object.keys(options).some(key => key !== 'json')) throw new Error('仅支持 --json');
      const { doctor, renderDoctor, version } = await import('../src/doctor.mjs');
      const result = command === 'version' ? { version: await version() } : await doctor();
      console.log(options.json ? JSON.stringify(result, null, 2) : command === 'version' ? result.version : renderDoctor(result));
      if (result.ok === false) process.exitCode = 1;
      return;
    }
    if (command === 'privacy' || command === 'vuln') {
      const { cmdInspect, renderInspection } = await import('../src/imagebuild/source-scan.mjs');
      const report = await cmdInspect(command, rest[0], options);
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else console.log(renderInspection(report));
      process.exitCode = report.cancelled ? 130 : report.ok ? 0 : 3;
      return;
    }
    if (command === 'scan') {
      const { cmdScan, scanDetail } = await import('../src/imagebuild/scan-cli.mjs');
      const result = await cmdScan(rest[0], options);
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else if (result.cancelled) console.error('已中断扫描');
      else {
        console.log(result.imageId, scanDetail(result.scan));
        for (const item of result.scan.findings || []) console.log(item.severity, item.rule, item.target);
        if (result.scan.truncated) console.log('仅展示前 100 项。可用 --scan-output 保存完整脱敏结果。');
      }
      process.exitCode = result.cancelled ? 130 : result.ok ? 0 : 3;
      return;
    }
    const { cmdBuild } = await import('../src/imagebuild/cli.mjs');
    const result = await cmdBuild({ input: rest[0] || options.source || options.path, options, io: { stdin: process.stdin, stdout: process.stdout } });
    // 构建/冒烟/测试任何一步失败都要反映到退出码，方便脚本判断
    if (result?.cancelled) process.exit(130);
    if (result?.built && !result.report?.ok) process.exit(3);
  } catch (error) {
    if (error?.code === 'NEED_INPUT') process.exit(2);
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    // --json 契约：错误也要能在 stdout 被解析到；人读信息仍走 stderr
    if (options.json) process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    console.error(`✗ ${message}`);
    process.exit(1);
  }
  process.exit(0);
}

if (['build', 'scan', 'privacy', 'vuln', 'doctor', 'version'].includes(command)) await execute();
else if (command === 'build-serve') {
  try {
    const { startBuildServer } = await import('../src/imagebuild/web.mjs');
    const { url, shutdown } = await startBuildServer({ port: options.port ? Number(options.port) : 4820 });
    console.log(`docker-build 界面: ${url}`);
    console.log('Ctrl+C 停止');
    const stop = async () => {
      await shutdown();
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  await new Promise(() => {});
}

else {
console.error(`未知命令：${command}（支持 privacy / vuln / build / scan / build-serve / doctor / version；--help 查看用法）`);
  process.exit(2);
}
