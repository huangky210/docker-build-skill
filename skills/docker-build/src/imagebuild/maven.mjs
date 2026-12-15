import path from 'node:path';

// Maven 3 聚合项目。只接受源码盘点中的常规 POM 和显式声明的子目录。
// module 会参与 -pl 和产物目录的 shell 命令，禁止路径回退、选项、选择器和表达式。
function modulePath(value) {
  if (typeof value !== 'string') throw new Error('--module 必须是相对目录');
  const dir = value.replace(/^\.\//, '').replace(/\/$/, '');
  if (!dir.split('/').every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part))) {
    throw new Error('Maven 模块路径无效，请使用 --module 指定已声明的相对目录');
  }
  return dir;
}

// 排除注释、按 profile 激活的模块及插件配置中的同名 XML 元素。
// 不解析实体、外部 XML、父仓库或执行 Maven 来求有效 POM。
export function pomText(xml) {
  return xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<profiles\b[^>]*>[\s\S]*?<\/profiles>/g, '');
}

function project(xml) {
  return xml.replace(/<(build|reporting|configuration|properties)\b[^>]*>[\s\S]*?<\/\1>/g, '');
}

export function mavenChildren(xml) {
  const modules = /<modules\s*>([\s\S]*?)<\/modules>/.exec(project(xml))?.[1] || '';
  return [...modules.matchAll(/<module\s*>([\s\S]*?)<\/module>/g)].map((m) => modulePath(m[1].trim()));
}

function packaging(xml) {
  return /<packaging>\s*([^<]+)<\/packaging>/.exec(project(xml))?.[1].trim() || 'jar';
}

// 聚合关系与父 POM 继承关系可以不同。只沿已盘点的本地父 POM 推断
// JDK 和插件绑定，relativePath 绝不用于读取磁盘上的其他文件。
function inheritedManifest(dir, poms) {
  const visited = new Set();
  const manifests = [];
  while (poms.has(dir)) {
    if (visited.has(dir)) throw new Error('Maven 父 POM 继承出现循环');
    visited.add(dir);
    const pom = poms.get(dir);
    manifests.push(pom);
    const parent = /<parent>([\s\S]*?)<\/parent>/.exec(pom)?.[1];
    if (!dir || !parent || /<relativePath\s*\/>/.test(parent)) break;
    const relative = /<relativePath>([^<]*)<\/relativePath>/.exec(parent)?.[1].trim() ?? '../pom.xml';
    if (!relative) break;
    const location = path.posix.join(dir, relative);
    const ancestor = location.endsWith('/pom.xml') || location === 'pom.xml' ? path.posix.dirname(location) : location;
    dir = ancestor === '.' ? '' : ancestor;
  }
  return manifests.join('\n');
}

// 仅按确定的 groupId:artifactId:version 追踪本地 jar。管理清单不等于依赖，
// 跳过版本范围、未解析的属性、插件依赖和有歧义的坐标，以免误报已找到测试。
function staticCoordinates(xml) {
  const direct = project(xml).replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/g, '');
  const parent = /<parent>([\s\S]*?)<\/parent>/.exec(direct)?.[1] || '';
  const deps = /<dependencies>([\s\S]*?)<\/dependencies>/.exec(direct)?.[1] || '';
  const own = direct.replace(/<(parent|dependencies)>[\s\S]*?<\/\1>/g, '');
  const group = (s) => /<groupId>([^<]+)<\/groupId>/.exec(s)?.[1].trim();
  const artifact = (s) => /<artifactId>([^<]+)<\/artifactId>/.exec(s)?.[1].trim();
  const version = (s) => /<version>([^<]+)<\/version>/.exec(s)?.[1].trim();
  const groupId = group(own) || group(parent);
  const release = version(own) || version(parent);
  const key = (...parts) => parts.every((v) => v && /^[\w.-]+$/.test(v)) ? parts.join(':') : null;
  const dependencies = [];
  for (const [, raw] of deps.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const dep = raw.replace(/<exclusions>[\s\S]*?<\/exclusions>/g, '');
    const type = /<type>([^<]+)<\/type>/.exec(dep)?.[1].trim() || 'jar';
    if (type !== 'jar' || /<classifier>|<scope>\s*(?:system|import)\s*</.test(dep)) continue;
    const groupRef = group(dep);
    const versionRef = version(dep);
    const id = key(groupRef === '${project.groupId}' ? groupId : groupRef, artifact(dep),
      versionRef === '${project.version}' ? release : versionRef);
    if (id) dependencies.push(id);
  }
  return { id: key(groupId, artifact(own), release), dependencies };
}

function upstreamTest(module, jars) {
  const index = new Map();
  const graph = new Map();
  for (const [dir, jar] of jars) {
    const { id, dependencies } = staticCoordinates(jar.xml);
    if (id) index.set(id, index.has(id) ? null : dir);
    graph.set(dir, dependencies);
  }
  const reachable = new Set([module]);
  for (const dir of reachable) {
    for (const id of graph.get(dir)) {
      const dependency = index.get(id);
      if (!dependency) continue;
      if (jars.get(dependency).hasTests) return dependency;
      reachable.add(dependency);
    }
  }
  return null;
}

export async function inspectReactor({ manifest, requested, read, inspect, notes, truncated }) {
  const want = requested === undefined ? null : modulePath(requested);
  const candidates = new Map();
  const jars = new Map();
  const poms = new Map([['', manifest]]);

  async function visit(parent, xml) {
    for (const name of mavenChildren(xml)) {
      const dir = parent ? parent + '/' + name : name;
      if (poms.has(dir)) throw new Error('Maven 模块重复声明：' + dir);
      const child = pomText(await read(dir + '/pom.xml'));
      if (!child.trim()) throw new Error('Maven 模块缺少可读取的常规文件：' + dir + '/pom.xml');
      poms.set(dir, child);
      const kind = packaging(child);
      if (kind === 'pom') {
        await visit(dir, child);
        continue;
      }
      if (kind !== 'jar') continue;
      const entry = await inspect(dir, child);
      jars.set(dir, { xml: child, hasTests: entry.hasTests });
      if (entry.selected) candidates.set(dir, { ...entry, manifest: child });
    }
  }
  if (packaging(manifest) === 'pom') await visit('', manifest);
  if (poms.size === 1) {
    if (want) throw new Error('--module 仅适用于 Maven 多模块聚合项目');
    return null;
  }
  const modules = [...candidates.keys()].sort();
  if (truncated) throw new Error('Maven 项目文件盘点不完整，无法安全选择 --module');
  if (want && !candidates.has(want)) {
    throw new Error('--module 必须选择已声明且具有唯一 Java 入口的模块。可选目录：' + (modules.join('、') || '无'));
  }
  const module = want || (modules.length === 1 ? modules[0] : null);
  if (!module) {
    notes.push(modules.length
      ? '发现多个可执行 Maven 模块，请用 --module 选择：' + modules.join('、')
      : '未发现已声明且具有唯一 Java 入口的 Maven 模块，请核对各模块的 pom.xml 与主类。');
  } else {
    notes.push('从聚合根构建 Maven 模块 ' + module + ' 和上游依赖，仅提取目标模块的运行产物。');
  }
  const selected = candidates.get(module);
  const upstream = module && !selected.hasTests ? upstreamTest(module, jars) : null;
  if (upstream) notes.push('检测到上游模块 ' + upstream + ' 的 Java 测试，将通过 -am 一并执行。');
  return { module, modules, ...selected, hasTests: Boolean(selected?.hasTests || upstream), combined: inheritedManifest(module, poms) };
}
