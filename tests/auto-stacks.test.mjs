// 仅使用临时源码树。镜像实测由跨栈集成套件负责。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';

import { extended } from './acceptance/extended.mjs';

async function project(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'build-services-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

for (const [name, fixture] of Object.entries(extended)) {
  test(name + ' 无 Dockerfile 时从源码确定镜像、命令和测试阶段', async (t) => {
    assert.ok(!Object.keys(fixture.files).some((file) => /(^|\/)Dockerfile/i.test(file)));
    assert.ok(!fixture.args.some((arg) => /^--(?:start|install|base|compile|set)\b/.test(arg)));
    const dir = await project(t, fixture.files);
    const scan = await scanSource(dir);
    assert.equal(scan.stack, fixture.autoStack);
    assert.equal(scan.hasDockerfile, false);
    assert.deepEqual(scan.languages, [fixture.language]);
    const compiled = ['rust', 'java', 'dotnet'].includes(scan.stack);
    const texts = [];
    for (const platform of ['linux/arm64', 'linux/amd64']) {
      const plan = buildPlan({ scan, overrides: { platform, port: 9183 } });
      assert.deepEqual(validatePlan(plan), []);
      assert.equal(plan.value('healthPath'), '/health');
      assert.ok(plan.value('startCommand'));
      assert.equal(plan.testStage, compiled ? 'build' : 'runtime');
      const text = renderDockerfile(plan);
      assert.match(text, /ENV PORT=9183\nEXPOSE 9183|ENV ASPNETCORE_URLS=http:\/\/0\.0\.0\.0:9183\nEXPOSE 9183/);
      assert.equal(/^FROM .* AS build$/m.test(text), compiled);
      assert.match(text, /^CMD \[/m);
      if (compiled) {
        assert.equal(text.match(/^FROM /gm).length, 2);
        assert.match(text, /COPY --from=build \/out\/ \.\//);
        assert.doesNotMatch(text.slice(text.lastIndexOf('\nFROM ')), /^COPY \. \./m);
      }
      texts.push(text);
    }
    assert.equal(texts[0], texts[1], 'Docker 选择平台，Dockerfile 不应硬编码主机架构');
    await writeFile(path.join(dir, 'Dockerfile'), 'FROM busybox\nCMD ["true"]\n');
    const own = buildPlan({ scan: await scanSource(dir) });
    assert.equal(own.hasDockerfile, true);
    assert.equal(own.testStage, 'runtime');
    assert.equal(own.value('baseImage'), 'busybox');
    assert.equal(own.value('testCommand'), null);
  });
}

test('多语言工作区按服务根选择，保留 Rails、PHP public 和 .NET 解决方案的目录结构', async (t) => {
  const dir = await project(t, {
    'package.json': { workspaces: ['apps/*'], private: true },
    'apps/php/public/index.php': '<?php echo getenv("PHP_TOKEN");',
    'apps/ruby/bin/rails': '', 'apps/ruby/config/application.rb': 'ENV.fetch("RUBY_TOKEN")',
    'apps/asp/App.slnx': '<Solution/>',
    'apps/asp/src/Demo.csproj': extended.dotnet.files['Demo.csproj'],
    'apps/asp/src/Program.cs': 'Environment.GetEnvironmentVariable("APP_TOKEN");',
    'apps/asp/tests/App.Tests.csproj': '<Project><IsTestProject>true</IsTestProject></Project>',
    'apps/java/Main.java': extended.java.files['Main.java'],
    'apps/rust/Cargo.toml': extended.rust.files['Cargo.toml'],
    'apps/rust/src/main.rs': 'std::env::var("RUST_TOKEN");',
  });
  const pending = await scanSource(dir);
  assert.deepEqual(pending.services, ['apps/asp', 'apps/java', 'apps/php', 'apps/ruby', 'apps/rust']);
  assert.equal(pending.needsService, true);
  for (const [folder, token] of [['php','PHP'], ['ruby','RUBY'], ['asp','APP'], ['rust','RUST']]) {
    const plan = buildPlan({ scan: await scanSource(dir, { service: 'apps/' + folder }) });
    assert.deepEqual(validatePlan(plan), []);
    assert.deepEqual(plan.value('envNames'), [token + '_TOKEN']);
    if (folder === 'asp') {
      assert.match(plan.value('buildCommand'), /src\/Demo\.csproj/);
      assert.match(plan.value('testCommand'), /tests\/App\.Tests\.csproj/);
    }
  }
});

test('多入口项目不能误取前端脚本或自动选中第一个服务', async (t) => {
  const dir = await project(t, {
    'package.json': { scripts: { build: 'vite build' } },
    'Service.sln': '', 'Api/Api.csproj': extended.dotnet.files['Demo.csproj'],
    'Worker/Worker.csproj': extended.dotnet.files['Demo.csproj'],
  });
  const scan = await scanSource(dir);
  const partial = buildPlan({ scan, overrides: { startCommand: 'dotnet Api.dll' } });
  assert.equal(partial.stack, 'dotnet');
  assert.deepEqual(partial.blockers.map((item) => item.key), ['buildCommand']);
  const plan = buildPlan({ scan, overrides: { buildCommand: 'dotnet publish Api/Api.csproj -o /out', startCommand: 'dotnet Api.dll' } });
  assert.deepEqual(validatePlan(plan), []);
  assert.doesNotMatch(renderDockerfile(plan), /vite/);
});

test('Cargo 依赖不包含项目元数据，Java 主清单不算自身依赖', async (t) => {
  const dir = await project(t, {
    'rust/Cargo.toml': extended.rust.files['Cargo.toml'] + '[dependencies]\nserde="1"\n[dev-dependencies]\nrand="0.8"',
    'rust/src/main.rs': 'TcpListener::bind("0.0.0.0:8666");',
    'java/pom.xml': '<project><artifactId>app</artifactId><dependency><artifactId>lib</artifactId></dependency></project>',
    'java/src/main/java/Main.java': 'class Main { public static void main(String[] a){ new InetSocketAddress(8123); } }',
  });
  for (const [service, packages, port] of [['rust', ['rand','serde'], 8666], ['java', ['lib'], 8123]]) {
    const scan = await scanSource(dir, { service });
    assert.deepEqual(scan.analysis.ecosystems[0].packages.sort(), packages);
    assert.equal(scan.facts.port.value, port);
  }
});
