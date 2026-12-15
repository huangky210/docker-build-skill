// 只读扫描 Java 源码与构建清单。宿主机不执行项目脚本、编译器或构建工具。
import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { inventory } from './analyze.mjs';
import { inspectReactor, pomText } from './maven.mjs';

const library = 'public.ecr.aws/docker/library/';
const javaName = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;
const mainSignature = /\b(?:public\s+(?:final\s+)?static|static\s+(?:final\s+)?public)\s+(?:final\s+)?void\s+main\s*\(\s*(?:final\s+)?(?:java\s*\.\s*lang\s*\.\s*)?String\s*(?:(?:\[\s*\]|\.\.\.)\s*\w+|\w+\s*\[\s*\])\s*\)/g;

// 忽略字符串、注释和内层类。即使一个文件里声明了多个顶层类也按实际类名启动。
function mainClasses(source) {
  const code = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
  const pkg = /\bpackage\s+([^;]+);/.exec(code)?.[1].replace(/\s+/g, '');
  if (pkg && !javaName.test(pkg)) return [];
  const mains = [];
  let depth = 0;
  let type;
  const tokens = new RegExp(/\b(?:class|record|enum|interface)\s+([\w$]+)|[{}]|/.source + mainSignature.source, 'g');
  for (const [token, name] of code.matchAll(tokens)) {
    if (token === '{') depth++;
    else if (token === '}') { if (--depth === 0) type = null; }
    else if (name && depth === 0) type = name;
    else if (!name && depth === 1 && type && javaName.test(type)) mains.push(pkg ? pkg + '.' + type : type);
  }
  return mains;
}

function javaVersion(manifest, versionFile, notes) {
  const detected = /<(?:maven\.compiler\.release|maven\.compiler\.target|java\.version|maven\.compiler\.source|release)>\s*(?:1\.)?(\d+)\s*</.exec(manifest)
    || /(?:JavaLanguageVersion\.of\(\s*|(?:source|target)Compatibility\s*=?\s*(?:JavaVersion\.VERSION_)?["']?(?:1[._])?)(\d+)\b/.exec(manifest)
    || /^(?:1\.)?(\d+)(?:[.\s]|$)/.exec(versionFile.trim());
  const major = Number(detected?.[1] || 21);
  const supported = [8, 11, 17, 21, 25];
  const version = supported.find((n) => n >= major) || 25;
  if (major !== version) notes.push('项目声明 Java ' + major + '，暂选 JDK ' + version + '。请核对工具链并按需用 --base 覆盖。');
  return version;
}

// 只接受一个包含 Spring Boot 布局的归档，避免把普通 jar、源码包或测试包当成应用。
function bootArchive(folder) {
  return [
    'set -eu', 'app=""', 'for file in ' + folder + '/*.jar; do',
    '  [ -f "$file" ] && [ ! -L "$file" ] || continue',
    '  jar tf "$file" | grep -q "^BOOT-INF/classes/" || continue',
    '  [ -z "$app" ] || { echo "Multiple Spring Boot jars" >&2; exit 1; }',
    '  app="$file"', 'done',
    '[ -n "$app" ] || { echo "No executable Spring Boot jar" >&2; exit 1; }',
    'cp "$app" /out/app.jar',
  ].join('\n');
}

// 只收集运行所需的目录。源文件、测试类以及 Maven/Gradle 缓存留在构建阶段。
function collectOutput(meta, customBuild, start) {
  const customStart = start !== meta.start;
  const paths = meta.manager === 'maven' ? 'target/classes target/dependency'
    : meta.manager === 'gradle' ? 'build/classes/java/main build/resources/main build/dependency'
      : 'classes';
  if (meta.boot && (!customStart || /(?:^|\s)(?:\.\/|\/app\/)?app\.jar(?:\s|$)/.test(start))) {
    const normalize = bootArchive(meta.module ? meta.module + '/target' : meta.manager === 'maven' ? 'target' : 'build/libs');
    return customBuild ? 'if [ ! -f /out/app.jar ]; then\n' + normalize + '\nfi' : normalize;
  }
  if (!customBuild && !customStart && meta.manager === 'javac') return 'cp -R classes /out/';
  return [
    'set -eu',
    'if [ -z "$(ls -A /out)" ]; then',
    ...(meta.module ? ['  cd ' + meta.module] : []),
    '  for file in ' + paths + (customStart ? ' *.jar *.class target/*.jar build/libs/*.jar dist/*.jar' : '') + '; do',
    '    [ -e "$file" ] && [ ! -L "$file" ] || continue',
    '    mkdir -p "/out/$(dirname "$file")"',
    '    cp -R "$file" "/out/$file"',
    '  done',
    'fi',
    '[ -n "$(ls -A /out)" ] || { echo "No Java output. Use --compile to stage runtime files in /out" >&2; exit 1; }',
  ].join('\n');
}

function springPort(config) {
  const raw = /^(?:server\.port\s*[:=]|server:\s*\n[ \t]+port:)\s*(?:\$\{[\w.]+:)?(\d{1,5})\}?\s*(?:#.*)?$/m.exec(config)?.[1];
  const port = Number(raw);
  return port > 0 && port <= 65535 ? port : null;
}

async function javaSources(dir, excludeDirs) {
  const { files, truncated } = await inventory(dir, { excludeDirs });
  const names = new Set(files.map((file) => path.relative(dir, file).split(path.sep).join('/')));
  // 清单、脚本和源码只能来自盘点中的常规文件，不跟随指向项目外的符号链接。
  const regular = async (name) => names.has(name) && (await lstat(path.join(dir, name))).isFile();
  const read = async (name) => await regular(name) ? readFile(path.join(dir, name), 'utf8') : '';
  return { names, regular, read, truncated };
}

async function inspectEntry({ names, read, truncated }, manifest, maven, gradle) {
  const declared = (maven ? /<(?:mainClass|start-class)>\s*([^<]+)</
    : /\b(?:mainClass(?:Name)?)(?:\.set)?\s*(?:=|\()?\s*["']([^"']+)["']/).exec(manifest)?.[1].trim();
  const entries = [];
  let hasTests = false;
  for (const file of names) {
    if (!file.endsWith('.java')) continue;
    if (file.startsWith('src/test/java/')) hasTests = true;
    if (/^(?:src\/test\/|tests?\/)/.test(file)) continue;
    if ((maven || gradle) && !file.startsWith('src/main/java/')) continue;
    for (const name of mainClasses(await read(file))) entries.push({ name, file });
  }
  let selected = entries.length === 1 ? entries[0] : null;
  if (declared && !/^\$\{[\w.-]+\}$/.test(declared)) selected = entries.find((entry) => entry.name === declared);
  if (truncated || (maven && /<packaging>\s*(?:pom|war)\s*<\/packaging>/.test(manifest))) selected = null;
  return { selected, hasTests };
}

export async function inspectJava(dir, analysis, excludeDirs = [], { module: requested } = {}) {
  const root = await javaSources(dir, excludeDirs);
  const { names, regular, read } = root;
  const maven = await regular('pom.xml');
  const gradleFile = await regular('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle';
  const gradle = !maven && await regular(gradleFile);
  const manager = maven ? 'maven' : gradle ? 'gradle' : 'javac';
  const rootManifest = maven ? pomText(await read('pom.xml'))
    : gradle ? (await read(gradleFile)).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '') : '';
  const notes = [];
  const reactor = await inspectReactor({
    manifest: maven ? rootManifest : '', requested, read, notes, truncated: root.truncated,
    async inspect(module, child) {
      // 以模块为起点重新盘点，保留深层 Java 包路径，仍排除无关服务。
      const prefix = module + '/';
      const excluded = excludeDirs.filter((d) => d.startsWith(prefix)).map((d) => d.slice(prefix.length));
      const files = await javaSources(path.join(dir, module), excluded);
      if (files.truncated) throw new Error('Maven 模块文件盘点不完整：' + module);
      const entry = await inspectEntry(files, child, true, false);
      if (entry.selected) entry.selected.file = prefix + entry.selected.file;
      return { ...entry, read: files.read };
    },
  });
  const { selected, hasTests } = reactor || await inspectEntry(root, rootManifest, maven, gradle);
  const module = reactor?.module;
  const manifest = reactor?.manifest || rootManifest;
  const combined = reactor?.combined || manifest;
  const version = javaVersion(combined, await read('.java-version'), notes);
  const wrapper = maven ? await regular('mvnw') : gradle && await regular('gradlew');
  const temurin = library + 'eclipse-temurin:' + version;
  const baseImage = !wrapper && maven ? library + 'maven:3.9-eclipse-temurin-' + version
    : !wrapper && gradle ? library + 'gradle:' + (version >= 25 ? '9' : '8') + '-jdk' + version : temurin + '-jdk';
  const runtimeImage = temurin + '-jre';
  const boot = maven ? /<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(manifest.replace(/<pluginManagement\b[^>]*>[\s\S]*?<\/pluginManagement>/g, ''))
    : gradle && /(?:\bid\s*\(?\s*|apply\s+plugin:\s*)["']org\.springframework\.boot["']/.test(manifest);
  const spring = boot || /org\.springframework\.boot|spring-boot-starter/.test(manifest);
  if (!selected && !reactor?.modules.length) notes.push('Java 主类缺失、存在多个入口或项目布局不支持自动判断。请核对后指定 --start 和必要的 --compile。');
  if (maven && names.has(gradleFile)) notes.push('同时检测到 Maven 和 Gradle，本次按 pom.xml 构建。');
  const entry = selected?.name;
  let build, classpath, test, init;
  if (maven) {
    const tool = (wrapper ? 'sh ./mvnw' : 'mvn') + ' -B -ntp';
    const mvn = tool + (module ? ' -pl ' + module + ' -am' : '');
    build = mvn + ' -DskipTests package';
    if (boot && !/<goal>\s*repackage\s*<\/goal>|<artifactId>\s*spring-boot-starter-parent\s*<\/artifactId>/.test(combined)) {
      // 不对上游共享库执行 repackage。缺少生命周期绑定时，先安装依赖再只打包应用模块。
      build = module
        ? mvn + ' -DskipTests install && ' + tool + ' -pl ' + module + ' -DskipTests package spring-boot:repackage'
        : build + ' spring-boot:repackage';
    }
    if (!boot && (module || /<dependencies\b/.test(manifest))) build += ' dependency:copy-dependencies -DincludeScope=runtime';
    if (hasTests) test = mvn + ' test';
    classpath = 'target/classes:target/dependency/*';
  } else if (gradle) {
    const tool = (wrapper ? 'sh ./gradlew' : 'gradle') + ' --no-daemon';
    if (boot) build = tool + ' bootJar';
    else {
      // 不修改构建脚本。把运行期依赖复制到固定目录，避免在 JRE 中依赖 Gradle 缓存。
      init = 'allprojects { p -> p.pluginManager.withPlugin("java") { p.tasks.register("tcCopyRuntime", Copy) { from p.configurations.runtimeClasspath; into p.layout.buildDirectory.dir("dependency") } } }';
      build = tool + ' --init-script /tmp/tc.init.gradle build -x test tcCopyRuntime';
    }
    if (hasTests) test = tool + ' test';
    classpath = 'build/classes/java/main:build/resources/main:build/dependency/*';
  } else {
    // 文件名只作为 NUL 分隔的 argv 交给 javac，禁止将源码路径拼进 shell 命令。
    build = "mkdir -p classes && find . -type f -name '*.java' ! -path './src/test/*' ! -path './test/*' ! -path './tests/*' -print0 | xargs -0 javac -encoding UTF-8 -d classes";
    classpath = 'classes';
  }
  const argv = boot ? ['java', '-jar', 'app.jar'] : ['java', '-cp', classpath, entry];
  const start = selected ? argv.map((arg) => arg.includes('*') ? "'" + arg + "'" : arg).join(' ') : null;
  let port = null;
  if (spring) {
    for (const name of ['application.properties', 'application.yml', 'application.yaml']) {
      port = springPort(await (reactor?.read || read)('src/main/resources/' + name));
      if (port) break;
    }
  }
  return {
    ...(reactor && { module, modules: reactor.modules }),
    manager, baseImage, runtimeImage, versionHint: version, versionFrom: 'Java 构建配置或默认 JDK 21',
    entry: selected?.file || null, mainClass: entry || null, build, buildFrom: manager + ' 构建',
    start, startFrom: selected ? 'Java 入口 ' + entry : null,
    test: test || null, testFrom: test ? 'src/test 目录中的 Java 测试' : null,
    port: port || 8080, notes, argv: selected ? argv : null, init, boot, spring,
  };
}

export function renderJava({ plan, meta, lines, run, buildRun = run, jsonCmd, systemSteps, family }) {
  const base = plan.value('baseImage');
  const build = plan.value('buildCommand');
  const start = plan.value('startCommand');
  const port = plan.value('port');
  if (!start) throw new Error('无法确定 Java 入口，请用 --start 指定启动命令');
  const customBuild = build !== meta.build;
  const customStart = start !== meta.start;
  lines.push('FROM ' + base + ' AS build');
  if (meta.manager === 'gradle' && base === meta.baseImage && base.includes('/gradle:')) {
    lines.push('USER root', 'ENV GRADLE_USER_HOME=/root/.gradle');
  }
  lines.push('WORKDIR /app', ...systemSteps(plan, family), 'COPY . .', 'RUN mkdir -p /out');
  if (plan.value('installCommand')) lines.push(run(plan.value('installCommand')));
  if (meta.init && !customBuild) lines.push(run("printf '%s\\n' '" + meta.init + "' > /tmp/tc.init.gradle"));
  if (build) lines.push(buildRun(build));
  lines.push(run(collectOutput(meta, customBuild, start)));
  // 自定义 JDK 可能与推断的 JRE 版本不匹配，使用同一基底确保字节码兼容性。
  const runtime = base === meta.baseImage ? meta.runtimeImage : base;
  lines.push('', 'FROM ' + runtime, 'WORKDIR /app', ...systemSteps(plan, runtime === meta.runtimeImage ? 'debian' : family));
  lines.push('COPY --from=build /out/ ./');
  if (meta.spring) lines.push('ENV SERVER_PORT=' + port);
  lines.push('ENV PORT=' + port, 'EXPOSE ' + port, customStart ? jsonCmd(start) : 'CMD ' + JSON.stringify(meta.argv));
}
