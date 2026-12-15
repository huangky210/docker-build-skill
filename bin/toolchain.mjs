#!/usr/bin/env node
// docker-build CLI entry: build | build-serve
// 只依赖 Node 内置模块；无需 npm install。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLCHAIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  console.log(`自动打镜像（docker-build）
给一个代码目录或压缩包，自动打出能跑的镜像，并验证它真的能跑

用法: tc <command> [options]

核心:
  build <目录|压缩包>     给一个代码目录/压缩包，自动扫描 → 确认 → 打镜像 → 冒烟 → 测试
                          --dry-run 只看要确认什么；--json 输出结构化计划（给 agent 用）
                          --yes 全用推断值；--save f.tar 导出镜像；--rm 构建成功后删除镜像
                          --skip-smoke 跳过探活；--no-cache 不用构建缓存；--source <路径> 等价于位置参数
                          --runtime-env-file 注入运行环境变量（--env-file 兼容别名）
                          --set key=value 覆盖任意字段（可重复；列表用逗号，如 --set pythonPackages=fastapi,uvicorn）
                          --languages "Node.js + Python" / --python-packages a,b / --system-packages a,b
                          --frontend-deps a,b / --backend-packages a,b
                          --tag/--platform/--port/--base/--start/--install/--compile/--test/--health/--env 覆盖推断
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
    '--platform', '--env-file', '--runtime-env-file', '--set', '--python-packages', '--system-packages',
    '--frontend-deps', '--backend-packages', '--languages', '--source', '--path',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '-h' || item === '--help') { out.options.help = true; continue; }
    if (item === '--yes') { out.options.yes = true; continue; }
    if (item === '--dry-run') { out.options.dryRun = true; continue; }
    // --set key=value 可重复：覆盖任意字段（包括依赖清单、语言、扫描报告等）
    if (item === '--set' || item.startsWith('--set=')) {
      const value = item === '--set' ? argv[i + 1] : item.slice('--set='.length);
      if (value === undefined || (item === '--set' && value.startsWith('--'))) throw new Error('--set 需要 key=value');
      if (!Array.isArray(out.options.set)) out.options.set = [];
      out.options.set.push(value);
      if (item === '--set') i += 1;
      continue;
    }
    if (item === '--skip-smoke') { out.options['skip-smoke'] = true; continue; }
    if (item === '--no-cache') { out.options['no-cache'] = true; continue; }
    if (item === '--rm') { out.options.rm = true; continue; }
    if (takesValue.has(item)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${item} 需要一个值`);
      out.options[item.replace(/^--?/, '')] = value;
      i += 1;
      continue;
    }
    if (item.startsWith('--')) { out.options[item.slice(2)] = true; continue; }
    out.positional.push(item);
  }
  return out;
}

const { options, positional } = parseArgs(process.argv.slice(2));
const [command, ...rest] = positional;
if (!command || options.help) {
  usage();
  // --help 是正常请求（退出 0）；完全没给命令才按用法错误（退出 2）
  process.exit(options.help ? 0 : 2);
}

if (command === 'build') {
  try {
    const { cmdBuild } = await import('../src/imagebuild/cli.mjs');
    const result = await cmdBuild({ input: rest[0] || options.source || options.path, options, io: { stdin: process.stdin, stdout: process.stdout } });
    // 构建/冒烟/测试任何一步失败都要反映到退出码，方便脚本判断
    if (result?.built && !result.report?.ok) process.exit(3);
  } catch (error) {
    if (error?.code === 'NEED_INPUT') process.exit(2);
    const message = error instanceof Error ? error.message : String(error);
    // --json 契约：错误也要能在 stdout 被解析到；人读信息仍走 stderr
    if (options.json) process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    console.error(`✗ ${message}`);
    process.exit(1);
  }
  process.exit(0);
}

if (command === 'build-serve') {
  try {
    const { startBuildServer } = await import('../src/imagebuild/web.mjs');
    const { url } = await startBuildServer({ port: options.port ? Number(options.port) : 4820 });
    console.log(`docker-build 界面: ${url}`);
    console.log('Ctrl+C 停止');
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  await new Promise(() => {});
}

console.error(`未知命令：${command}（支持 build / build-serve；--help 查看用法）`);
process.exit(2);
