import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectJava, renderJava } from '../skills/docker-build/src/imagebuild/java.mjs';
import { javaFrameworks } from './acceptance/java-frameworks.mjs';

const main = 'public class Main { public static void main(String[] args) {} }';
const app = 'package com.example;\n' + main;
const source = 'src/main/java/com/example/Main.java';

async function project(t, files) {
  const root = await mkdtemp(path.join(tmpdir(), 'tc-java-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return root;
}

function render(meta, overrides = {}) {
  const values = { baseImage: meta.baseImage, buildCommand: meta.build, startCommand: meta.start, port: meta.port, ...overrides };
  const lines = [];
  renderJava({
    lines, meta, plan: { value: (key) => values[key] }, family: 'debian',
    systemSteps: () => [], run: (command) => 'RUN ' + command, jsonCmd: (command) => 'CMD ' + JSON.stringify(command),
  });
  return lines.join('\n');
}

test('单个 Java 入口用 JDK 编译，运行层只带 classes 和 JRE，构建阶段保留测试源码', async (t) => {
  const dir = await project(t, {
    'Main.java': main,
    'tests/Example.java': main,
    'lib/odd folder/$(ignored).java': 'class Helper {}',
  });
  const meta = await inspectJava(dir);
  assert.equal(meta.start, 'java -cp classes Main');
  assert.equal(meta.port, 8080);
  assert.equal(meta.test, null);
  const text = render(meta);
  assert.match(text, /eclipse-temurin:21-jdk AS build\nWORKDIR \/app\nCOPY \. \./);
  assert.match(text, /-print0 \| xargs -0 javac .* -d classes/);
  assert.doesNotMatch(text, /\$\(ignored\)/);
  assert.match(text, /RUN cp -R classes \/out\/[\s\S]*eclipse-temurin:21-jre\nWORKDIR \/app\nCOPY --from=build \/out\/ \.\//);
  assert.match(text, /ENV PORT=8080\nEXPOSE 8080\nCMD \["java","-cp","classes","Main"\]/);
});

test('Java 排除其他服务、注释、文本块、内层类和虚假入口，按包名与实际类名启动', async (t) => {
  const dir = await project(t, {
    'Main.java': [
      'package example.api;',
      '// ' + main,
      '/* ' + main + ' */',
      'class Container { String s = """\n' + main + '\n"""; ' + main + ' }',
      'class Server { static public void main(final java.lang.String... argv) {} }',
    ].join('\n'),
    'other/Main.java': main,
  });
  assert.equal((await inspectJava(dir)).start, null);
  const meta = await inspectJava(dir, {}, ['other']);
  assert.equal(meta.mainClass, 'example.api.Server');
  assert.equal(meta.start, 'java -cp classes example.api.Server');
});

test('缺入口、多个入口、无效 mainClass 和聚合 POM 均要求补充启动命令', async (t) => {
  for (const files of [
    { 'Main.java': 'class Main { void main(String[] args) {} }' },
    { 'Main.java': main, 'Other.java': main.replace('Main', 'Other') },
    { 'pom.xml': '<project><mainClass>com.example.Main; bad</mainClass></project>', [source]: app },
    { 'pom.xml': '<project><packaging>pom</packaging></project>', [source]: app },
  ]) {
    const meta = await inspectJava(await project(t, files));
    assert.equal(meta.start, null);
    assert.ok(meta.notes.some((note) => note.includes('--start')));
  }
});

test('Maven 根据 release 选 JDK，复制运行时依赖，测试在 build 阶段使用 Maven', async (t) => {
  const meta = await inspectJava(await project(t, {
    'pom.xml': '<project><properties><maven.compiler.release>17</maven.compiler.release></properties><dependencies></dependencies></project>',
    [source]: app, 'src/test/java/SmokeTest.java': main,
  }));
  assert.match(meta.baseImage, /maven:3\.9-eclipse-temurin-17$/);
  assert.match(meta.runtimeImage, /eclipse-temurin:17-jre$/);
  assert.match(meta.build, /^mvn .* -DskipTests package dependency:copy-dependencies -DincludeScope=runtime/);
  assert.match(meta.test, /^mvn .* test$/);
  assert.equal(meta.start, "java -cp 'target/classes:target/dependency/*' com.example.Main");
  assert.match(render(meta), /for file in target\/classes target\/dependency;[\s\S]*COPY --from=build \/out\/ \.\//);
});

test('Maven Wrapper 与 Spring Boot 按声明的主类和端口构建，拒绝不唯一的可执行 jar', async (t) => {
  const meta = await inspectJava(await project(t, {
    'mvnw': '#!/bin/sh\nexit 77\n',
    'pom.xml': [
      '<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent>',
      '<properties><java.version>17</java.version></properties>',
      '<build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId>',
      '<configuration><mainClass>com.example.Main</mainClass></configuration>',
      '</plugin></plugins></build></project>',
    ].join('\n'),
    [source]: app, 'src/main/java/Other.java': main.replace('Main', 'Other'),
    'src/main/resources/application.properties': 'server.port=8187\n',
  }));
  assert.match(meta.baseImage, /eclipse-temurin:17-jdk$/);
  assert.match(meta.build, /^sh \.\/mvnw .* package$/);
  assert.equal(meta.port, 8187);
  assert.equal(meta.start, 'java -jar app.jar');
  const text = render(meta, { port: 9001 });
  assert.match(text, /target\/\*\.jar[\s\S]*BOOT-INF\/classes\/[\s\S]*Multiple Spring Boot jars/);
  assert.match(text, /cp "\$app" \/out\/app\.jar[\s\S]*COPY --from=build \/out\/ \.\/\nENV SERVER_PORT=9001\nENV PORT=9001\nEXPOSE 9001/);
  const extra = render(meta, { startCommand: 'java -jar app.jar --debug' });
  assert.match(extra, /cp "\$app" \/out\/app\.jar[\s\S]*CMD "java -jar app\.jar --debug"/);
});

test('Gradle Kotlin DSL 和 wrapper 使用 bootJar，测试命令与构建命令用同一个 wrapper', async (t) => {
  const meta = await inspectJava(await project(t, {
    'build.gradle.kts': 'plugins { java; id("org.springframework.boot") version "3.3.0" }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }',
    'gradlew': '#!/bin/sh\nexit 77\n',
    [source]: app, 'src/test/java/UnitTest.java': 'class UnitTest {}',
    'src/main/resources/application.yml': 'server:\n  port: 8123\n',
  }));
  assert.match(meta.baseImage, /eclipse-temurin:17-jdk$/);
  assert.equal(meta.port, 8123);
  assert.equal(meta.build, 'sh ./gradlew --no-daemon bootJar');
  assert.equal(meta.test, 'sh ./gradlew --no-daemon test');
  assert.equal(meta.start, 'java -jar app.jar');
  assert.match(render(meta), /for file in build\/libs\/\*\.jar/);
});

test('Gradle 普通项目传递运行时类路径，显式覆盖命令不强加 Gradle 辅助脚本', async (t) => {
  const meta = await inspectJava(await project(t, {
    'build.gradle': 'plugins { id "application" }\nsourceCompatibility = JavaVersion.VERSION_17\napplication { mainClass = "com.example.Main" }',
    [source]: app, 'src/main/java/Other.java': main.replace('Main', 'Other'),
  }));
  assert.match(meta.baseImage, /gradle:8-jdk17$/);
  assert.match(meta.build, /^gradle --no-daemon .*build -x test tcCopyRuntime$/);
  assert.match(meta.start, /build\/dependency\/\*' com\.example\.Main/);
  assert.match(render(meta), /from p\.configurations\.runtimeClasspath/);
  const text = render(meta, {
    baseImage: 'custom-jdk:21', installCommand: './prepare', buildCommand: './compile', startCommand: 'java -jar dist/out.jar',
  });
  assert.match(text, /FROM custom-jdk:21 AS build[\s\S]*RUN \.\/prepare\nRUN \.\/compile/);
  assert.match(text, /FROM custom-jdk:21\nWORKDIR \/app\nCOPY --from=build \/out\/ \.\//);
  assert.match(text, /CMD "java -jar dist\/out\.jar"/);
  assert.doesNotMatch(text, /tcCopyRuntime|tc\.init\.gradle/);
});

test('入口和项目清单不能通过符号链接跳出构建根', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await project(t, { 'outside.java': main, 'outside.xml': '<project/>', 'app/Readme': '' });
  await symlink('../outside.java', path.join(dir, 'app/Main.java'));
  await symlink('../outside.xml', path.join(dir, 'app/pom.xml'));
  const meta = await inspectJava(path.join(dir, 'app'));
  assert.equal(meta.manager, 'javac');
  assert.equal(meta.start, null);
});

test('Gradle 与 Spring Boot 验收源码只指定端口，自动选择 Java 21、测试命令与运行入口', async (t) => {
  for (const [name, fixture] of Object.entries(javaFrameworks)) {
    assert.deepEqual(fixture.args, ['--port', '8181']);
    assert.ok(!Object.keys(fixture.files).some((file) => /(^|\/)Dockerfile$/i.test(file)));
    const meta = await inspectJava(await project(t, fixture.files));
    const text = render(meta, { port: fixture.port });
    assert.match(text, /eclipse-temurin:21-jre[\s\S]+ENV PORT=8181\nEXPOSE 8181/);
    if (name === 'gradle') {
      assert.match(meta.baseImage, /gradle:8-jdk21$/);
      assert.equal(meta.test, 'gradle --no-daemon test');
      assert.match(meta.start, /demo\.OrderServer$/);
    } else {
      assert.equal(name, 'spring-boot');
      assert.match(meta.baseImage, /maven:3\.9-eclipse-temurin-21$/);
      assert.equal(meta.test, 'mvn -B -ntp test');
      assert.equal(meta.start, 'java -jar app.jar');
      assert.match(text, /BOOT-INF\/classes\/[\s\S]+ENV SERVER_PORT=8181/);
    }
  }
});
