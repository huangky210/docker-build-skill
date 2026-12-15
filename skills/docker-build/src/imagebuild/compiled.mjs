// 编译型项目在 build 阶段保留源码、编译器和测试工具，只有 /out 的产物进入运行镜像。
import { readFile, readdir, lstat } from 'node:fs/promises';
import path from 'node:path';

const library = 'public.ecr.aws/docker/library/';
const dotnet = 'mcr.microsoft.com/dotnet/';
const excluded = (file, dirs) => dirs.some((dir) => file === dir || file.startsWith(dir + '/'));
const isFile = async (file) => (await lstat(file).catch(() => null))?.isFile() === true;
const rustName = (name) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name || '');

// 只读取 [package] 和 [[bin]] 中用到的字面量，不执行构建脚本或把 TOML 表达式当命令。
function cargoManifest(text) {
  const pkg = {}, bins = [];
  let section;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      section = null;
      if (/^\[package\]\s*(?:#.*)?$/.test(line)) section = pkg;
      if (/^\[\[bin\]\]\s*(?:#.*)?$/.test(line)) {
        section = {};
        bins.push(section);
      }
      continue;
    }
    if (!section) continue;
    const match = /^(name|version|path|autobins|default-run|rust-version)\s*=\s*(?:"([^"]*)"|'([^']*)'|(true|false))\s*(?:#.*)?$/.exec(line);
    if (match) section[match[1]] = match[2] ?? match[3] ?? match[4];
  }
  return { pkg, bins };
}

export async function inspectRust(dir, analysis, excludeDirs = []) {
  const manifest = path.join(dir, 'Cargo.toml');
  const { pkg, bins } = cargoManifest(await isFile(manifest) ? await readFile(manifest, 'utf8') : '');
  const notes = [];
  const names = new Set();
  const explicit = new Set();
  for (const bin of bins) {
    if (bin.path) {
      const file = path.posix.normalize(bin.path);
      if (file.startsWith('../') || file.startsWith('/') || excluded(file, excludeDirs)) continue;
      explicit.add(file);
    }
    if (rustName(bin.name)) names.add(bin.name);
  }
  if (pkg.autobins !== 'false') {
    const add = async (file, name) => {
      if (!rustName(name) || excluded(file, excludeDirs) || explicit.has(file)) return;
      if (await isFile(path.join(dir, file))) names.add(name);
    };
    await add('src/main.rs', pkg.name);
    if (!excluded('src/bin', excludeDirs)) {
      const list = await readdir(path.join(dir, 'src/bin'), { withFileTypes: true }).catch(() => []);
      for (const item of list) {
        if (item.isFile() && item.name.endsWith('.rs')) await add('src/bin/' + item.name, item.name.slice(0, -3));
        if (item.isDirectory()) await add('src/bin/' + item.name + '/main.rs', item.name);
      }
    }
  }
  const binaries = [...names].sort();
  const selected = pkg['default-run'] || (binaries.length === 1 ? binaries[0] : null);
  const binary = names.has(selected) ? selected : null;
  if (!binary) {
    notes.push(binaries.length
      ? 'Cargo 入口不唯一或 default-run 无效。请用 --start 指定要启动的产物，可选 ' + binaries.map((b) => './' + b).join('、')
      : '未识别到 Rust 二进制入口。请用 --compile 将程序输出到 /out，再用 --start 指定运行命令。');
  }
  const locked = analysis?.lockfiles?.includes('Cargo.lock') || await isFile(path.join(dir, 'Cargo.lock'));
  const lock = locked ? ' --locked' : '';
  const required = /^1\.(\d{2,3})(?:\.\d+)?$/.exec(pkg['rust-version'] || '');
  const version = '1.' + Math.max(85, Number(required?.[1] || 0));
  return {
    name: pkg.name, version: pkg.version, manager: 'cargo', binary, binaries, notes, needsBuild: !binaries.length,
    baseImage: library + 'rust:' + version + '-slim', versionFrom: required ? 'Cargo.toml 的 rust-version 与默认版本' : 'Rust 默认版本',
    runtimeImage: library + 'debian:bookworm-slim',
    install: 'cargo fetch' + lock,
    build: binaries.length ? 'cargo build --release' + lock + (binary ? ' --bin ' + binary : '') : null,
    buildFrom: locked ? 'Cargo.toml 与 Cargo.lock' : 'Cargo.toml',
    start: binary ? '/app/' + binary : null,
    startFrom: pkg['default-run'] ? 'Cargo.toml 的 default-run' : 'Cargo 二进制入口',
    test: 'cargo test' + lock, testFrom: 'Cargo 测试', port: 8080,
  };
}

// 文件名既用于 shell 参数也用于推断 DLL。保留空格、点和 Unicode，拒绝动态表达式及控制字符。
const safePart = (part) => /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part);
const quote = (word) => word.includes(' ') ? "'" + word + "'" : word;
const xmlValue = (text, key) => new RegExp('<' + key + '\\b[^>]*>([^<]*)</' + key + '>', 'i').exec(text)?.[1].trim();
const xml = async (dir, file) => (await readFile(path.join(dir, file), 'utf8')).replace(/<!--[\s\S]*?-->/g, '');

async function dotnetProjects(dir, analysis, excludeDirs, notes) {
  const manifests = analysis?.ecosystems?.find((eco) => eco.id === 'dotnet')?.manifests || [];
  const files = new Set([...await readdir(dir), ...manifests.map((m) => m.file)]);
  const projects = [];
  for (const file of [...files].sort()) {
    if (!/\.(?:cs|fs|vb)proj$/i.test(file) || excluded(file, excludeDirs)) continue;
    if (!file.split('/').every(safePart)) {
      notes.push('已跳过含特殊字符的 .NET 项目路径，请重命名或使用自有 Dockerfile。');
      continue;
    }
    if (!await isFile(path.join(dir, file))) continue;
    const text = await xml(dir, file);
    const stem = path.posix.basename(file, path.posix.extname(file));
    const web = /(?:\bSdk|<Sdk\s+Name)\s*=\s*["']Microsoft\.NET\.Sdk\.Web(?:\/[\w.-]+)?["']/i.test(text);
    const outputType = xmlValue(text, 'OutputType');
    const test = /^true$/i.test(xmlValue(text, 'IsTestProject')) ||
      /<PackageReference\b[^>]*(?:Include|Update)\s*=\s*["']Microsoft\.NET\.Test\.Sdk["']/i.test(text) ||
      (!web && !outputType && /(?:^|[._-])Tests?$/i.test(stem));
    const exe = outputType ? /^exe$/i.test(outputType) : web;
    const aspnet = web || /<FrameworkReference\b[^>]*Include\s*=\s*["']Microsoft\.AspNetCore\.App["']/i.test(text);
    projects.push({ file, stem, aspnet, test, runnable: !test && exe, text });
  }
  return projects;
}

// 按项目所在目录向上查找，边界限定在当前服务，不读取宿主机的构建配置。
async function projectProps(dir, file) {
  if (!file) return '';
  let folder = path.posix.dirname(file);
  for (;;) {
    const props = path.posix.join(folder, 'Directory.Build.props');
    const text = await isFile(path.join(dir, props)) ? await xml(dir, props) : null;
    if (text !== null || folder === '.') return text || '';
    folder = path.posix.dirname(folder);
  }
}

export async function inspectDotnet(dir, analysis, excludeDirs = []) {
  const notes = [];
  const projects = await dotnetProjects(dir, analysis, excludeDirs, notes);
  const runnable = projects.filter((p) => p.runnable);
  const project = runnable.length === 1 ? runnable[0] : null;
  const tests = projects.filter((p) => p.test).map((p) => 'dotnet test ' + quote('./' + p.file) + ' -c Release');
  const text = project?.text || '';
  const shared = await projectProps(dir, project?.file);
  const targets = xmlValue(text, 'TargetFramework') || xmlValue(text, 'TargetFrameworks') ||
    xmlValue(shared, 'TargetFramework') || xmlValue(shared, 'TargetFrameworks') || '';
  const frameworks = targets.split(';').map((v) => v.trim()).filter((tfm) => /^net(?:[6-9]|\d{2})\.\d$/.test(tfm));
  frameworks.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  const tfm = frameworks[0];
  const version = tfm?.slice(3) || '8.0';
  if (!project) {
    notes.push(runnable.length
      ? '找到多个 .NET 入口（' + runnable.map((p) => p.file).join('、') + '），请用 --compile 选择项目并发布到 /out，再用 --start 指定 DLL。'
      : '未识别到 .NET Web 或 Exe 项目，请用 --compile 发布到 /out，并用 --start 指定启动命令。');
  } else if (!tfm) {
    notes.push('没有可确认的跨平台 .NET 6+ 目标框架，请确认 SDK、运行时和目标平台，必要时提供自有 Dockerfile。');
  } else if (targets.includes(';')) {
    notes.push('检测到多目标框架，默认发布 ' + tfm + '。');
  }
  const configured = xmlValue(text, 'AssemblyName');
  const assembly = !configured || configured === '$(MSBuildProjectName)' ? project?.stem : configured;
  const dll = assembly && safePart(assembly) ? assembly + '.dll' : null;
  if (project && !dll) notes.push('程序集名称包含动态表达式或特殊字符，请用 --start 明确指定启动命令。');
  const arg = project && quote('./' + project.file);
  const runtime = project && !project.aspnet ? 'runtime' : 'aspnet';
  const ready = Boolean(project && tfm);
  return {
    name: dll ? assembly : null, manager: 'dotnet', project: project?.file, dll, tfm, notes,
    baseImage: dotnet + 'sdk:' + version + '-alpine', versionFrom: tfm ? '.NET 目标框架 ' + tfm : '.NET 默认版本',
    runtimeImage: dotnet + runtime + ':' + version + '-alpine',
    install: ready ? 'dotnet restore ' + arg + (targets.includes(';') ? ' -p:TargetFramework=' + tfm : '') : null,
    build: ready ? 'dotnet publish ' + arg + ' -c Release -f ' + tfm + ' --no-restore -o /out -p:UseAppHost=false' : null,
    needsBuild: !ready, buildFrom: '项目 TargetFramework',
    start: ready && dll ? 'dotnet ' + quote(dll) : null, startFrom: '发布的 .NET 程序集',
    test: tests.join(' && ') || null, testFrom: '.NET 测试项目', port: 8080,
  };
}

function buildStage({ plan, lines, run, systemSteps, family }, env = []) {
  lines.push('FROM ' + plan.value('baseImage') + ' AS build', 'WORKDIR /app', ...env, ...systemSteps(plan, family),
    'COPY . .', 'RUN mkdir -p /out');
  for (const key of ['installCommand', 'buildCommand']) {
    if (plan.value(key)) lines.push(run(plan.value(key)));
  }
}

function runtimeStage({ plan, lines, jsonCmd, systemSteps, meta }, image, family, command, env = []) {
  const port = plan.value('port');
  const start = plan.value('startCommand');
  if (!start) throw new Error('无法确定入口，请用 --start 指定启动命令');
  lines.push('', 'FROM ' + image, 'WORKDIR /app', ...systemSteps(plan, family),
    'COPY --from=build /out/ ./', 'ENV PORT=' + port, ...env, 'EXPOSE ' + port,
    start === meta.start ? 'CMD ' + JSON.stringify(command) : jsonCmd(start));
}

export function renderRust(ctx) {
  const { plan, meta, lines, run, family } = ctx;
  buildStage(ctx);
  if (meta.binary && plan.value('buildCommand') === meta.build) {
    lines.push(run('cp target/release/' + meta.binary + ' /out/'));
  } else {
    // 手工命令可直接写 /out。多入口则只收集编译目录顶层可执行文件，不复制依赖缓存。
    lines.push(run('set -e; for f in target/release/*; do if [ -f "$f" ] && [ -x "$f" ]; then cp -n "$f" /out/; fi; done; test -n "$(ls -A /out)"'));
  }
  const alpine = family === 'alpine';
  runtimeStage(ctx, alpine ? library + 'alpine:3.21' : meta.runtimeImage,
    alpine ? 'alpine' : 'debian', [meta.start]);
}

export function renderDotnet(ctx) {
  const { meta, plan, family, lines, run } = ctx;
  buildStage(ctx, ['ENV DOTNET_CLI_TELEMETRY_OPTOUT=1']);
  lines.push(run(meta.dll && plan.value('startCommand') === meta.start
    ? 'test -f ' + quote('/out/' + meta.dll) : 'test -n "$(ls -A /out)"'));
  const alpine = family === 'alpine';
  runtimeStage(ctx, alpine ? meta.runtimeImage : meta.runtimeImage.replace(/-alpine$/, ''),
    alpine ? 'alpine' : 'debian', ['dotnet', meta.dll], ['ENV ASPNETCORE_URLS=http://0.0.0.0:' + plan.value('port')]);
}
