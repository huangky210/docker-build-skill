---
name: docker-build
description: 用户需要单独扫描源码隐私、检查 API Key 泄露、检查依赖安全漏洞（无需构建），或从代码目录或压缩包构建 Docker 镜像、检查构建条件、排查镜像构建与冒烟失败、导出镜像 tar 或用 Trivy 检查本地镜像的漏洞和密钥时使用。仅在用户需要构建时确认关键参数、构建、冒烟和按需测试。支持中断与重试。仅评估时止于扫描，不执行部署。
allowed-tools: Read Bash Glob Grep Write Edit
---

# 自动打镜像

从源码目录或压缩包构建并验证一个服务的 Docker 镜像。只要求评估、解释或列计划时，到扫描为止。处理用户提供的可信源码，执行前查看实际要运行的安装、编译、启动和测试命令。

## 运行器

下文的 `tc` 指本技能目录中的 `bin/tc`，Windows 使用 `bin\tc.cmd`。先确认可执行文件的来源。直接使用仓库时以 `node <仓库>/bin/toolchain.mjs` 替代 `tc`。

| 宿主 | 默认用户目录 |
| --- | --- |
| Codex CLI | `~/.codex/skills/docker-build/` |
| Claude Code | `~/.claude/skills/docker-build/` |
| Gemini CLI | `~/.gemini/skills/docker-build/` |
| DeepSeek Harness 或通用 agents | `~/.agents/skills/docker-build/` |

使用 Node.js ≥ 18，优先运行 `node "<本技能目录>/bin/tc"`。从 GitHub 安装时保留完整的 `skills/docker-build` 目录。仅加载随包工具，禁止从待检查项目查找或执行同名工具。查看版本用 `tc --version`。用户询问环境时用 `tc doctor --json`，按能力解释可用性。独立检查不需要先运行 doctor。

## 单独检查，不构建镜像

用户指定只检查隐私或依赖漏洞时，直接运行对应命令。无需生成构建计划、执行安装脚本、调用 Docker、启动应用或扫描其他类型。对同一项目两项都要时分别运行和汇报。目录可换成可信压缩包。

| 诉求 | 执行 | 要求 |
| --- | --- | --- |
| 查源码隐私、疑似硬编码密钥、敏感文件 | `tc privacy ./repo --json` | Node.js 即可 |
| 查依赖已知安全漏洞 | `tc vuln ./repo --json` | 本机 Trivy 和已锁定的依赖。首次使用或数据库过期可能联网更新 |
| 检查已有本地镜像，无需重建 | `tc scan demo:local --scan-scanners secret --json` 或 `--scan-scanners vuln` | Docker 和 Trivy |
| 预览构建参数 | `tc build ./repo --dry-run --json` | 只生成计划 |

- 解读 `summary`、`coverage` 和 `findings`，不要只看 `ok`。报告命中类别、相对位置、行号或包版本、修复建议与未覆盖项。禁止粘贴原文、凭据或原始扫描日志。
- 默认只报告。需要门槛时加 `--scan-fail-on high`，命中或扫描覆盖不完整会退出 3。需要文件时加 `--scan-output <源码目录外的文件>`。工具缺失、无可识别依赖或出错须明确标为未完成。详见[范围与限制](references/privacy.md)。

## 操作步骤

### 1. 只读扫描和选服务

```sh
tc build ./repo --dry-run --json
tc build ./repo --service services/api --dry-run --json
```

- `--json` 不交互，stdout 返回一份 JSON，人读日志走 stderr。`--dry-run` 不执行 Docker。`ok: true` 表示扫描成功，查看 `executable` 和 `blockers` 判断计划能否执行。
- `needsService` 为真时，列出 `services` 中的相对目录，依用户指定或明确的构建目标选一个。根目录用 `--service .`。选择后重新扫描。若要逐个构建，给每个服务独立标签、报告和交付文件。
- 确认 `service`、`stackRoot`、`hasDockerfile`、`stack`、`languages` 和 `coverage`。`stackRoot` 是相对构建目录。压缩包解开后的临时路径会被清理，重跑时仍用原压缩包路径。
- 更换源码路径、服务或模块后重新核对参数。Maven 聚合工程与 npm workspaces 从共同根扫描，查看 `modules` 和 `module`。多个可执行模块用 `--module services/orders` 选择并重新扫描，保留共享依赖。独立服务仍用 `--service`。

### 2. 核对计划

遍历 `groups` 和 `items`。每个字段有 `key`、`value`、`source`、`status`、`required`、`overridable` 和 `effect`。把需要用户决定的选项汇总一次问完，已有明确指令的值直接使用。先指出阻塞项，再列推荐值、来源和可选项。

| 检查项 | 如何处理 |
| --- | --- |
| `missing`、`blockers` | 补齐后重新预览。不要编造镜像、端口、依赖或命令 |
| `confirm`、`toConfirm` | 核对推断值，特别是基础镜像、启动命令、端口、健康路径、平台、标签 |
| `ok`、`skip` | 已识别或可以省略。所有字段可通过 `--set key=value` 提交可覆盖值，实际效果看 `effect` |
| `effect=record` | 多语言说明、环境变量名、前端依赖、后端依赖和扫描报告仅供核对 |
| `effect=ignored` | 当前构建方式忽略此项。报告 `ignoredOverrides` 和 `notes`，不要声称改动生效 |
| `effect=build` | 影响构建或验证。显式替换依赖前先确认是否需要原清单中的其它包 |

- 平台支持 `linux/amd64`、`linux/arm64`。确认部署目标，本机验收说明实际测试架构。提交明确的版本标签，避免替换他人镜像。
- `healthCandidates` 列出候选路径。终端可输入编号。优先使用真实 HTTP 健康接口，`--health none` 使用 TCP。HTTP 和 TCP 都不能替代业务返回值校验。
- 优先采用选中服务自带的 Dockerfile，保留其构建步骤和项目忽略规则。没有 Dockerfile 时，自动模板覆盖 Node.js、Python、Go、静态站点、Java、Ruby、PHP、Rust 和 .NET。生成模板会合并默认规则与项目 `.dockerignore`，按基础镜像的包管理器安装支持的系统包。
- Gradle 项目要核对运行时类路径，Spring Boot 要核对可执行 jar 与 `SERVER_PORT`。Rails 与 Rack 可能同时存在 `config.ru`，检测到 Rails 应用时优先使用 Rails 入口。
- 核对 Java 主类和构建工具、Cargo 二进制入口、.NET 目标框架与程序集，以及 Ruby、PHP 的包管理器和服务入口。入口不唯一或产物位置不确定时，按[各栈构建规则](references/stacks.md)补齐 `--compile` 和 `--start`，再检查计划。PHP 内置服务器仅用于开发验证。

- 预检查看 `sensitiveFiles`、`notes` 和 `blockers`。敏感交付先用 `--privacy-strict --dry-run --json`。构建前核对未排除项，勿自行压制警告。详见[隐私隔离与分享前检查](references/privacy.md)。
- Node 混合项目核对自动选择的生产入口、受管 Python 虚拟环境和 Playwright 浏览器步骤。确认脚本可信并检查监听地址。慢速依赖可用 `--build-timeout 7200` 调整单次构建时限。

### 3. 构建、冒烟和测试

```sh
tc build ./repo --service services/api --yes --json \
  --platform linux/arm64 --tag demo-api:1.0 --port 8080 --health /health \
  --runtime-env-file /path/outside/source/runtime.env --save ./demo-api.tar
```

按实际需要保留参数。非交互执行必须传 `--yes`。终端交互模式去掉 `--yes` 和 `--json`。可用 `--base`、`--start`、`--install`、`--compile`、`--test`、`--python-packages`、`--system-packages` 或重复的 `--set`。传入覆盖后先用相同选项预览。

- 外部数据库用 `--network <已有网络>` 和 `--runtime-env-file <外部配置文件>`。核对测试库、网络别名和读写范围，避免在生产数据上运行迁移或测试。回载验证需再次提供网络和运行配置。
- 私有依赖用 `--build-secret npmrc=/外部目录/配置` 或对应包管理器的标识。先核对可信源码、包安装脚本、镜像和依赖源。只索取文件路径，不收集令牌原文。凭据只在构建步骤挂载，私有源认证复验加 `--no-cache`。详见[模块、网络和凭据](references/stacks.md#模块网络和凭据)。

仅索取运行时变量名和文件路径，优先将文件放在源码目录外。`--runtime-env-file` 仅注入冒烟和测试容器。兼容别名 `--env-file` 可能与 Node 参数冲突。临时上下文会过滤指定文件、同一文件的链接、`.env`、`*.env` 和 `.env.*`，包含同模式样例。另存的副本仍需排除。检查日志并遮盖敏感内容。

用户要求在构建后检查镜像漏洞或密钥时用本机 Trivy，构建命令加 `--scan`。已有镜像直接用 `tc scan demo:local --json`。默认只报告发现，按用户要求用 `--scan-fail-on high` 等阈值阻断。检查所有密钥命中可用 `--scan-scanners secret --scan-fail-on unknown`。核对实际扫描类型、工具错误、结果数量与阈值。未执行的扫描不得写成通过。

### 4. 依据证据汇报

| 退出码 | 处理 |
| --- | --- |
| 0 | 请求执行完成。分别核对构建、冒烟、测试和导出 |
| 1 | 参数、路径或环境异常，阅读 `error` |
| 2 | `NEED_INPUT`、缺目标或确认，先看 `services`、`blockers` 和 `missing` |
| 3 | 读取 `failedAt`、`steps`、`nextSteps` 和相关日志，保留失败证据 |
| 130 | 构建期间中断，检查临时容器、上下文和已生成的镜像 |

1. 记录 `image`、`imageId`、`platform`、`sizeBytes`、服务和端口。
2. 列出 `smoke.target`、`smoke.detail`。`weak` 表示仅有有限的 TCP 证据。`smokeSkipped` 为真时明确写“未验证服务可访问”。
3. 列出 `test.stage`、`command`、`code` 和必要的日志摘要。自动 Go、Java、Rust、.NET 模板使用编译阶段镜像测试（`build`）。其余模板和项目自有 Dockerfile 在运行镜像测试（`runtime`）。冒烟始终使用最终镜像。没有测试命令时写“未运行测试”。
4. `--save` 成功后提供 `export.path`、`sizeBytes` 和 `sha256`。只在明确要求清理时加 `--rm`。导出失败保留本地标签，清理失败单列。需要验证可迁移性时，在隔离环境 `docker load`，比对镜像 ID 与平台，再发业务请求。区分同机回载与目标机验收。

## 故障和中断

- 构建失败检查底座、安装、编译和 `COPY` 输入。排查缓存时用 `--no-cache`。
- 冒烟失败检查 `containerState`、`missingEnv`、端口和监听地址。用 `--runtime-env-file` 补配置，或用 `--health` 修正路径。仅在用户要求时用 `--skip-smoke` 跳过并继续测试。
- 测试失败保留退出码和失败断言。导出失败检查目标目录和磁盘空间。详见[故障手册](references/failure-playbook.md)。
- 构建期间按 Ctrl+C 中断并清理临时资源。不要执行全局清理。
- 本机 Web 使用 `tc build-serve`。输入路径或上传压缩包，选择服务，核对折叠的依赖面板和参数，确认后构建。同一时刻仅运行一个任务。保持参数重试会保留健康路径。取消后等待清理再重试。

## 什么时候不要用这个技能

用户只要求编写应用、编排多个容器、部署、推送、修改仓库凭据或审计远程仓库时，应使用对应工具。本技能支持本地源码检查与单镜像的构建、验证和按需交付。不要自动推送镜像、替换线上容器或运行来源不明的代码。
