import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanSource } from '../skills/docker-build/src/imagebuild/scan.mjs';
import { buildPlan, validatePlan } from '../skills/docker-build/src/imagebuild/plan.mjs';
import { renderDockerfile } from '../skills/docker-build/src/imagebuild/dockerfile.mjs';
import { inspectJava } from '../skills/docker-build/src/imagebuild/java.mjs';
import { mavenModules } from './acceptance/maven-modules.mjs';

const fixture = mavenModules['maven-modules'];
const service = 'services/orders';
const worker = 'services/worker';
const source = 'src/main/java/com/example/shop/server/App.java';
const entry = 'package com.example.shop.server; public class App { public static void main(String[] args) {} }';

async function project(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tc-reactor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  return dir;
}

test('Maven 多入口不猜服务，选择嵌套模块后从根目录构建并测试共享依赖', async (t) => {
  const dir = await project(t, fixture.files);
  const scan = await scanSource(dir);
  assert.deepEqual(scan.services, ['.']);
  assert.deepEqual(scan.modules, [service, worker]);
  assert.equal(scan.module, null);
  assert.equal(scan.templateMeta.start, null);
  assert.ok(validatePlan(buildPlan({ scan, overrides: { startCommand: 'java -jar other.jar' } }))
    .some((msg) => msg.includes('--module')));
  const selected = await scanSource(dir, { module: service });
  const plan = buildPlan({ scan: selected, overrides: { port: 8181 } });
  assert.deepEqual(validatePlan(plan), []);
  assert.equal(plan.module, service);
  assert.equal(plan.stackRoot, '');
  assert.equal(plan.hasDockerfile, false);
  assert.equal(plan.value('healthPath'), '/health');
  assert.equal(plan.value('testCommand'), 'mvn -B -ntp -pl services/orders -am test');
  assert.equal(plan.testStage, 'build');
  assert.equal(plan.value('buildCommand'), 'mvn -B -ntp -pl services/orders -am -DskipTests package');
  assert.equal(plan.value('startCommand'), 'java -jar app.jar');
  assert.equal(plan.templateMeta.entry, 'services/orders/src/main/java/demo/OrdersApi.java');
  const text = renderDockerfile(plan);
  assert.match(text, /COPY \. \.([\s\S]+)services\/orders\/target\/\*\.jar/);
  assert.doesNotMatch(text, /services\/worker|shared\/target/);
  assert.match(text, /ENV SERVER_PORT=8181/);
  const privateBuild = renderDockerfile(plan, { secretIds: ['maven-settings'] });
  const mounts = privateBuild.split('\n').filter((line) => line.includes('type=secret'));
  assert.equal(mounts.length, 1);
  assert.match(mounts[0], /id=maven-settings,target=\/root\/\.m2\/settings.xml,required=true .*mvn .* -pl services\/orders -am/);
  assert.match(text, /CMD \["java","-jar","app.jar"\]/);
  const alternate = buildPlan({ scan: await scanSource(dir, { module: worker }) });
  assert.equal(alternate.value('healthPath'), null);
  assert.equal(alternate.value('testCommand'), null);
  assert.match(alternate.value('startCommand'), /demo\.Worker$/);
  assert.match(renderDockerfile(alternate), /cd services\/worker/);
});

test('Maven 单入口自动选择，保留根 wrapper、父 POM 的 JDK 版本和普通类路径', async (t) => {
  const dir = await project(t, {
    'mvnw': '#!/bin/sh\nexit 17\n',
    'pom.xml': '<project><packaging>pom</packaging><properties><java.version>17</java.version></properties>' +
      '<modules><module>./apps/backend/</module><module>library</module></modules>' +
      '<profiles><profile><modules><module>inactive</module></modules></profile></profiles>' +
      '<!-- <modules><module>ignored</module></modules> --></project>',
    'apps/backend/pom.xml': '<project><parent><relativePath>../../pom.xml</relativePath></parent>' +
      '<packaging> jar </packaging><build><pluginManagement><plugins><plugin>' +
      '<artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></pluginManagement></build></project>',
    ['apps/backend/' + source]: entry,
    'apps/backend/src/test/java/Test.java': 'class Test {}',
    'library/pom.xml': '<project/>',
    'extra/pom.xml': '<project/>',
    ['extra/' + source]: entry,
  });
  const meta = await inspectJava(dir);
  assert.equal(meta.module, 'apps/backend');
  assert.deepEqual(meta.modules, ['apps/backend']);
  assert.equal(meta.mainClass, 'com.example.shop.server.App');
  assert.equal(meta.versionHint, 17);
  assert.equal(meta.boot, false);
  assert.match(meta.baseImage, /temurin:17-jdk$/);
  assert.equal(meta.test, 'sh ./mvnw -B -ntp -pl apps/backend -am test');
  assert.match(meta.build, /-pl apps\/backend -am .* dependency:copy-dependencies/);
  assert.match(meta.start, /target\/dependency\/\*/);
  await assert.rejects(inspectJava(dir, {}, [], { module: 'extra' }), /--module/);
});

test('没有 Boot 生命周期绑定时只对目标模块执行 repackage', async (t) => {
  const files = { ...fixture.files, 'pom.xml': fixture.files['pom.xml'].replace('spring-boot-starter-parent', 'ordinary-parent') };
  const meta = await inspectJava(await project(t, files), {}, [], { module: service });
  assert.match(meta.build, /-pl services\/orders -am -DskipTests install && mvn -B -ntp -pl services\/orders -DskipTests package spring-boot:repackage$/);
});

test('拒绝伪造 Maven 模块、选择器、共享库、无聚合根和不安全的 POM 路径', async (t) => {
  const dir = await project(t, fixture.files);
  for (const module of ['', true, '..', 'shared', 'services', 'services/not-found', 'services/orders,shared',
    'services/../shared', '-rf', 'worker; false', '/tmp', 'services/$(id)', 'services\\orders']) {
    await assert.rejects(inspectJava(dir, {}, [], { module }), /--module/);
  }
  await assert.rejects(inspectJava(path.join(dir, service), {}, [], { module: service }), /--module/);
  await assert.rejects(inspectJava(dir, {}, ['shared'], { module: service }), /shared\/pom.xml/);
  const invalid = await project(t, { 'pom.xml': '<project><packaging>pom</packaging><modules><module>../other</module></modules></project>' });
  await assert.rejects(inspectJava(invalid), /路径无效/);
});

test('Maven 不跟随模块目录软链接', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await project(t, {
    'root/pom.xml': '<project><packaging>pom</packaging><modules><module>app</module></modules></project>',
    'outside/pom.xml': '<project/>',
    ['outside/' + source]: entry,
  });
  await symlink('../outside', path.join(dir, 'root/app'));
  await assert.rejects(inspectJava(path.join(dir, 'root')), /app\/pom.xml/);
});

test('Maven 目标无测试时仍会运行上游共享模块的测试，忽略无关的 worker', async (t) => {
  const files = { ...fixture.files };
  delete files['services/orders/src/test/java/demo/OrdersApiTest.java'];
  const scan = async () => inspectJava(await project(t, files), {}, [], { module: service });
  const upstream = await scan();
  assert.equal(upstream.test, 'mvn -B -ntp -pl services/orders -am test');
  assert.ok(upstream.notes.some((s) => s.includes('shared') && s.includes('-am')));
  delete files['shared/src/test/java/demo/PricingTest.java'];
  files['services/worker/src/test/java/demo/WorkerTest.java'] = 'class WorkerTest {}';
  assert.equal((await scan()).test, null);
});

test('Maven 仅按确定且唯一的本地依赖坐标推断传递测试', async (t) => {
  const coordinates = (id) => '<groupId>demo</groupId><artifactId>' + id + '</artifactId><version>1.0.0</version>';
  const dependency = (id) => '<dependencies><dependency>' + coordinates(id) + '</dependency></dependencies>';
  const files = {
    'pom.xml': '<project><packaging>pom</packaging><modules><module>api</module><module>core</module>' +
      '<module>base</module></modules></project>',
    'api/pom.xml': '<project>' + coordinates('api') + dependency('core') + '</project>',
    ['api/' + source]: entry,
    'core/pom.xml': '<project>' + coordinates('core') + dependency('base').replace('1.0.0', '${project.version}') + '</project>',
    'base/pom.xml': '<project>' + coordinates('base') + '</project>',
    'base/src/test/java/PriceTest.java': 'class PriceTest {}',
  };
  const dir = await project(t, files);
  assert.equal((await inspectJava(dir)).test, 'mvn -B -ntp -pl api -am test');
  for (const indirect of [
    dependency('base').replace('1.0.0', '${release}'),
    dependency('base').replace('1.0.0', '2.0.0'),
    dependency('base').replace('demo', 'external'),
    '<dependencyManagement>' + dependency('base') + '</dependencyManagement>',
    '<build><plugins><plugin>' + dependency('base') + '</plugin></plugins></build>',
    '<profiles><profile>' + dependency('base') + '</profile></profiles>',
    dependency('api'),
  ]) {
    await writeFile(path.join(dir, 'core/pom.xml'), '<project>' + coordinates('core') + indirect + '</project>');
    assert.equal((await inspectJava(dir)).test, null, indirect);
  }
});
