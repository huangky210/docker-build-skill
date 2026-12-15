# docker-build 技能交付说明

安装后使用同一套扫描与构建工具。交互确认、命令行和本机 Web 都围绕一个选定的服务。安装器只更新工具管理的文件，保留用户附加文件。卸载后若仍有个人文件，重新安装前请先核对保留的同名目录。

## 1. 交付物

| 交付物 | 位置 | 作用 |
| --- | --- | --- |
| 技能目录 | `skills/docker-build/` | `SKILL.md`（交互协议与路由）+ `references/stacks.md`（各栈 Dockerfile 规则）+ `references/failure-playbook.md`（失败排查）；也是各宿主安装的源 |
| 跨平台启动器模板 | `bin/tc-launcher.mjs` | 安装后生成 `<技能目录>/bin/tc`（Node，macOS/Linux）与 `bin/tc.cmd`（Windows） |
| 安装器 | `bin/install-skill.mjs` | 把技能装到 `~/.claude/skills`、`~/.codex/skills`、`~/.gemini/skills`、`~/.agents/skills`；支持 `--host`、`--remove`（`--skill docker-build` 兼容写法） |
| CLI | `bin/toolchain.mjs` → `src/imagebuild/cli.mjs` | `tc build`（交互式/非交互式）、`tc build-serve`（Web） |
| 构建隐私与按需扫描 | `src/redaction.mjs`、`src/imagebuild/{privacy,preflight,image-scan,scan-cli}.mjs` | [隐私隔离、分享检查及 Trivy 参数](../skills/docker-build/references/privacy.md) |
| 扫描/规划/构建 | `src/imagebuild/{analyze,scan,plan,dockerfile,build,cli,web}.mjs` | 项目盘点 → 计划 → Dockerfile → 构建 → 冒烟 → 测试 |
| 技术栈模板 | `src/imagebuild/{templates,java,compiled,interpreted,python,dockerfile}.mjs` | 识别入口、选择工具链、生成构建步骤与运行命令 |
| 审计与测试 | `scripts/audit-skill.mjs`、`tests/imagebuild*.test.mjs`、`tests/build-web.test.mjs`、`tests/skill-packaging.test.mjs`、`tests/skill-portability.test.mjs` | 交付前自检 |
| 示例 | `examples/hello-api` | 最小 Node 示例，用于验证扫描/构建 |
| 宿主适配说明 | [HOSTS.md](HOSTS.md) | 四个宿主的目录、差异、验证步骤 |

## 2. 前置条件

- **Node ≥ 18**（本机验证用 Node 22；启动器与工具链只用 Node 内置模块）
- **Docker CLI**（能执行 `docker build` / `docker run` / `docker inspect`）
- 技能安装时需要有对应宿主的用户目录（`~/.claude`、`~/.codex`、`~/.gemini`、`~/.agents` 任一存在即可；安装器会跳过不存在的宿主并提示）

## 3. 安装

本仓库地址：<https://github.com/huangky210/docker-build-skill>（GitHub 连接安装：clone 后跑安装器即可；其它机器/平台同样流程）。

```bash
git clone https://github.com/huangky210/docker-build-skill.git
cd docker-build-skill

# 装到所有已存在的宿主（dsh / claude / codex / gemini）
node bin/install-skill.mjs

# 只装某一个宿主：dsh | claude | codex | gemini
node bin/install-skill.mjs --host gemini
node bin/install-skill.mjs --host codex
node bin/install-skill.mjs --host claude

# 卸载
node bin/install-skill.mjs --remove
```

> `--skill docker-build` 可写可不写（仓库只有这一个技能，默认就是它）。
> 不装技能也能用 CLI：`node bin/toolchain.mjs build <目录> --dry-run`；把本仓库放到目标项目的 `toolchain/` 下时启动器会自动发现。

安装后每个宿主目录内容一致（逐字节）：

```
~/.gemini/skills/docker-build/          # Gemini CLI
~/.codex/skills/docker-build/           # Codex CLI
~/.claude/skills/docker-build/          # Claude Code
~/.agents/skills/docker-build/          # DeepSeek Harness / 通用 agents
  SKILL.md
  references/{stacks.md, failure-playbook.md}
  bin/tc        # Node 启动器（可执行）
  bin/tc.cmd    # Windows 启动垫片
  toolchain.json
```

### 工具链位置（搬迁/换机器）

启动器按顺序找 `bin/toolchain.mjs`：

1. 环境变量 `DOCKER_BUILD_TOOLCHAIN_HOME`（指向本仓库 clone 到的目录）；
2. 当前目录向上发现的 `<项目>/toolchain/bin/toolchain.mjs`（把本仓库放在目标项目 `toolchain/` 下时自动优先）；
3. 安装时记录的 `toolchain.json`（= 安装时本仓库的位置）。

换机器/移动仓库后：设置 `DOCKER_BUILD_TOOLCHAIN_HOME`，或在新位置重新跑一次 `install-skill.mjs`。启动器不依赖 `/bin/sh`，Windows 用 `<技能目录>\bin\tc.cmd`。

## 4. 交互使用

### 4.1 CLI

```sh
tc build ./repo --dry-run --json
tc build ./repo --service api --dry-run --json
tc build ./repo --service api
```

先检查 `services` 和 `needsService`。终端可按编号或目录选择服务，根服务用 `.`。更换源码路径后重新扫描。确认关键参数和 `healthCandidates`，可选继续逐项修改适用字段。自带 Dockerfile 时以项目文件为准。

### 4.2 非交互

```sh
tc build ./repo --service api --platform linux/arm64 --health /health \
  --tag demo:1 --runtime-env-file ../runtime.env --yes --json --save demo.tar
```

`--json` 不交互。只预览用 `--dry-run`，真正构建要传 `--yes`。未选服务、缺必填或未确认执行时退出码为 2，返回 `NEED_INPUT`。未知参数、无效格式或缺值会阻止执行。`--set key=value` 可重复。检查 `items[].effect` 和 `ignoredOverrides`，特别是系统包、Python 清单与项目自带 Dockerfile 的优先级。完整字段见[技能协议](../skills/docker-build/SKILL.md)。

### 4.3 本机 Web

运行 `tc build-serve` 后在浏览器打开返回的本机地址。可填写路径或上传压缩包，切换服务会重扫。依赖面板可折叠，补齐参数后重新校验按钮状态。构建或清理时拒绝其它任务。保持参数重试保留原 HTTP 路径，修改健康检查、无缓存重试和补 env 文件是独立操作。取消、成功或结束会释放上传包。需要复用同一压缩包时应重新上传。

## 5. 故障恢复

- `failedAt=build` 时核对自有 Dockerfile、构建根、忽略规则与依赖命令。自动模板在临时目录生成，不改项目文件。
- `failedAt=smoke` 时检查监听地址、端口、健康路径、运行时变量和容器退出信息。`--skip-smoke` 只在明确要求时使用。
- `failedAt=test` 时按 `test.stage` 确认环境。自动 Go、Java、Rust、.NET 模板使用 `--target build` 的临时镜像测试。其余模板及自有 Dockerfile 使用最终运行镜像。两种测试均需要 `sh`。缺少测试命令时会记录跳过。
- `failedAt=export` 时保留本地镜像与上次成功导出的文件。检查父目录、写入权限和磁盘空间。成功时核对 `export.sha256`。同时传 `--rm` 时仅在导出成功后移除本地标签，`failedAt=cleanup` 时应单独核对标签状态。
- Ctrl+C 中断构建后检查清理结果。详见[故障手册](../skills/docker-build/references/failure-playbook.md)。

## 6. 移植到 Gemini CLI / Codex CLI / Claude Code

三个平台使用**同一份** `SKILL.md` 与 `references/`，差别只在安装目录与少量元数据行为（在 clone 下来的仓库根目录执行）：

| 步骤 | Gemini CLI | Codex CLI | Claude Code |
| --- | --- | --- | --- |
| 1. 安装 | `node bin/install-skill.mjs --host gemini` | `node bin/install-skill.mjs --host codex` | `node bin/install-skill.mjs --host claude` |
| 2. 技能目录 | `~/.gemini/skills/docker-build/`（或 `.agents/skills/` 别名） | `~/.codex/skills/docker-build/`（或 `.agents/skills`） | `~/.claude/skills/docker-build/` |
| 3. 项目级（可选） | `<项目>/.gemini/skills/`（需 `/trust` 工作区） | `<项目>/.codex/skills/` 或 `.agents/skills/` | `<项目>/.claude/skills/` |
| 4. 触发 | 对话里说「帮我把这个项目打成镜像」/ 调 `docker-build` 技能 | 同左；未调用前只加载 `name`+`description` | 同左；可用 `/docker-build` |
| 5. 元数据 | 忽略未知字段；`allowed-tools` 不生效 | 忽略未知字段；`allowed-tools` 不生效 | 生效 `allowed-tools: Read Bash Glob Grep Write Edit` |
| 6. 验证安装 | `~/.gemini/skills/docker-build/bin/tc build <目录> --dry-run --json` | 同理用 `~/.codex/...` | 同理用 `~/.claude/...` |
| 7. 运行器 | `<技能目录>/bin/tc`（Windows `bin\tc.cmd`）；或把 `bin/` 加进 PATH 后 `tc` | 同左 | 同左 |
| 8. 工具链 | 默认用安装时记录的仓库路径；可用 `DOCKER_BUILD_TOOLCHAIN_HOME` 覆盖；项目内有 `toolchain/` 自动发现 | 同左 | 同左 |
| 9. 前置 | Node ≥ 18 + Docker CLI | 同左 | 同左 |

要点：

- `SKILL.md` 里不写死宿主专有路径/工具名；命令是普通 shell 命令，`tc` 指技能目录的 `bin/tc`（SKILL 的「运行器：tc 在哪」一节列了四个宿主的目录）。
- 触发条件写在 `description` 中，保留 `allowed-tools` 供支持该字段的宿主使用。
- 三个平台装出来的内容与 DSH 逐字节一致（同一安装器、同一模板、同一 references）。

## 7. 已知边界

- 优先使用选中服务自有的 Dockerfile。没有该文件时，支持 Node.js、Python、Go、静态站点、Java、Ruby、PHP、Rust 和 .NET 九种自动模板。详见[模板规则](../skills/docker-build/references/stacks.md)。
- Java 需要可确定的主类和产物，支持纯 javac、Maven、Gradle 与常见 Spring Boot 布局。Rust 需确定 Cargo 二进制入口，.NET 需检查可运行项目和目标框架。两者自定义编译时应将运行产物放入 `/out/`。
- Ruby 的 Bundler 和 PHP 的 Composer 依赖可能需要额外系统库、扩展或私有源。请核对实际服务入口和监听端口。PHP 内置服务器仅用于开发验证。
- 每次构建一个服务。Maven 聚合与 npm workspaces 在共同根使用 `--module`。通过 `--network` 指定运行容器的已有网络，`--build-secret` 在安装或编译时挂载外部私有源配置。详见[模块、网络和凭据](../skills/docker-build/references/stacks.md#模块网络和凭据)。没有 Compose 或 Kubernetes 编排。
- 只对可信源码和压缩包执行构建。临时上下文排除指定 env 文件、链接别名及常见 env 命名，另存副本、其它配置文件和程序自行输出的日志仍需检查。
- Web 仅供本机单人使用。上传限 512 MiB，未结束的失败任务上传包约两小时后过期。服务重启后任务记录消失。
- 实际安装仍取决于镜像、网络、依赖源和系统包兼容性。TCP、HTTP 健康检查、项目测试和业务验收分别报告。

## 8. 审计与验证

在临时 HOME 下模拟四个宿主，不修改用户日常安装。以下为 POSIX shell 示例。

```sh
(
  export HOME="$(mktemp -d)"
  mkdir -p "$HOME/.agents" "$HOME/.claude" "$HOME/.codex" "$HOME/.gemini"
  node bin/install-skill.mjs && node scripts/audit-skill.mjs
)
```

运行 `npm test` 检查回归，运行 `npm run test:images:all` 执行[真实镜像验收](../tests/acceptance/README.md)。离线或 Docker 不可用时，不能用扫描通过代替实际镜像验收。隔离安装审计只核对目录、启动器和协议，不代表已在四款客户端中逐一触发。

全量计划包含 34 个场景。四例隐私验收包括逐层排查合成凭据、失败日志脱敏、模拟扫描通过和阻断。CI 另用固定版本 Trivy 检查合成密钥和 SBOM。六例集成验收覆盖独立 PostgreSQL 和 MySQL、带认证的 npm 和 PyPI、Maven 聚合模块及 npm workspaces。核心 10 例覆盖基础模板、多服务、自有 Dockerfile 与预期测试失败，4 个变体验证 pnpm、Yarn、Flask 和混合依赖。扩展 6 例使用无 Dockerfile 的代码，分别验证纯 javac、Maven、Ruby、PHP、Rust 和 .NET。另有 4 例框架服务覆盖 Gradle、Spring Boot Web、Rails API 和 Rack。可从仓库根目录单独执行扩展组或框架组。

```sh
TC_REPORT=extended.json node tests/acceptance/run.mjs --extended
TC_REPORT=frameworks.json npm run test:images:frameworks
TC_REPORT=integrations.json npm run test:images:integrations
```

检查报告中的测试阶段和退出码。正向场景还需核对导出摘要、回载后的镜像 ID 与平台，以及服务接口返回的业务结果。测试范围以本次实际运行的场景和架构为准。

## 9. GitHub Actions 验收

镜像任务在 x86_64 和 aarch64 两种原生 Ubuntu 运行器上并行执行，分别检查机器类型和 Docker 服务端架构。推送到 `main`、`ci/verify-docker-*` 或手动触发会执行全量验收，PR 执行核心组。每个架构的 `acceptance.json` 单独归档。核对运行摘要中的场景数、测试断言和提交哈希。失败时按对应架构的注解及日志排查。

工作流通过完整提交哈希固定 checkout、setup-node 和 upload-artifact。这些 Action 使用 Node.js 24，项目测试使用 Node.js 22。升级依赖时检查每个 Action 的 `action.yml` 中的 `runs.using`，同步更新版本注释，然后核对所有任务的运行注解。
