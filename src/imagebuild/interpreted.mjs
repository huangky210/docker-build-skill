// Ruby 与 PHP 只检查已知入口；不执行清单，不把任意文件名拼入 shell 命令。
import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';

const LIBRARY = 'public.ecr.aws/docker/library/';

function projectFiles(root, excluded) {
  async function info(file) {
    if (excluded.some((dir) => file === dir || file.startsWith(dir + '/'))) return null;
    let current = root, entry;
    for (const part of file.split('/')) {
      current = path.join(current, part);
      try { entry = await lstat(current); } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
      }
      if (entry.isSymbolicLink()) return null;
    }
    return entry;
  }
  return {
    file: async (name) => Boolean((await info(name))?.isFile()),
    directory: async (name) => Boolean((await info(name))?.isDirectory()),
    text: async (name) => {
      const entry = await info(name);
      if (!entry?.isFile()) return null;
      if (entry.size > 1024 * 1024) return undefined;
      return readFile(path.join(root, name), 'utf8');
    },
  };
}

function rubyPort(source) {
  const text = source.replace(/^\s*#.*$/gm, '');
  const match = /\bENV\.fetch\s*\(\s*['"]PORT['"]\s*,\s*['"]?(\d{1,5})\b/.exec(text)
    || /\bENV\[\s*['"]PORT['"]\s*\]\s*\|\|\s*['"]?(\d{1,5})\b/.exec(text)
    || /\bTCPServer\.(?:new|open)\s*\(\s*(?:['"][^'"\n]*['"]\s*,\s*)?(\d{1,5})\b/.exec(text)
    || /\bset\s+:port\s*,\s*(\d{1,5})\b/.exec(text);
  const port = Number(match?.[1]);
  return port > 0 && port <= 65535 ? port : undefined;
}

export async function inspectRuby(dir, analysis, excludeDirs = []) {
  const files = projectFiles(dir, excludeDirs);
  const notes = [];
  const manifest = await files.text('Gemfile');
  const gems = manifest?.replace(/^\s*#.*$/gm, '').trim();
  const locked = await files.file('Gemfile.lock');
  // 大清单不做文本推断，仍交由包管理器完整处理。
  const bundled = manifest !== null && (locked || manifest === undefined || Boolean(gems));
  // 常见 Rails 依赖（如 bigdecimal、psych）及 Puma 会在 Alpine 上编译原生扩展。
  const nativeGems = bundled && /^\s*gem\s*(?:\(\s*)?['"](?:rails|railties|actionpack|activesupport|puma|bigdecimal|psych|nokogiri)['"]/m.test(gems);
  if (nativeGems) notes.push('使用默认 Bundler 安装时，Alpine 临时安装原生扩展编译工具。手工指定系统包时请自行包含编译依赖。');
  const needsZoneinfo = /^\s*gem\s*(?:\(\s*)?['"](?:rails|railties|activesupport|tzinfo)['"]/m.test(gems);
  const prefix = bundled ? 'bundle exec ' : '';
  let install = bundled ? (locked ? 'BUNDLE_FROZEN=true bundle install' : 'bundle install') : null;
  let entry, command, port;
  if (await files.file('bin/rails') || (await files.file('config/application.rb') && /\bgem\s+['"]rails['"]/.test(gems))) {
    const bin = await files.file('bin/rails');
    entry = bin ? 'bin/rails' : 'config/application.rb';
    command = (bin ? 'ruby bin/rails' : 'rails') + ' server -b 0.0.0.0 -p "$PORT"';
    notes.push('Rails 数据库、密钥与静态资源需按项目配置，可通过 --compile 指定资源编译命令。');
  } else if (await files.file('config.ru')) {
    entry = 'config.ru';
    if (/\bgem\s+['"]puma['"]/.test(gems)) {
      command = 'puma -b "tcp://0.0.0.0:$PORT" config.ru';
    } else {
      command = 'rackup -o 0.0.0.0 -p "$PORT" config.ru';
      if (!bundled) install = 'gem install rackup webrick --no-document';
      else notes.push('Rack 项目需在 Gemfile 中声明 rackup 和可用的 HTTP 服务器，也可用 --start 指定启动方式。');
    }
  } else {
    for (const candidate of ['server.rb', 'app.rb', 'main.rb']) {
      const source = await files.text(candidate);
      if (source === null) continue;
      entry = candidate;
      command = 'ruby ' + candidate;
      port = rubyPort(source || '');
      if (/^\s*require\s+['"]sinatra['"]/m.test(source)) command += ' -o 0.0.0.0 -p "$PORT"';
      break;
    }
  }
  if (!command) notes.push('未识别 Ruby 服务入口，请通过 --start 提供监听 0.0.0.0 的启动命令。');
  return {
    baseImage: LIBRARY + 'ruby:3.3-alpine', manager: bundled ? 'bundler' : null,
    needsZoneinfo: needsZoneinfo || entry === 'bin/rails',
    install, start: command ? prefix + command : null, startFrom: entry, entry, port, nativeGems, notes,
  };
}

export async function inspectPhp(dir, analysis, excludeDirs = []) {
  const files = projectFiles(dir, excludeDirs);
  const notes = [];
  const raw = await files.text('composer.json');
  let manifest, composer = raw !== null;
  if (composer) {
    try {
      manifest = JSON.parse(raw);
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error();
      // 即便没有第三方包，PSR-4 等自动加载规则也需要 vendor/autoload.php。
      composer = await files.file('composer.lock') ||
        ['require', 'require-dev', 'autoload', 'autoload-dev', 'scripts'].some((key) => Object.keys(manifest[key] || {}).length);
    } catch {
      notes.push('composer.json 无法解析，构建时将交由 Composer 校验。');
    }
  }
  const publicIndex = await files.file('public/index.php');
  const router = await files.file('public/router.php') ? 'public/router.php'
    : await files.file('router.php') ? 'router.php' : null;
  const entry = router || (publicIndex ? 'public/index.php' : await files.file('index.php') ? 'index.php' : null);
  let start = null;
  if (entry) {
    const usePublic = publicIndex || (router && await files.directory('public'));
    start = 'php -S 0.0.0.0:"$PORT"' + (usePublic ? ' -t public' : '') + (router ? ' ' + router : '');
    notes.push('PHP 内置服务器用于开发和验证。部署时请按项目选择 Web 服务器和 PHP 运行方式。');
  } else if (manifest?.scripts?.start) {
    start = 'composer run-script --timeout=0 start';
  } else {
    notes.push('未找到 PHP 的 index.php 或 router.php，请用 --start 提供启动命令。');
  }
  return {
    baseImage: LIBRARY + 'php:8.3-cli-alpine', manager: composer ? 'composer' : null,
    install: composer ? 'composer install --no-interaction --prefer-dist --no-progress' : null,
    build: manifest?.scripts?.build ? 'composer run-script build' : null,
    test: manifest?.scripts?.test ? 'composer run-script test' : null,
    testFrom: manifest?.scripts?.test ? 'composer.json 的 test 脚本' : null,
    start, startFrom: entry || (start ? 'composer.json 的 start 脚本' : null), entry, notes,
  };
}

// 清单可能指向本地 gem、Composer path 包或构建脚本。先复制完整项目再安装依赖。
function render({ plan, meta, lines, run, jsonCmd, systemSteps, family }, php) {
  const base = plan.value('baseImage');
  const install = plan.value('installCommand');
  const build = plan.value('buildCommand');
  const start = plan.value('startCommand');
  const port = plan.value('port') ?? 8080;
  if (!start) throw new Error('缺少启动命令，请用 --start 指定');
  lines.push('FROM ' + base, 'WORKDIR /app', ...systemSteps(plan, family));
  if (php && [install, build, start, plan.value('testCommand')].some((cmd) => /\bcomposer(?:\s|$)/.test(cmd))) {
    lines.push('COPY --from=' + LIBRARY + 'composer:2 /usr/bin/composer /usr/local/bin/composer');
  }
  lines.push('COPY . .');
  if (!php && family === 'alpine' && meta?.nativeGems && !plan.systemEdited && install === meta.install) {
    // 在同一层移除临时依赖，保留已安装的 gem 和项目显式依赖的系统包。
    lines.push(run('apk add --no-cache --virtual .tc-ruby-build build-base linux-headers yaml-dev zlib-dev && '
      + install + ' && apk del .tc-ruby-build'));
  } else if (install) lines.push(run(install));
  // Rails loads TZInfo at boot. Keep zoneinfo after removing the build-only toolchain.
  if (!php && family === 'alpine' && meta?.needsZoneinfo && !plan.systemEdited) {
    lines.push('RUN apk add --no-cache tzdata');
  }
  if (build) lines.push(run(build));
  lines.push('ENV PORT=' + port, 'EXPOSE ' + port, jsonCmd(start));
}

export function renderRuby(options) { render(options, false); }
export function renderPhp(options) { render(options, true); }
