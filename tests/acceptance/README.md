# 真实镜像验收

从仓库根目录运行。要求 Node 18+、Docker 引擎、系统 `tar` 和足够的本地镜像及导出空间。首次运行需要镜像源、PyPI 和构建依赖可用。缺少 Docker 时命令会失败。所有项目为本仓库内的合成样例。

```sh
npm run test:images
node tests/acceptance/run.mjs go go-fail
node tests/acceptance/run.mjs --extended
node tests/acceptance/run.mjs --variants
npm run test:images:frameworks
TC_REPORT=acceptance.json npm run test:images:all
```

默认采用 Docker 服务端架构。确实具备目标平台运行能力时，可用 `TC_TEST_PLATFORM=linux/amd64` 或 `TC_TEST_PLATFORM=linux/arm64` 指定平台。`TC_REPORT` 每完成一例写入一次，包含生成标记、自动 Dockerfile 的 SHA-256、镜像 ID、大小、测试阶段、退出码、测试输出尾部、tar 摘要和恢复后的 HTTP 结果。

| 场景 | 需要验证的行为 |
| --- | --- |
| `node` | 构建脚本写出产物，`node --test` 读取产物，业务接口返回产物内容 |
| `fastapi`、`fastapi-port` | 安装 requirements，实际运行 Uvicorn，验证默认端口 8080 与覆盖端口 9018，运行 pytest |
| `pyproject` | `pip install .` 安装本地项目，读取已安装包版本，发起业务请求 |
| `go`、`go-fail` | 最终运行镜像冒烟，编译阶段运行 `go test`。故意失败的测试必须触发退出码 3 和 `failedAt=test`，保留原标签且不生成 tar |
| `static` | nginx 使用自定义端口 8193，运行配置和文件断言 |
| `dockerfile`、`child-dockerfile` | 保留 dist，使用项目 Dockerfile 及专用忽略规则，覆盖 ENTRYPOINT 运行测试，含压缩包子服务 |
| `monorepo` | 扫描多服务 tar.gz，未选择时列出候选，指定 api 后验证业务响应 |
| `ruby`、`php` | 分别通过 Bundler 安装本地 gem、Composer 生成 PSR-4 自动加载，在运行镜像执行测试 |
| `java`、`maven` | 用 javac 或 Maven 编译真实 HTTP 服务，在 JDK 构建阶段执行断言，用 JRE 启动 |
| `rust`、`dotnet` | Cargo 锁定构建并运行 cargo test，.NET SDK 发布并测试 DLL。分别启动 Debian 和 ASP.NET 运行镜像 |
| `pnpm`、`yarn` | 使用项目声明的包管理器安装、编译、启动和执行 Node 测试 |
| `flask` | 非默认实例名、端口 8216、Flask 测试客户端及恢复后的业务请求 |
| `mixed` | Node 服务中安装 Python 和辅助依赖。验证 Node 产物与 Python 包版本 |
| `gradle` | 用 Gradle 8 和 JDK 21 构建，验证 JUnit 订单计算测试实际通过，使用 JRE 运行 HTTP 服务 |
| `spring-boot` | Maven 打包 Spring Boot Web，从可执行 jar 启动，覆盖默认端口，验证 JUnit 运行、失败与跳过数 |
| `rails` | 启动 Rails 7.2 API 服务，验证路由、控制器响应头与正文 |
| `rack` | 由 rackup 加载 config.ru，验证健康、业务及 404 响应 |

框架组禁止自带 Dockerfile 及覆盖镜像、安装、编译和启动命令。Java 样例仅传入端口，Ruby 样例另传测试命令。除了容器退出码，报告还校验框架对应的断言输出并记录在 `proof` 中。四例均需能连接依赖源，包括 Maven Central、RubyGems 和 Alpine 包仓库。全量运行共 24 例，含 1 个预期失败控制。

核心十例使用 Node 22 Alpine、Python 3.12 slim、Go 1.22 Alpine 和 nginx Alpine。四个变体用例还需访问 npm、Alpine 和 PyPI。六个扩展用例覆盖五种新增模板。样例不含 Dockerfile，仅指定端口及必要的测试命令，构建使用 Docker Official Images 的公共 ECR 仓库与 Microsoft Container Registry，Maven 还需下载构建插件。验收会核对语言、自动生成标记与测试阶段。各自的具体标签见 `fixtures.mjs`、`extended.mjs` 与自动模板。

正向用例依次构建、HTTP 冒烟、容器测试、导出 tar、删除测试标签，独立计算 SHA-256 并比对报告。确认原标签不存在后再用 `docker load` 恢复，核对 ID 及平台，以 `--pull=never` 启动并校验 `GET /answer` 的 HTTP 200 和具体内容。测试仅删除当次随机标签、容器与临时文件，保留基础镜像和 Docker 缓存。同一引擎回载不能证明另一台机器可运行。

## 可选浏览器验收

需另备 Python Playwright 及 Chromium，默认回归不依赖该环境。在一个终端启动独立测试服务，在另一个终端执行脚本。不要与正在使用的 Web 任务共用端口。

```sh
node bin/toolchain.mjs build-serve --port 4893
```

```sh
TC_WEB_PORT=4893 python3 tests/acceptance/web.py
```

使用已安装的 Chrome 时另设 `TC_BROWSER=chrome`。脚本验证服务选择、启动命令补填、非法端口、HTTP 重试、运行时 env 注入和取消清理。完成后可用 Ctrl+C 停止测试服务。
