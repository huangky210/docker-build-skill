# docker-build-skill · 自动打镜像

[![CI](https://github.com/huangky210/docker-build-skill/actions/workflows/ci.yml/badge.svg)](https://github.com/huangky210/docker-build-skill/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

把目录或压缩包里的一个服务构建成 Docker 镜像。先查看扫描结果和候选服务，确认后再构建、启动容器、检查 HTTP 或 TCP，并按项目配置运行测试。可按需导出带 SHA-256 的镜像 tar。

可直接用 CLI、本机 Web，或安装到 Gemini CLI、Codex CLI、Claude Code 和 DeepSeek Harness。查看[技能协议](skills/docker-build/SKILL.md)和[移植说明](docs/DOCKER-BUILD-SKILL.md)。

## 支持范围

工具优先使用所选服务目录里的 `Dockerfile`。没有该文件时，可以为以下九种技术栈生成模板。构建前用 `--dry-run --json` 核对入口、编译产物和端口。详见[各栈构建规则](skills/docker-build/references/stacks.md)。

| 输入 | 实际行为 |
| --- | --- |
| 项目自有 Dockerfile | 按项目原文件构建，保留 `dist` 等构建输入和项目忽略规则。检查 `ignoredOverrides` 以确认哪些参数不会生效 |
| Node.js、Python、静态站点 | 识别 Node 包管理器、Python 清单和常见 Web 入口，静态站点由 nginx 提供服务 |
| Go | 读取 `go.mod`，默认编译为 `/app/server` |
| Java | 支持纯 `javac`、Maven、Gradle 与常见 Spring Boot 项目。核对主类和可执行 jar |
| Rust | Cargo 发布构建。按单一二进制入口或 `default-run` 选择程序 |
| .NET | 为可识别目标框架的 Web 或 Exe 项目执行 restore 和 publish，按程序集名称启动 |
| Ruby | 按 Gemfile 使用 Bundler，识别 Rails、Rack 及常见 Ruby 服务脚本 |
| PHP | 按需安装 Composer 依赖，识别 `public/`、`index.php` 和 `router.php`。内置服务器用于开发验证 |
| 多服务仓库 | 在候选目录中选一个，每次构建一个镜像。Maven 聚合工程、npm workspaces 可从共同根自动生成 Dockerfile |
| 未提供可用模板的其它项目 | 补上自有 Dockerfile，或明确提供 `--base`、`--start` 和需要的安装、编译命令 |

冒烟使用最终运行镜像。有测试命令时，自动生成的 Go、Java、Rust、.NET 模板用 `--target build` 准备带编译器和源码的测试镜像。其余模板和项目自有 Dockerfile 用运行镜像测试。报告中的 `test.stage` 分别为 `build` 或 `runtime`。

**升级注意**　之前只用 `--json` 自动执行的脚本需要加 `--yes`。只查看计划使用 `--dry-run --json`。同时识别到多个服务时，先选 `--service`。

## 前置条件

- **Node ≥ 18**（本机用 Node 22 验证；工具链只用 Node 内置模块，**不需要 `npm install`**）
- **Docker CLI**（`docker build` / `docker run` / `docker inspect` 可用）
- 安装成 agent 技能时，需要对应宿主的配置目录存在（`~/.claude`、`~/.codex`、`~/.gemini`、`~/.agents` 任一即可；不存在的会被跳过并提示）

## 从 GitHub 安装

```bash
git clone https://github.com/huangky210/docker-build-skill.git
cd docker-build-skill
```

### 装成 agent 技能（推荐）

```bash
node bin/install-skill.mjs                 # 装到所有已存在的宿主：dsh / claude / codex / gemini
node bin/install-skill.mjs --host gemini   # 只装一个：dsh | claude | codex | gemini
node bin/install-skill.mjs --remove        # 卸载
# 兼容写法：node bin/install-skill.mjs --skill docker-build [--host ...]
```

重装和卸载校验现有安装记录，仅处理工具管理的文件。额外文件将保留，无法确认归属的同名目录会被拒绝。各宿主目录如下。

```
~/.gemini/skills/docker-build/    # Gemini CLI
~/.codex/skills/docker-build/     # Codex CLI
~/.claude/skills/docker-build/    # Claude Code
~/.agents/skills/docker-build/    # DeepSeek Harness / 通用 agents
  SKILL.md  references/{stacks,failure-playbook}.md
  bin/tc（Node 启动器） bin/tc.cmd（Windows） toolchain.json
```

- **项目级安装**：把装好的 `docker-build/` 复制到项目的 `.claude/skills/`、`.codex/skills/`、`.gemini/skills/`（需 `/trust`）或 `.agents/skills/`。
- **其它机器/平台**：同样 `git clone` + `node bin/install-skill.mjs`；或设置 `DOCKER_BUILD_TOOLCHAIN_HOME=<仓库目录>` 让启动器指向它；把仓库放到目标项目 `toolchain/` 下会被自动发现。
- **平台直接从 GitHub 读取技能**：本仓库遵循 `skills/<名字>/SKILL.md` 布局（技能在 `skills/docker-build/`）。若你的平台支持填 `owner/repo` 或 git URL 安装 skill，可直接填 `huangky210/docker-build-skill`；这种方式没有 `bin/tc` 时，agent 会用 `node <仓库>/bin/toolchain.mjs`（SKILL 运行器一节已写明回退），或再跑一次 `node bin/install-skill.mjs` 生成启动器。

### 装完验证

```bash
~/.gemini/skills/docker-build/bin/tc --help
~/.gemini/skills/docker-build/bin/tc build examples/hello-api --dry-run --json
```

## 使用方式

### 1）在 Gemini CLI / Codex CLI / Claude Code / DSH 里（对话式确认）

> 帮我扫描这个仓库，选 services/api，先给我看构建计划。确认后打 linux/arm64 的镜像，跑测试并导出 tar。

多语言识别和前端依赖、后端依赖用于核对。查看 `items[].effect` 区分影响构建、仅记录和当前忽略的字段。使用 `--set key=value` 覆盖计划时同时检查 `notes` 和 `ignoredOverrides`。不要在对话或命令中提供密钥值。

### 2）CLI（终端交互式）

```bash
~/.gemini/skills/docker-build/bin/tc build ./my-service            # 扫描 → 逐项确认/覆盖 → 构建 → 冒烟 → 测试 → 失败决策
~/.gemini/skills/docker-build/bin/tc build ./my-service --dry-run  # 只看计划，不构建
```

（也可以不装技能：`node bin/toolchain.mjs build ./my-service`；或把 `<技能目录>/bin` 加进 PATH 后直接用 `tc`。）

第一轮询问当前适用的关键字段（基础镜像/启动命令/端口/健康检查/平台/镜像名）+ `confirm`/`missing`；随后问「还要逐项查看/修改其它字段吗 [y/N]」，选 `y` 可核对其它适用字段。
失败后菜单：给 env 文件重试 / 改健康路径重试 / 忽略探活继续跑测试 / 无缓存重试 / 结束。

### 3）非交互和 agent 协议

```sh
node bin/toolchain.mjs build ./repo --dry-run --json
node bin/toolchain.mjs build ./repo --service services/api --dry-run --json
node bin/toolchain.mjs build ./repo --service services/api --yes --json \
  --platform=linux/arm64 --tag demo-api:1 --health /health --save ./demo-api.tar
```

扫描 JSON 中的 `ok` 表示扫描成功，`executable` 表示计划无阻塞项。检查 `services`、`needsService`、`blockers` 和 `healthCandidates`。`--service .` 选择根服务。下列示例使用已安装的启动器。

```bash
TC=~/.gemini/skills/docker-build/bin/tc

$TC build ./my-service --dry-run --json
$TC build ./my-service --yes --json --platform linux/amd64 --port 5320 --tag svc:1.0 --health /health
$TC build ./my-service --yes --json --runtime-env-file smoke.env

# 任意字段覆盖（列表用逗号；--set source=<新路径> 等于换源码重扫）
$TC build ./my-service --yes --json --set stackLabel="Node.js + Python" \
    --set pythonPackages=fastapi,uvicorn --set systemPackages=curl,jq
```

- 退出码 `0` 表示请求执行成功，`2` 表示未确认执行、未选服务或缺必填项（`NEED_INPUT`），`3` 表示构建、镜像扫描、冒烟、测试、导出或清理失败，`1` 表示参数或环境异常，`130` 表示中断。
- 运行时配置建议放在源码目录外。临时上下文排除显式指定的 env 文件和各层 `.env`、`*.env`、`.env.*`，包括同名模式的模板。其它名称的独立副本仍需自行排除。冒烟容器端口仅发布到 `127.0.0.1`。
- `--save` 在目标目录暂存 tar，Docker 导出成功且文件非空后计算 `export.sha256`，再替换目标文件。失败时 `failedAt=export`，保留本地镜像。若同时指定 `--rm`，仅导出成功后移除标签，清理失败返回 `failedAt=cleanup`。通过 `export` 与 `cleanup` 分别核对结果。
- 常用参数：`--base --start --port --health --platform --tag`（关键字段）、`--install --compile --test --env`、`--languages --frontend-deps --backend-packages --python-packages --system-packages`、`--save f.tar`、`--rm`、`--skip-smoke`、`--no-cache`。
- 详细字段/JSON 契约/失败重跑表见 [skills/docker-build/SKILL.md](skills/docker-build/SKILL.md) 与 [references/failure-playbook.md](skills/docker-build/references/failure-playbook.md)。

### 自动构建与隐私检查

自动生成 Node 模板时，工具会核实开发入口和可用的生产服务入口，识别项目脚本管理的 Python 虚拟环境及 Chromium 安装步骤。计划会提示将运行的安装脚本、浏览器依赖和本机监听地址。手工覆盖仍优先。大型依赖可用 `--build-timeout 7200` 调整每次构建时限，默认 3600 秒。

```sh
node bin/toolchain.mjs build ./my-service --privacy-strict --dry-run --json
node bin/toolchain.mjs build ./my-service --privacy-strict --yes --tag svc:1.0 --scan --scan-fail-on high
node bin/toolchain.mjs scan svc:1.0 --scan-scanners secret --scan-fail-on unknown --json
```

- 默认预检文件名，自动模板过滤高风险凭据。检查 `sensitiveFiles` 和 `blockers`。严格模式会拦截仍可能打入镜像的敏感文件，自带 Dockerfile 也会预检。
- 镜像扫描默认关闭，需另装本地 Trivy。默认检查漏洞和密钥、仅报告发现。设置 `--scan-fail-on` 后，命中阈值或扫描失败会在启动、导出和清理前停止。单独执行 `tc scan` 只读取已有本地镜像。
- `--scan-output` 输出脱敏 JSON，`--scan-sbom` 输出 CycloneDX。两者在构建时须写到源码外。POSIX 下这两类文件及导出 tar 使用 `0600`。见[隐私矩阵、扫描边界与分享清单](skills/docker-build/references/privacy.md)。

### 4）Web 界面（可选，本机）

```bash
~/.gemini/skills/docker-build/bin/tc build-serve        # 默认 http://127.0.0.1:4820
node bin/toolchain.mjs build-serve --port 4830          # 不装技能也能起
```

在本机打开返回的地址，填写源码目录或上传压缩包（上限 512 MiB），选择要构建的服务。展开折叠的前端依赖和后端依赖面板即可核对清单。补填缺失字段后按钮会重新校验，换源码需要重新扫描和确认。可填写运行时 env 文件路径。

同一时刻只接受一个构建，构建或清理中返回 HTTP 409。失败时可保持参数重试、单独无缓存重试、修改健康检查或补充环境文件。取消后等待清理完成。上传包在失败后可供重试，结束、成功或取消后释放。页面监听 `127.0.0.1`，请勿公开暴露该服务。

### 示例

`examples/hello-api` 是一个最小 Node 服务（`/health` + `PORT`），可直接试：

```bash
node bin/toolchain.mjs build examples/hello-api --dry-run --json
node bin/toolchain.mjs build examples/hello-api --yes --platform linux/arm64 --tag hello-api:test
```

下面以有多个可执行文件的 Cargo 项目为例。先确认扫描给出的候选名称。如果项目没有指定 `default-run`，可在计划中选择 `api`。这里假设项目包含 `Cargo.lock`，服务监听 8080 并提供 `/health`。

```sh
node bin/toolchain.mjs build ./rust-service --dry-run --json
node bin/toolchain.mjs build ./rust-service --yes --tag rust-service:local \
  --compile 'cargo build --release --locked --bin api' --start /app/api \
  --port 8080 --health /health --test 'cargo test --locked'
```

## 外部数据库、私有依赖与多模块

```sh
node bin/toolchain.mjs build ./shop --dry-run --json
node bin/toolchain.mjs build ./shop --module services/orders --yes --network app-data --runtime-env-file /secure/test.env
node bin/toolchain.mjs build ./workspace --module apps/api --yes --build-secret npmrc=/secure/npmrc --no-cache
node bin/toolchain.mjs build ./api --yes --build-secret pipconf=/secure/pip.conf --no-cache
```

多模块从共同根读取 Maven 聚合声明或 npm workspaces。多个入口从 `modules` 中选择，避免漏掉共享包。外部数据库通过已有 Docker 网络和运行时环境文件连接。私有依赖在受信任的安装或编译步骤使用 BuildKit 临时挂载，凭据文件必须在源码之外。Web 可填写相同参数。详见[模块、网络和凭据](skills/docker-build/references/stacks.md#模块网络和凭据)。

## 测试与审计

```sh
npm test
npm run test:images
node tests/acceptance/run.mjs --extended
npm run test:images:frameworks
npm run test:images:integrations
TC_REPORT=acceptance.json npm run test:images:all
node scripts/audit-skill.mjs
```

- `npm test` 运行回归套件。Docker 不可用时部分用例会跳过。审计会检查本机的安装内容，使用隔离目录的做法见[交付说明](docs/DOCKER-BUILD-SKILL.md)。
- `test:images` 和 `test:images:all` 强制使用真实 Docker，逐个验证容器测试、导出、删除标签、回载、镜像 ID、架构和业务接口。另有一例故意让 Go 测试失败，确认不会交付。详见[验收说明](tests/acceptance/README.md)。
- 全量验收包含 34 个场景，含核心 10 例、扩展 6 例、变体 4 例、框架 4 例、外部依赖和多模块 6 例及隐私检查 4 例。`--extended` 用没有 Dockerfile 的样例验证五种新增模板。Java 分别走纯 `javac` 和 Maven，其余四例为 Ruby、PHP、Rust 和 .NET。
- `npm run test:images:frameworks` 从源码构建 Gradle、Spring Boot Web、Rails API 和 Rack 服务。四个项目都没有 Dockerfile，安装、编译和启动命令由模板推断。验收要求 Java 运行 JUnit，Ruby 执行路由或控制器断言。
- `npm run test:images:integrations` 验证 PostgreSQL、MySQL、私有 npm、私有 PyPI、Maven 多模块和 npm workspaces。六个样例均无 Dockerfile，使用临时服务和一次性凭据。
- `node tests/acceptance/run.mjs --privacy` 验证镜像层、运行时日志和两种模拟扫描结果。CI 的 `scan-real` 另用校验过的 Trivy 0.77.0 对合成镜像实测密钥命中与放行，不归档原始扫描文件。
- GitHub Actions 在 Ubuntu 上运行回归和审计。推送到 `main`、`ci/verify-docker-*` 或手动触发时，在原生 `linux/amd64` 和 `linux/arm64` 上分别执行全量验收。PR 在两个架构运行核心 10 例。结果见运行摘要、Annotations 及 `docker-acceptance-amd64`、`docker-acceptance-arm64` 归档。Ubuntu、macOS、Windows 另跑安装和可移植性测试。

## 仓库结构

```
skills/docker-build/     SKILL.md + references（技能源；安装器从这里复制，四宿主逐字节一致）
bin/                     toolchain.mjs（CLI）、install-skill.mjs（安装器）、tc-launcher.mjs（共享启动器模板）
src/imagebuild/          扫描 → 计划 → Dockerfile → 构建/冒烟/测试 → Web 服务（零外部依赖）
web-build/               Web 单页界面（index.html / app.js / style.css）
docs/                    DOCKER-BUILD-SKILL.md（安装/交互/故障/移植/边界）、HOSTS.md、截图
examples/hello-api/      最小示例
tests/                   imagebuild 全家桶 + build-web + skill-packaging + skill-portability
scripts/audit-skill.mjs  技能标准化审计（只读）
.github/workflows/ci.yml GitHub Actions CI（Ubuntu 全量测试+审计；三平台可移植性）
LICENSE                  MIT 许可证
```

## 已知边界（摘要）

- 九种模板按常见项目布局推断。多个主类、复杂工作区、动态构建配置或非标准发布目录可能需要 `--compile` 和 `--start`。项目需要额外运行文件、特殊系统库或生产级服务器时，可提供自有 Dockerfile。
- 跨发行版系统包只翻译常见包名（apt↔apk），其余写入 Dockerfile 注释；小众包请换同族 `--base` 或自带 Dockerfile。
- 不支持 compose/K8s 多服务编排；测试步骤不等同完整 CI；Web 为单机工具（无鉴权、任务表在内存、上传 2 小时过期）。
- 源码预览采用静态启发式分析（不执行代码）；未解析项会在 `coverage`/`notes` 里列出，可覆盖项以计划返回的效果标记为准。
- `--env-file` 是兼容别名：Node 20+ 会先校验该路径，建议统一用 `--runtime-env-file`。
- 完整清单见 [docs/DOCKER-BUILD-SKILL.md](docs/DOCKER-BUILD-SKILL.md) 第 7 节。

## License

[MIT](LICENSE) © 2026 Kunyao Huang (huangky210)。可自由使用、修改、分发（保留版权与许可声明）。

## 文档索引

- [docs/DOCKER-BUILD-SKILL.md](docs/DOCKER-BUILD-SKILL.md) — 交付说明：安装、交互、故障恢复、三平台移植、已知边界、验证记录
- [docs/HOSTS.md](docs/HOSTS.md) — 四个宿主的目录、差异、验证步骤
- [skills/docker-build/SKILL.md](skills/docker-build/SKILL.md) — agent 协议与路由
- [skills/docker-build/references/stacks.md](skills/docker-build/references/stacks.md) — 各语言栈 Dockerfile 规则、依赖分层、包名映射
- [skills/docker-build/references/failure-playbook.md](skills/docker-build/references/failure-playbook.md) — 失败排查手册
- [LICENSE](LICENSE) — MIT 许可证
- [.github/workflows/ci.yml](.github/workflows/ci.yml) — GitHub Actions CI
