import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { inspectPhp, inspectRuby, renderPhp, renderRuby } from '../skills/docker-build/src/imagebuild/interpreted.mjs';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';
import { rubyFrameworks } from './acceptance/ruby-frameworks.mjs';

async function project(t, files) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-interpreted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

function dockerfile(render, meta, overrides = {}) {
  const fields = { baseImage: meta.baseImage, installCommand: meta.install, buildCommand: meta.build,
    startCommand: meta.start, testCommand: meta.test, port: meta.port, ...overrides };
  const lines = [];
  const plan = { value: (key) => fields[key] };
  render({ plan, meta, lines, family: 'alpine',
    run: (cmd) => 'RUN ' + JSON.stringify(['sh', '-c', cmd]),
    jsonCmd: (cmd) => 'CMD ' + JSON.stringify(['sh', '-c', cmd]),
    systemSteps: (p, family) => {
      assert.equal(p, plan);
      assert.equal(family, 'alpine');
      return p.value('systemPackages')?.length ? ['RUN apk add --no-cache git'] : [];
    } });
  return lines;
}

test('Ruby 直接启动 server.rb，识别固定监听端口和 ENV 默认端口', async (t) => {
  const root = await project(t, { Gemfile: '# 无依赖', 'server.rb': "TCPServer.new('0.0.0.0', 8181)" });
  const meta = await inspectRuby(root);
  assert.equal(meta.install, null);
  assert.equal(meta.start, 'ruby server.rb');
  assert.equal(meta.port, 8181);
  const lines = dockerfile(renderRuby, meta);
  assert.match(lines[0], /ruby:3\.3-alpine$/);
  assert.deepEqual(lines.slice(-3), ['ENV PORT=8181', 'EXPOSE 8181', 'CMD ["sh","-c","ruby server.rb"]']);
  await writeFile(path.join(root, 'server.rb'), "port = Integer(ENV.fetch('PORT', '9245'))");
  assert.equal((await inspectRuby(root)).port, 9245);
});

test('Ruby 在复制本地 gem 后用 Bundler 安装，Rails 优先于 Rack，遵守锁文件', async (t) => {
  const root = await project(t, {
    Gemfile: "gem 'rails'\ngem 'mygem', path: 'mygem'\n", 'Gemfile.lock': 'LOCK',
    'mygem/lib/mygem.rb': '', 'bin/rails': '', 'config.ru': 'run App',
  });
  const meta = await inspectRuby(root);
  assert.equal(meta.install, 'BUNDLE_FROZEN=true bundle install');
  assert.equal(meta.start, 'bundle exec ruby bin/rails server -b 0.0.0.0 -p "$PORT"');
  const lines = dockerfile(renderRuby, meta, { port: 5566 });
  assert.ok(lines.indexOf('COPY . .') < lines.findIndex((line) => line.includes('bundle install')));
  assert.equal(lines.at(-2), 'EXPOSE 5566');
  const rack = await inspectRuby(root, {}, ['bin']);
  assert.equal(rack.start, 'bundle exec rackup -o 0.0.0.0 -p "$PORT" config.ru');
  await writeFile(path.join(root, 'Gemfile'), "gem 'puma'");
  assert.match((await inspectRuby(root, {}, ['bin'])).start, /^bundle exec puma /);
});

for (const [framework, fixture] of Object.entries(rubyFrameworks)) {
  test(framework + ' 由源码自动推断 Ruby 模板、HTTP 路径和运行镜像测试', async (t) => {
    const root = await project(t, fixture.files);
    const scan = await scanSource(root);
    assert.equal(scan.stack, 'ruby');
    assert.equal(scan.hasDockerfile, false);
    assert.deepEqual(fixture.args, ['--port', '8181', '--test', 'bundle exec ruby verify.rb']);
    const overrides = { port: fixture.args[1], testCommand: fixture.args[3] };
    const plan = buildPlan({ scan, overrides, sourceLabel: root });
    assert.deepEqual(validatePlan(plan), []);
    assert.equal(plan.testStage, 'runtime');
    assert.equal(plan.value('healthPath'), '/health');
    const output = renderDockerfile(plan);
    assert.match(output, /ENV PORT=8181\nEXPOSE 8181/);
    assert.match(output, /bundle install/);
    if (framework === 'rails') {
      assert.match(output, /bundle exec ruby bin\/rails server/);
      assert.match(output, /apk add .*build-base.*yaml-dev.*&& bundle install && apk del \.tc-ruby-build/);
      assert.match(output, /apk del \.tc-ruby-build.*\nRUN apk add --no-cache tzdata/);
      for (const custom of [{ systemPackages: 'git' }, { installCommand: 'bundle install --local' }]) {
        const manual = buildPlan({ scan, overrides: { ...overrides, ...custom }, sourceLabel: root });
        assert.doesNotMatch(renderDockerfile(manual), /\.tc-ruby-build/);
      }
    } else {
      assert.match(output, /bundle exec rackup .* config\.ru/);
      assert.doesNotMatch(output, /apk add/);
    }
  });
}

test('PHP 空依赖项目不拉 Composer，优先选择公共目录和路由文件', async (t) => {
  const root = await project(t, {
    'composer.json': { name: 'demo/service', require: {} }, 'router.php': '<?php', 'public/index.php': '<?php',
  });
  const meta = await inspectPhp(root);
  assert.equal(meta.install, null);
  assert.equal(meta.start, 'php -S 0.0.0.0:"$PORT" -t public router.php');
  const lines = dockerfile(renderPhp, meta);
  assert.match(lines[0], /php:8\.3-cli-alpine$/);
  assert.doesNotMatch(lines.join('\n'), /composer/);
  assert.equal(lines.at(-2), 'EXPOSE 8080');
  assert.equal((await inspectPhp(root, {}, ['public'])).start, 'php -S 0.0.0.0:"$PORT" router.php');
  await writeFile(path.join(root, 'public/router.php'), '<?php');
  assert.equal((await inspectPhp(root)).start, 'php -S 0.0.0.0:"$PORT" -t public public/router.php');
});

test('PHP 仅声明 PSR-4 自动加载也安装 Composer，构建脚本与运行时测试分开', async (t) => {
  const root = await project(t, {
    'composer.json': { autoload: { 'psr-4': { 'App\\': 'src/' } }, scripts: { build: 'php build.php', test: 'php test.php' } },
    'public/index.php': '<?php',
  });
  const meta = await inspectPhp(root);
  assert.equal(meta.start, 'php -S 0.0.0.0:"$PORT" -t public');
  assert.equal(meta.test, 'composer run-script test');
  const lines = dockerfile(renderPhp, meta);
  assert.ok(lines.some((line) => /COPY --from=.*composer.* \/usr\/bin\/composer \/usr\/local\/bin\/composer/.test(line)));
  assert.match(lines.join('\n'), /COPY \. \.\nRUN .*composer install.*\nRUN .*composer run-script build/);
  assert.doesNotMatch(lines.join('\n'), /run-script test/);
  await writeFile(path.join(root, 'composer.json'), JSON.stringify({ autoload: { classmap: ['src/'] } }));
  assert.match((await inspectPhp(root)).install, /^composer install/);
});

test('Ruby 和 PHP 尊重基础镜像、依赖、编译、端口、启动覆盖，不复制未使用的 Composer', async (t) => {
  const root = await project(t, { 'composer.json': { require: { php: '^8.3' } }, Gemfile: "gem 'local', path: '.'" });
  for (const [inspect, render] of [[inspectPhp, renderPhp], [inspectRuby, renderRuby]]) {
    const meta = await inspect(root);
    assert.ok(meta.install);
    const lines = dockerfile(render, meta, {
      baseImage: 'custom:alpine', installCommand: './prepare.sh', buildCommand: './compile.sh',
      startCommand: './start.sh "$PORT"', port: 9292, systemPackages: ['git'],
    });
    assert.deepEqual(lines.slice(0, 4), ['FROM custom:alpine', 'WORKDIR /app', 'RUN apk add --no-cache git', 'COPY . .']);
    assert.deepEqual(lines.filter((line) => line.startsWith('RUN [')), [
      'RUN ["sh","-c","./prepare.sh"]', 'RUN ["sh","-c","./compile.sh"]',
    ]);
    assert.deepEqual(lines.slice(-3, -1), ['ENV PORT=9292', 'EXPOSE 9292']);
    assert.deepEqual(JSON.parse(lines.at(-1).slice(4)), ['sh', '-c', './start.sh "$PORT"']);
  }
});

test('未知入口不从任意源码文件名生成命令，须用 --start', async (t) => {
  const root = await project(t, { Gemfile: '', 'composer.json': {}, 'a;echo x.rb': '', 'b;echo x.php': '', 'public/index.php': '' });
  for (const [inspect, render] of [[inspectPhp, renderPhp], [inspectRuby, renderRuby]]) {
    const meta = await inspect(root, {}, ['public']);
    assert.equal(meta.start, null);
    assert.match(meta.notes.join('\n'), /--start/);
    assert.throws(() => dockerfile(render, meta), /--start/);
  }
});
