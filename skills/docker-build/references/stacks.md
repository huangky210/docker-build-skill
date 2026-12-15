# 各技术栈的 Dockerfile 与构建上下文

先运行 `tc build <路径> --dry-run --json`，检查 `services`、`stackRoot`、`stack` 和 `hasDockerfile`。如果检测到多个服务，先按候选目录选择一个。根目录用 `--service .`。

```sh
tc build ./repo --service services/api --dry-run --json
tc build ./repo --service services/api --yes --port 9018 --health /health
```

工具以选中目录为构建根。单一子服务会自动选中。自动生成 Dockerfile 时，扫描和复制都会排除其他独立服务。对 Maven 聚合工程和 npm workspaces，直接传共同根并选择模块。其他布局需要跨目录复制时，请核对构建根与上下文。

| 构建根的内容 | 采用的方式 |
| --- | --- |
| 已有 `Dockerfile` | 原样构建，保留该目录内的跨服务 `COPY` 输入 |
| 无 Dockerfile，识别到 Node.js、Python、Go、静态站点、Java、Ruby、PHP、Rust 或 .NET | 在临时目录中生成对应模板。检查 `blockers` 和 `notes`，补齐无法推断的命令 |
| 无 Dockerfile 且无法识别技术栈 | 提供 `--base` 和 `--start`，按需补全 `--install`、`--compile`，或在源码目录提供 Dockerfile |

## 选择测试命令

冒烟和导出使用最终运行镜像。检测到测试命令或指定 `--test` 时，工具会启动独立容器，通过 `sh -c` 执行命令。确认报告里的 `test.stage`、`command` 和 `code`。

| 构建方式 | 测试在哪里执行 |
| --- | --- |
| 自动 Go、Java、Rust、.NET 模板 | `build`。使用相同构建上下文和平台，以 `--target build` 准备带编译器、依赖和测试源码的临时镜像 |
| 自动 Node.js、Python、Ruby、PHP、静态站点模板 | `runtime`。运行镜像需要包含测试命令及其依赖 |
| 项目自有 Dockerfile | `runtime`。即使项目文件里有名为 `build` 的阶段，也使用最终镜像 |

## 项目自带 Dockerfile

- 以最终阶段的 `FROM`、`ENTRYPOINT`、`CMD`、`EXPOSE` 和 `HEALTHCHECK` 推断运行配置。用 `FROM <阶段名>` 继承的设置会保留，独立编译阶段的端口不会带入运行阶段。扫描器无法读出远端基础镜像内置的启动命令。
- `--base`、`--install`、`--compile`、`--start`、`--system-packages` 和 `--python-packages` 不修改项目的 Dockerfile。检查计划中的 `ignoredOverrides` 和 `notes`。
- `--port` 指定容器内实际监听的端口，`--health` 指定 HTTP 探活路径。它们不会改写项目启动脚本。使用 `--health none` 时只做 TCP 探活。
- 测试默认在运行镜像中通过 `sh -c` 执行。采用 scratch 或 distroless 的自有镜像通常没有 shell，运行镜像也可能缺少测试源码或编译器。请单独安排构建阶段测试，核对报告中的实际测试结果。

## Node.js

基础镜像按 `engines.node` 推断主版本，默认 `node:22-alpine`。仅检测到 apt 系统包时改用 `node:<主版本>-bookworm`。优先识别 `package.json` 中的 `packageManager`，其次检查锁文件，兜底选 npm。

| 包管理器 | 有匹配锁文件时 | 没有锁文件时 |
| --- | --- | --- |
| npm | `package-lock.json` 或 `npm-shrinkwrap.json` 用 `npm ci` | `npm install` |
| pnpm | `pnpm-lock.yaml` 用 `pnpm install --frozen-lockfile` | `pnpm install` |
| Yarn | `yarn.lock` 默认用 `--frozen-lockfile`，识别到现代 Yarn 时用 `--immutable` | `yarn install` |

1. `deps` 阶段安装依赖。普通 npm 项目先复制清单和锁文件以便复用缓存。工作区、本地依赖、安装脚本、`.npmrc`、`binding.gyp`、自定义安装命令及 pnpm/Yarn 项目会先复制源码。
2. 运行阶段接收 `node_modules` 或整个 `/app`。复制整个目录可保留工作区链接、Yarn PnP 文件和安装生成物。pnpm/Yarn 在两个阶段都启用 Corepack，并传递下载缓存。首次构建可能需要联网下载包管理器。
3. 两个阶段均按需安装系统包。有 Python 辅助清单时，运行阶段按清单目录安装，例如 `cd ./vendor/py && python3 -m pip install --no-cache-dir -r requirements.txt`。
4. 执行项目的 `build` 脚本后再设 `NODE_ENV=production` 和 `PORT`，优先执行 `start`，其次执行 `serve`。检测到有效的 `test` 脚本时按相同包管理器运行测试。服务要监听容器网络地址并使用计划端口。

## Python

默认镜像为 `python:3.12-slim`。扫描显示的包名只用于核对。安装时直接读取原始清单，保留版本、extras 和环境条件。每个目录按表中顺序选择一种方式。

| 匹配条件 | 默认安装方式 |
| --- | --- |
| `requirements.txt` | `pip install --no-cache-dir -r requirements.txt` |
| `pyproject.toml` 或 `setup.py` | 复制整个项目后执行 `pip install --no-cache-dir .` |
| `Pipfile` | 安装 pipenv。有 `Pipfile.lock` 用 `pipenv sync --system`，否则用 `pipenv install --system` |
| 只有一份 `requirements*.txt` 变体 | 用 `pip install --no-cache-dir -r <原文件名>` |
| 只有 Conda 环境文件，或多份没有主次的 requirements 变体 | 主栈需明确指定 `--install`、`--python-packages` 或自有 Dockerfile。辅助目录中无法判断的清单会在生成文件中注明 |

- 纯版本的 `requirements.txt` 可单独缓存安装层。包含 `-r`、`-c`、本地包或路径等引用时，先复制源码再在原目录安装。简单主清单或缺少主清单时可补装独立子目录清单。主清单已引用其他文件时，避免重复执行子目录安装。
- `pip install .` 读取项目声明。需要严格按照 `poetry.lock` 或 `uv.lock` 还原环境时，请指定相应工具和安装命令，或使用自有 Dockerfile。
- 扫描常见入口文件中的 FastAPI、Flask 实例。若 `main.py` 声明 `api = FastAPI()` 且选用 `--port 9018`，生成 `uvicorn main:api --host 0.0.0.0 --port 9018`。请在依赖中声明相应服务程序。显式 `--start` 保持原样，需要自行与探活端口对齐。
- 检测到 `tests/` 时默认执行 `pytest -q`。测试依赖需在镜像中可用，其他测试方式可用 `--test` 指定。

## Go

- 从 `go.mod` 的 `toolchain`、`go` 依次推断版本，兜底用 `golang:1.22-alpine`。默认在 `build` 阶段执行 `go mod download` 和 `go build -o /app/server .`。遇到本地 `replace` 或自定义安装命令时先复制源码。
- 没有系统包且沿用默认编译和启动命令时，设置 `CGO_ENABLED=0` 与 `GOFLAGS=-tags=timetzdata`。运行阶段用 `FROM scratch`，复制服务程序和 CA 证书，以 `/app/server` 直接启动。
- 需要系统包或设置了 `--compile`、`--start` 时，运行阶段改用 Alpine 或 Debian，安装 CA 证书、时区数据及适用的系统包。自定义编译仍须输出 `/app/server`。需要 CGO、动态库或其他运行文件时，应确认工具链与运行镜像兼容，必要时使用自有 Dockerfile。
- 运行镜像用于冒烟。自动模板的 `go test ./...` 或 `--test` 命令在同一构建上下文的 `--target build` 镜像中执行，可访问 Go 工具链与测试源码。用 `test.stage` 核对测试阶段。

## Java

- 根据 `pom.xml`、`build.gradle`、`build.gradle.kts` 或根目录的 `.java` 文件选择模板。Maven 与 Gradle 清单并存时先用 Maven。有 `mvnw` 或 `gradlew` 时使用相应 Wrapper。未指定 Java 版本时默认 JDK 21。
- 无构建工具的简单项目用 `javac` 将源码编译到 `classes/`。Maven 或 Gradle 项目默认从 `src/main/java/` 识别主类，编译后通过 classpath 启动。发现 Java 测试源码时为 Maven 或 Gradle 生成测试命令。
- 检测到 Spring Boot 构建插件时，默认查找唯一包含 `BOOT-INF/classes/` 的 jar，运行 `java -jar app.jar`。核对 `server.port` 和实际监听地址。多个主类、聚合 POM、WAR 或自定义输出目录可能需要手工指定命令或提供 Dockerfile。

普通 Gradle 模板通过临时初始化脚本收集运行时依赖，最终镜像包含编译类、资源和依赖。Spring Boot 模板会向运行镜像写入 `SERVER_PORT`，使显式 `--port` 覆盖生效。验收时确认 Gradle 或 Maven 的测试日志中确有测试执行，检查 `NO-SOURCE`、跳过或零测试的情况。

若纯 Java 项目的 `Main` 可接收 `test` 参数并以退出码表示结果，可这样验证。

```sh
tc build ./java-api --dry-run --json
tc build ./java-api --yes --port 8080 --health /health --test 'java -cp classes Main test'
```

## Ruby

- 默认使用 Ruby 3.3 Alpine。非空的 Gemfile 使用 Bundler，发现 `Gemfile.lock` 时用冻结模式安装。先复制项目再装依赖，服务目录内的本地 path gem 也能参与安装。
- 优先检查 Rails 的 `bin/rails` 或 Rails 应用配置，再检查 Rack 的 `config.ru`，最后尝试 `server.rb`、`app.rb` 和 `main.rb`。Rack 项目请核对 Puma 或 rackup 及服务器依赖。只有 `config.ru` 且未使用 Bundler 时会安装 rackup 和 WEBrick。
- Rails、Rack 启动命令使用 `$PORT`。普通 Ruby 脚本需自行读取端口并监听容器外可访问的地址。Alpine 默认通过 Bundler 安装时，若 Gemfile 声明了 Rails、railties、Puma 等常见原生依赖，模板会临时安装编译工具并在同一层清理。Rails 运行镜像保留 `tzdata` 供 TZInfo 加载时区。自定义安装命令或系统包需自行配齐编译依赖和运行库。Rails 密钥、数据库与资产编译由项目配置。已有 RSpec 套件时可指定 `--test 'bundle exec rspec'`。

## PHP

- 默认使用 PHP 8.3 CLI Alpine。根据 `composer.lock`、依赖、自动加载规则和脚本判断是否需要 Composer。即使没有外部包，PSR-4 声明也会触发安装以生成 `vendor/autoload.php`。无安装需求的普通 PHP 脚本可直接运行。
- 检查根目录和 `public/` 中的 `router.php`、`index.php`。优先选用公共目录和明确的路由文件，例如 `php -S 0.0.0.0:"$PORT" -t public`。缺少入口文件时可采用 Composer 的 `start` 脚本。清单里的 `build`、`test` 脚本分别用于编译和测试。
- PHP 内置服务器只用于开发验证。应用依赖的 PHP 扩展需在底座或安装步骤中准备。部署到 PHP-FPM 及独立 Web 服务器时，请按目标架构提供 Dockerfile。

## Rust

- 读取 `Cargo.toml` 的 `[package]`、`[[bin]]`，检查 `src/main.rs` 和 `src/bin/`。用 `default-run` 或唯一的二进制入口确定启动程序。多入口时请选定程序，不能从库项目推断服务。
- 默认执行 `cargo fetch`、`cargo build --release` 和 `cargo test`。存在 `Cargo.lock` 时加 `--locked`。运行阶段只接收 `/out/` 内的产物，启动路径为 `/app/<程序名>`。
- 多入口项目可用 `--compile 'cargo build --release --bin api' --start /app/api`。模板收集 `target/release/` 顶层的可执行文件。自定义目标路径、动态库和资源文件需自行放进 `/out/` 或通过自有 Dockerfile 处理。

## .NET

- 从 `.csproj`、`.fsproj`、`.vbproj` 中查找可运行的 Web 或 Exe 项目，排除测试项目。检查项目文件或 `Directory.Build.props` 中的目标框架，支持常见跨平台 `net6.0` 及以上目标。多个可识别框架默认选最高版本。
- 自动执行 `dotnet restore` 与 Release 模式的 `dotnet publish`，将 `/out/` 发布产物复制到运行镜像的 `/app/`。按 `AssemblyName` 或项目名启动 DLL，Web 服务通过 `ASPNETCORE_URLS` 配置端口。检测到的测试项目使用 `dotnet test`。
- 多个可运行项目、动态 MSBuild 属性或平台专用依赖需要核对 SDK 和运行时。若需指定项目，可用 `--compile 'dotnet publish ./Api.csproj -c Release -o /out' --start 'dotnet Api.dll'`。在编译阶段测试发布产物时，使用 `/out/Api.dll`。

## 静态站点

默认使用 `nginx:alpine`，将站点复制到 `/usr/share/nginx/html/`。默认监听 80。覆盖端口时同时写入 nginx 的 `listen` 和 Dockerfile 的 `EXPOSE`。若使用 `--base`，镜像应兼容 nginx 目录和启动方式。已有预构建的 `dist/` 可直接作为源码目录，或用项目的 Dockerfile 复制产物。

## 依赖分层与人工覆盖

- **前端依赖** `frontendDeps` 与 **后端依赖** `backendPackages` 用于核对和记录。修改 `stackLabel` 也只改变展示的语言标签。实际依赖由安装命令、原始清单和下列覆盖决定。
- `--system-packages` 可替换扫描结果。生成模板按基础镜像的包管理器安装，尝试翻译常见的 apt/apk 包名（如 `python3-pip` 与 `py3-pip`）。无法翻译的扫描项会出现在计划提示和 Dockerfile 注释中。
- `--python-packages 'fastapi==0.115.12,uvicorn[standard]>=0.29,<1'` 可替换 Node.js 或 Python 模板的 Python 清单。清空表示跳过安装。Python 主栈同时覆盖包清单和 `--install` 时，包清单优先。

## 构建上下文与 .dockerignore

源目录只读，临时上下文用完清理。两种方式都会在复制前排除 `.git`、`.env`、`.env.*`、`*.env`，以及显式 `--runtime-env-file` 指向的文件和它的同文件别名。运行时文件通过 Docker 注入冒烟与测试容器。其他敏感文件仍需项目自行排除。

- **自动生成**时，工具跳过常见依赖、缓存和构建产物目录，合并默认规则与项目的 `.dockerignore`，保留用户反向规则顺序。已经跳过的文件无法用 `!` 重新加入。
- **自有 Dockerfile** 保留 `dist/`、`build/` 等输入和项目原有的忽略文件，由 Docker 按 `Dockerfile.dockerignore` 优先于 `.dockerignore` 的规则处理。缺失的普通本地 `COPY` 输入会产生提示。变量、通配、跨阶段复制和最终忽略规则由 Docker 解析。

## 模块、网络和凭据

先在共同根执行 `tc build . --dry-run --json`。一个可执行模块会自动选中，有多个时从 `modules` 选出目标。Web 可以切换模块。命令行也可在交互模式选编号。切换后核对端口、健康检查和命令。

```sh
tc build ./shop --module services/orders --dry-run --json
tc build ./shop --module services/orders --yes --tag orders:check --network app-data --runtime-env-file /secure/test.env
tc build ./frontend --module apps/api --yes --build-secret npmrc=/secure/npmrc --no-cache
tc build ./api --yes --build-secret pipconf=/secure/pip.conf
```

- Maven 扫描静态声明的嵌套模块和常规 Java 主类。用 `-pl <目录> -am` 构建目标和上游模块。JRE 仅接收目标的可执行 Spring Boot JAR 或类与运行依赖。目标或可静态确认的上游有测试时，检查自动测试命令。动态 profile、无法解析的版本关系、非标准布局或 WAR 需要另行核对。
- npm 从工作区根安装成员依赖，按本地依赖顺序编译共享库与目标，针对选中模块运行测试和启动脚本。镜像包含工作区源码。支持 workspaces 数组或 packages 字段、明确路径与单层 `*`，不展开 `**`、排除式及花括号。此模式不处理 Yarn、pnpm 工作区。
- 已有 Docker 网络只用于冒烟与测试，不影响镜像构建。独立数据库容器通过网络别名访问，数据库端口无需发布到宿主。远程数据库也可用可达的主机名。使用专用测试账号和隔离库。工具不创建生产数据库，也不负责迁移、备份或编排。成功导出的镜像不保存该网络或环境文件。
- 私有依赖使用 BuildKit 文件密钥。只提供源码外部的配置路径，安装脚本在挂载步骤中可以读取配置，使用只读短期权限。禁止把真实令牌写入源码、镜像参数、命令或锁文件 URL。认证变化不会自动使缓存失效，验证新凭据时加 `--no-cache`。私有构建隐藏 Docker 构建日志。运行时异常输出会遮盖环境文件中常见敏感变量的直接值，仍须检查自定义输出和编码后的信息。

| 标识 | 临时挂载路径 | 使用步骤 |
| --- | --- | --- |
| `npmrc` | `/root/.npmrc` | Node 的 npm 或 pnpm 主安装命令 |
| `pipconf` | `/etc/pip.conf` | Python 主安装命令，按 pip 配置文件语法提供 |
| `maven-settings` | `/root/.m2/settings.xml` | Maven 编译与打包 |
| `gradle-properties` | `/root/.gradle/gradle.properties` | Gradle 编译与打包 |

自动模板假定默认基础镜像和用户。额外的测试容器不会挂载构建密钥，Java 测试若要重新下载私有依赖，须事先在受控构建阶段准备依赖缓存。自动上下文排除 `.npmrc`、`.netrc`、`.pypirc`、`pip.conf`、`pip.ini`、`.m2`、`.gradle` 等本地配置与缓存。检查项目根的 gradle.properties、镜像层和依赖工具生成的文件，禁止在里面留存凭据。

## Node 混合运行时

独立 Node 服务无 Dockerfile 时，若 `start` 明显启动开发服务器而 `serve` 指向已存在的独立服务脚本，优先后者。服务只监听回环地址时，按扫描提示通过外部环境文件配置监听地址。不要将业务密钥写入命令。

对 `vendor` 或 `tools` 下的 Python 工具，如果本地 `setup:*` 脚本明确安装唯一匹配的清单并管理 venv，则改由项目脚本安装，保留项目的平台适配。其他目录的清单单独处理。项目依赖 Playwright 且明确指定安装 Chromium 时，使用已安装的 CLI 及 Debian 系统依赖。仅开发依赖不触发浏览器安装。明确的 `--python-packages` 和 `--compile` 分别覆盖受管 Python 和浏览器步骤。自定义基础镜像时核对包管理器、系统库和 Node 版本。
