// 编译模板独立测试，真实镜像与 HTTP 验收由 tests/acceptance 运行。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectDotnet, inspectRust, renderDotnet, renderRust } from '../skills/docker-build/src/imagebuild/compiled.mjs';

async function project(t, files) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-compiled-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
  return root;
}

function render(template, meta, overrides = {}) {
  const values = {
    baseImage: meta.baseImage, installCommand: meta.install, buildCommand: meta.build,
    startCommand: meta.start, port: meta.port, ...overrides,
  };
  const lines = [];
  template({
    plan: { value: (key) => values[key] }, meta, lines,
    family: values.baseImage.includes('alpine') ? 'alpine' : 'debian',
    run: (cmd) => 'RUN ' + JSON.stringify(['sh', '-c', cmd]),
    jsonCmd: (cmd) => 'CMD ' + JSON.stringify(['sh', '-c', cmd]),
    systemSteps: (_, family) => ['# packages: ' + family],
  });
  return lines.join('\n');
}

const cargo = '[package]\nname = "hello-world"\nversion = "0.2.0"\n';
const web = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>';

test('Rust 根入口和 Cargo.lock 决定构建、测试及运行镜像的内容', async (t) => {
  const dir = await project(t, { 'Cargo.toml': cargo, 'src/main.rs': 'fn main() {}', 'Cargo.lock': '' });
  const meta = await inspectRust(dir);
  assert.equal(meta.install, 'cargo fetch --locked');
  assert.equal(meta.build, 'cargo build --release --locked --bin hello-world');
  assert.equal(meta.test, 'cargo test --locked');
  assert.equal(meta.start, '/app/hello-world');
  const text = render(renderRust, meta);
  assert.match(text, /^FROM public\.ecr\.aws\/docker\/library\/rust:1\.85-slim AS build/);
  assert.match(text, /COPY \. \.[\s\S]*cargo fetch --locked[\s\S]*cargo build --release --locked --bin hello-world/);
  assert.match(text, /cp target\/release\/hello-world \/out\//);
  const runtime = text.slice(text.lastIndexOf('FROM '));
  assert.match(runtime, /^FROM public\.ecr\.aws\/docker\/library\/debian:bookworm-slim/);
  assert.match(runtime, /COPY --from=build \/out\/ \.\/\nENV PORT=8080\nEXPOSE 8080\nCMD \["\/app\/hello-world"\]$/);
  assert.doesNotMatch(runtime, /cargo|COPY \. \./);
});

test('Rust 显式 bin 改名、自动目录和 default-run，跳过排除项与不安全文件名', async (t) => {
  const dir = await project(t, {
    'Cargo.toml': cargo + "default-run = 'server' # primary\nrust-version = '1.88.0'\n[[bin]]\nname='server'\npath='./src/main.rs'",
    'src/main.rs': '', 'src/bin/cron/main.rs': '', 'src/bin/job.rs': '',
    'src/bin/bad;command.rs': '', 'src/bin/other/main.rs': '',
  });
  const meta = await inspectRust(dir, {}, ['src/bin/other']);
  assert.deepEqual(meta.binaries, ['cron', 'job', 'server']);
  assert.match(meta.baseImage, /rust:1\.88-slim$/);
  assert.equal(meta.build, 'cargo build --release --bin server');
  assert.equal(meta.test, 'cargo test');
  assert.doesNotMatch(render(renderRust, meta), /bad;command/);
});

test('Rust 多入口要求明确启动命令，手动安装、编译、启动和端口全部生效', async (t) => {
  const dir = await project(t, {
    'Cargo.toml': cargo, 'src/bin/server.rs': '', 'src/bin/worker.rs': '',
  });
  const meta = await inspectRust(dir);
  assert.equal(meta.start, null);
  assert.match(meta.notes.join(), /--start.*server.*worker/);
  assert.throws(() => render(renderRust, meta), /--start/);
  const text = render(renderRust, meta, {
    port: 8801, baseImage: 'rust:1.88-alpine', installCommand: 'echo prepare',
    buildCommand: 'cargo build --release --bin server', startCommand: './server --serve',
  });
  assert.match(text, /FROM rust:1\.88-alpine AS build[\s\S]*echo prepare[\s\S]*--bin server/);
  assert.match(text, /ENV PORT=8801\nEXPOSE 8801\nCMD \["sh","-c","\.\/server --serve"\]/);
  assert.equal(text.match(/# packages: alpine/g).length, 2);
  assert.doesNotMatch(text, /cargo fetch/);
});

test('Rust 库、禁用 autobins 或无效的 bin 名称都不能凭包名推断入口', async (t) => {
  for (const files of [
    { 'Cargo.toml': cargo, 'src/lib.rs': '' },
    { 'Cargo.toml': cargo + 'autobins=false\n', 'src/main.rs': '' },
    { 'Cargo.toml': cargo + '[[bin]]\nname="bad;name"' },
    { 'Cargo.toml': cargo + '[[bin]]\nname="other"\npath="./other/main.rs"' },
  ]) {
    const dir = await project(t, files);
    const meta = await inspectRust(dir, {}, ['other']);
    assert.equal(meta.start, null);
    assert.match(meta.notes.join(), /--compile.*--start/);
    assert.equal(meta.build, null);
    assert.equal(meta.needsBuild, true);
  }
});

test('.NET Web 发布到 /out，运行阶段保留 ASP.NET Core，端口覆盖同步', async (t) => {
  const dir = await project(t, { 'Demo.csproj': web });
  const meta = await inspectDotnet(dir);
  assert.equal(meta.install, 'dotnet restore ./Demo.csproj');
  assert.match(meta.build, /^dotnet publish \.\/Demo\.csproj -c Release -f net8\.0 --no-restore -o \/out/);
  assert.equal(meta.start, 'dotnet Demo.dll');
  assert.equal(meta.test, null);
  const text = render(renderDotnet, meta, { port: 8102 });
  assert.match(text, /^FROM mcr\.microsoft\.com\/dotnet\/sdk:8\.0-alpine AS build/);
  assert.match(text, /COPY \. \.[\s\S]*dotnet restore[\s\S]*dotnet publish/);
  assert.match(text, /test -f \/out\/Demo\.dll/);
  assert.match(text, /FROM mcr\.microsoft\.com\/dotnet\/aspnet:8\.0-alpine\n/);
  assert.match(text, /ENV PORT=8102\nENV ASPNETCORE_URLS=http:\/\/0\.0\.0\.0:8102\nEXPOSE 8102\nCMD \["dotnet","Demo\.dll"\]$/);
});

test('.NET 方案选择 F# Web 项目与测试项目，跳过库和独立服务，保留空格', async (t) => {
  const files = {
    'Demo.sln': '',
    'src/Web App.fsproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><TargetFrameworks>net6.0;net10.0;net8.0</TargetFrameworks><AssemblyName>Web Api</AssemblyName></Project>',
    'src/Lib.fsproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'tests/Check.fsproj': '<Project><IsTestProject>true</IsTestProject></Project>',
    'other/Api.csproj': web,
  };
  const dir = await project(t, files);
  const analysis = { ecosystems: [{ id: 'dotnet', manifests: Object.keys(files).map((file) => ({ file })) }] };
  const meta = await inspectDotnet(dir, analysis, ['other']);
  assert.equal(meta.tfm, 'net10.0');
  assert.equal(meta.test, 'dotnet test ./tests/Check.fsproj -c Release');
  assert.equal(meta.start, "dotnet 'Web Api.dll'");
  assert.match(meta.build, /^dotnet publish '\.\/src\/Web App\.fsproj'.*-f net10\.0/);
  assert.match(render(renderDotnet, meta), /CMD \["dotnet","Web Api\.dll"\]/);
});

test('.NET 非 Web 可执行项目使用 runtime，支持显式编译覆盖和基础镜像切换', async (t) => {
  const dir = await project(t, {
    'Worker.csproj': '<Project Sdk="Microsoft.NET.Sdk"><OutputType>Exe</OutputType></Project>',
    'Directory.Build.props': '<Project><TargetFramework>net9.0</TargetFramework></Project>',
  });
  const meta = await inspectDotnet(dir);
  assert.match(meta.runtimeImage, /\/runtime:9\.0-alpine$/);
  const text = render(renderDotnet, meta, {
    baseImage: 'mcr.microsoft.com/dotnet/sdk:9.0', installCommand: 'echo before',
    buildCommand: 'dotnet publish -o /out', startCommand: 'dotnet Worker.dll --listen',
  });
  assert.match(text, /echo before[\s\S]*dotnet publish -o \/out/);
  assert.doesNotMatch(text, /dotnet restore|--no-restore/);
  assert.match(text, /FROM mcr\.microsoft\.com\/dotnet\/runtime:9\.0\n/);
  assert.match(text, /CMD \["sh","-c","dotnet Worker\.dll --listen"\]/);
});

test('.NET 使用项目最近一级共享属性，Test 名称不覆盖明确的 Web 入口', async (t) => {
  const dir = await project(t, {
    'Demo.sln': '',
    'Directory.Build.props': '<Project><TargetFramework>net8.0</TargetFramework></Project>',
    'src/Directory.Build.props': '<Project><TargetFramework>net9.0</TargetFramework></Project>',
    'src/Test.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"/>',
  });
  const projects = [{ file: 'src/Test.csproj' }];
  const meta = await inspectDotnet(dir, { ecosystems: [{ id: 'dotnet', manifests: projects }] });
  assert.equal(meta.start, 'dotnet Test.dll');
  assert.equal(meta.tfm, 'net9.0');
});

test('.NET 多入口、特殊路径、动态名称和平台专用 TFM 不自动执行', async (t) => {
  for (const files of [
    { 'A.csproj': web, 'B.csproj': web },
    { 'bad;echo.csproj': web },
    { 'Legacy.csproj': web.replace('net8.0', 'net8.0-windows') },
    { 'Dynamic.csproj': web.replace('</Project>', '<AssemblyName>$(CustomValue)</AssemblyName></Project>') },
  ]) {
    const dir = await project(t, files);
    const meta = await inspectDotnet(dir);
    assert.equal(meta.start, null);
    assert.ok(meta.notes.length);
    assert.doesNotMatch([meta.build, meta.install, meta.start].join(), /bad;echo|\$\(CustomValue\)/);
    assert.throws(() => render(renderDotnet, meta), /--start/);
  }
});
