# docker-build 技能交付说明

> 给一个代码目录或压缩包 → 扫描 → 逐项确认/覆盖 → 构建镜像 → 起容器冒烟 → 跑测试 → 失败停下询问。
> 可作为 agent 技能装到 **Gemini CLI / Codex CLI / Claude Code / DeepSeek Harness**，也可直接用 CLI 或 Web 界面。
>
> 交互要点：**所有字段都可人工修改**（防扫描误判）；**语言支持多种**（如 `Node.js + Python`）；**依赖分前端/后端两个可折叠面板**，点开可查看、增删、确认全部。

## 1. 交付物

| 交付物 | 位置 | 作用 |
| --- | --- | --- |
| 技能目录 | `skills/docker-build/` | `SKILL.md`（交互协议与路由）+ `references/stacks.md`（各栈 Dockerfile 规则）+ `references/failure-playbook.md`（失败排查）；也是各宿主安装的源 |
| 跨平台启动器模板 | `bin/tc-launcher.mjs` | 安装后生成 `<技能目录>/bin/tc`（Node，macOS/Linux）与 `bin/tc.cmd`（Windows） |
| 安装器 | `bin/install-skill.mjs` | 把技能装到 `~/.claude/skills`、`~/.codex/skills`、`~/.gemini/skills`、`~/.agents/skills`；支持 `--host`、`--remove`（`--skill docker-build` 兼容写法） |
| CLI | `bin/toolchain.mjs` → `src/imagebuild/cli.mjs` | `tc build`（交互式/非交互式）、`tc build-serve`（Web） |
| 扫描/规划/构建 | `src/imagebuild/{analyze,scan,plan,dockerfile,build,web}.mjs` | 项目盘点 → 计划 → Dockerfile → 构建 → 冒烟 → 测试 |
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

### 4.1 直接 CLI（人在终端里）

```bash
tc build ./my-service            # 交互式：扫描 → 逐项确认/覆盖 → 构建 → 冒烟 → 测试 → 失败决策
tc build ./my-service --dry-run  # 只扫描看计划，不构建
```

交互式第一轮逐项显示**自动推断值、来源与可覆盖提示**：6 个关键字段（基础镜像/启动命令/端口/健康检查/平台/镜像名）+ `confirm`/`missing`；健康检查若有多个候选会全部列出（可输编号/路径/`none` 用 TCP）。随后会问「还要逐项查看/修改其它字段吗」，选 y 可逐项改**语言、前端/后端依赖、Python/系统依赖、环境变量、测试命令、扫描覆盖等全部字段**；非交互用 `--set key=value` 可覆盖任意字段。失败后停下询问：

- 冒烟失败（缺 env）：给 env 文件重试（`KEY=VALUE`，不进镜像）
- 冒烟失败：改健康路径重试 / 忽略探活继续跑测试（`--skip-smoke`，测试照跑）/ 结束
- 构建失败：`--no-cache` 重试 / 结束
- 测试失败：保留失败结束

`Ctrl+C` 随时中断：退出码 130，停容器、杀 `docker build`、删临时上下文。

### 4.2 非交互 / agent 协议

`--json` 模式**不交互**（stdout 只有 JSON，人读信息走 stderr）：

```bash
tc build <路径> --dry-run --json               # 拿结构化计划（items/groups/healthCandidates/overridable/coverage）
tc build <路径> --yes --port 5320 --tag svc:1  # 用确认后的值构建
tc build <路径> --yes --json                   # 构建结果 JSON；缺必填时退出码 2 + {ok:false,error:"NEED_INPUT",...}
```

关键字段可用参数覆盖：`--base`（基础镜像）、`--start`（启动命令）、`--port`、`--health`（候选路径或 `none`）、`--platform`、`--tag`；运行时变量用 `--runtime-env-file <env 文件>`（`--env-file` 为兼容别名，但 Node 20+ 会先校验它）；其它：`--install`、`--compile`、`--test`、`--env`（变量名）、`--skip-smoke`、`--no-cache`、`--save f.tar`、`--rm`。

**任意字段覆盖**：`--set key=value`（可重复）可改语言 `stackLabel`、`frontendDeps`、`backendPackages`、`pythonPackages`、`systemPackages`、`envNames`、`scanCoverage`、`backendDeps`、`source`（换源码重扫）等；高频快捷参数：`--languages`、`--frontend-deps`、`--backend-packages`、`--python-packages`、`--system-packages`。人工改过的 `pythonPackages`/`systemPackages` 会成为 Dockerfile 安装依据（见 `references/stacks.md`）。

失败 → 重跑参数对照、JSON 字段契约、退出码（0/2/3/130/1）见 `SKILL.md` 与 `references/failure-playbook.md`。

### 4.3 Web 界面

```bash
tc build-serve            # 默认 http://127.0.0.1:4820
tc build-serve --port 4830
```

- 输入：填本机路径，或**在浏览器上传压缩包**（`.zip/.tar/.tar.gz/.tgz/.tar.bz2/.tar.xz`，上限 512MB，落临时目录，任务链结束或 2 小时过期清理）
- 确认页：按 7 个模块分组；**所有字段都是可编辑输入框**（只提交与扫描结果不同的字段）；**语言**为多选 chips + 可编辑文本（`Node.js + Python`）；**依赖环境**拆成可折叠的「前端依赖 / 后端依赖」面板（点开查看、增删、确认全部）；健康检查候选可点选；平台为下拉；改「源码」后按新路径重新扫描；显示扫描覆盖与未解析项
- 构建：实时日志 + 步骤状态；失败决策按钮（注入 env / 改健康路径 / 跳过探活继续 / 结束）；「中断」按钮（停容器、杀构建、删上下文）
- 只监听 `127.0.0.1` 且校验本机 Origin；任务表在内存、日志走 SSE；接口：`/api/plan`、`/api/build`、`/api/upload`、`/api/jobs/:id`、`/api/jobs/:id/events|cancel|decide`

## 5. 故障恢复

| 现象 | 怎么处理 |
| --- | --- |
| 构建失败 | 看 `buildLogTail` 与自动生成的 `dockerfile`（JSON 里都有）；按提示改 `--base/--install/--compile`，或 `--no-cache` 重试 |
| 冒烟失败 · 容器退出 | 看 `containerState.exitCode` 与容器日志；补 `--runtime-env-file`、修 `--start` |
| 冒烟失败 · 容器在跑但不通 | 从 `healthCandidates` 换路径（`--health`）或 `--health none`；核对 `--port` |
| 测试失败 | 原样保留；修代码或换 `--test`；测试容器会拿到 env 文件里的运行时变量 |
| 缺环境变量 | 准备 `smoke.env`（`KEY=VALUE`），`--runtime-env-file smoke.env` 重跑；**值不进镜像** |
| 系统包没装 | Dockerfile 注释会列出无法翻译的包；换同族基础镜像（apt 包配 `--base node:22-bookworm`/`python:3.12-slim`，apk 包配 alpine） |
| 用户中断 | `Ctrl+C` 后自动清理；直接重新开始即可，不会残留半成品 |
| 找不到工具链 | 设置 `DOCKER_BUILD_TOOLCHAIN_HOME` 指到本仓库目录（含 `bin/toolchain.mjs`），或把仓库放到项目 `toolchain/`，或重装 |
| 安装后宿主不识别 | 确认装到了该宿主的 `skills/` 目录（见 HOSTS.md）；Gemini 工作区技能需 `/trust` 工作区；重启会话 |
| 想卸载 | `node bin/install-skill.mjs --remove`（或 `--remove --host gemini`） |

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
- 额外 frontmatter 字段（`when_to_use`、`allowed-tools`）是可选的，不支持的宿主会忽略，不会报错。
- 三个平台装出来的内容与 DSH 逐字节一致（同一安装器、同一模板、同一 references）。

## 7. 已知边界与处理结论

| # | 边界 | 结论 | 实际影响与规避 |
| --- | --- | --- | --- |
| ① | 健康检查候选只有规范度最高的进计划字段 | **已修复** | 全部候选作为 `healthCandidates` 进 CLI JSON / Web payload；`扫描` 输出列出候选；CLI 交互可输编号/路径/`none`；Web 可点选；`--health` 可覆盖 |
| ② | 跨发行版系统包名无法自动翻译 | **部分修复** | ① 扫描到 apt 系统包且无 apk 包时，Node 默认基础镜像自动改用 Debian 系（`node:<N>-bookworm`），apt 包直接安装；② 显式跨族时用常见包名映射（`python3-pip`↔`py3-pip` 等）；③ 映射不了的包不硬装，在 Dockerfile 注释列出。**剩余边界**：小众/发行版特有包仍需用户换同族 `--base` 或自带 Dockerfile |
| ③ | Web 只接受本机路径，不能浏览器上传 | **已修复** | 新增 `/api/upload`（multipart，落临时目录）与页面文件选择控件；支持 zip/tar/tar.gz/tgz/tar.bz2/tar.xz，上限 512MB，任务链结束/2 小时清理 |
| ④ | Node 20+ 内置 `--env-file` 与工具参数同名 | **已规避** | 新增规范参数 `--runtime-env-file`；`--env-file` 保留兼容，但路径写错时 Node 会先报 `node: <path>: not found`（退出码 9）——文档已注明 |
| ⑤ | 只自动生成 Node / Python / Go / 静态站点的 Dockerfile | 保留边界 | Java/Ruby/PHP/Rust/.NET 只识别不生成；`notes` 明确提示，需用户提供 Dockerfile 或 `--base`/`--start` |
| ⑥ | 不支持 compose/K8s 编排与多服务一键起 | 保留边界 | 本技能止于单镜像 + 单容器冒烟；多服务请用户自行 compose |
| ⑦ | Web 任务表在内存、无鉴权（仅本机 Origin 校验） | 保留边界 | 单机单用户工具；重启丢任务历史；不要暴露到公网 |
| ⑧ | 测试命令在构建后的临时容器里跑，不等同完整 CI | 保留边界 | 失败原样报告；复杂集成测试仍由用户 CI 负责 |
| ⑨ | Docker Hub / 网络瞬态抖动 | 已缓解 | `docker build` 遇 registry EOF / 超时 / 429 等瞬态错误自动重试一次；仍失败按构建失败处理并给出日志。离线环境请先把基础镜像拉到本地 |

## 8. 审计与验证记录

自动审计：`node scripts/audit-skill.mjs`（41 项，8 个维度：结构 / 元数据 / 触发条件 / 安装 / 交互契约 / 错误处理 / 文档 / 可移植性）；审计会检查本机已安装宿主的内容一致性，因此在干净环境先跑一次 `node bin/install-skill.mjs` 再审计。

| 验证项 | 结果 |
| --- | --- |
| 全量测试 `node --test tests/*.test.mjs` | **83/83 通过**（0 skipped；在 clone 下来的仓库目录内运行；无 Docker 时真实构建用例会自动跳过） |
| skill 审计 `node scripts/audit-skill.mjs` | **41/41，0 缺口**（安装到四宿主后） |
| 宿主一致性 | `~/.claude`、`~/.codex`、`~/.gemini`、`~/.agents` 四份逐字节一致（SKILL.md / references / bin/tc / bin/tc.cmd） |
| CLI 交互 E2E（伪 TTY） | 逐项确认并覆盖关键字段（健康候选编号→`/api/health`、tag、平台）构建成功；选择「逐项修改其它字段」改语言（多语言）/前端依赖/环境变量/测试命令并构建成功；失败后「忽略探活继续」真正重跑并跑测试；缺 env 时给 env 文件重试成功 |
| Web 交互 E2E（headless Chrome + CDP） | 扫描多语言项目（`Node.js + Python`）→ 语言 chips 点选 Go 成 `Node.js + Python + Go`、展开前端/后端依赖面板（react / express+fastapi+uvicorn / Python 清单）、清空 Python 依赖、改 `装依赖` 为 `echo skip-deps`、改环境变量、点选健康候选 `/api/health`、改 tag 与平台 → 构建成功；Dockerfile 验证人工覆盖生效（`类型：Node.js + Python + Go`、`RUN sh -c "echo skip-deps"`、无 pip/requirements）；**改源码路径**后按新源码重扫（tag 从 `other-web-e2e:1.0.0` 变 `other2-web-e2e:3.0.0`、冒烟 `/health`）；浏览器上传 `.tar.gz`→自动扫描并显示多语言/依赖面板；失败决策面板（retry-env/retry-health/skip-smoke/abort）→跳过探活后重跑并测试通过；「中断」清理；页面 0 异常 |
| 本仓库自包含验证 | 从 GitHub clone → 临时 HOME 安装四宿主 → 审计 41/41 → 四宿主启动器各自 dry-run 示例成功；仓库零外部依赖（无需 `npm install`）；示例 `examples/hello-api` 的扫描/构建用例通过 |
| CI（GitHub Actions） | `.github/workflows/ci.yml`：Ubuntu 上预拉 `node:22-alpine` → 全量 83 项测试 → 四宿主安装 + 41 项审计 → CLI 冒烟；Ubuntu / macOS / Windows 三平台跑安装 + 审计 + 技能打包/可移植性测试（无需 Docker）。**已验证通过**（4 个 job 全绿） |
| 许可证 | MIT（[LICENSE](../LICENSE)）；`package.json` 声明 `"license": "MIT"` |
| 浏览器交互 E2E 说明 | 以上 CLI/Web E2E 在完整开发仓库上跑过；本仓库保留同一套引擎与测试（项目专属用例已移除，改为自包含 fixture，`node --test` 可在任意 clone 目录独立运行） |
| 收尾清理 | 自测镜像、`tc-smoke-*` 容器、临时目录、Docker 构建缓存清理；不动其它项目的镜像/交付包/在用容器 |
