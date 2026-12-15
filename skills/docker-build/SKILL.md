---
name: docker-build
description: 自动打镜像（docker-build）：用户给一个代码目录或压缩包，工具扫描出打镜像需要的环境信息、逐项请用户确认，然后构建镜像、起容器冒烟、跑测试，最后给出结果。当用户说「帮我打个镜像 / 把这个项目 build 成 docker 镜像 / 部署镜像 / 打包成容器 / 这个代码能不能跑起来 / 构建失败帮我看看」时使用。支持 Node、Python、Go、静态站点，也支持用户已有的 Dockerfile；构建中途可以中断，遇到需要决策的地方会停下来问用户。
when_to_use: 用户给了代码目录或压缩包，想得到一个能跑的容器镜像；构建失败/冒烟失败需要定位原因；想先确认打镜像需要哪些环境信息再动手；需要把镜像导出成 tar 交付。
allowed-tools: Read Bash Glob Grep Write Edit
---

# 自动打镜像

给一个代码目录或压缩包，产出**能跑起来、并且验证过能跑**的镜像。

核心原则：**能推断的先填好并标出来源，推不出来的必须问用户，绝不编造。**

## 运行器：`tc` 在哪（各平台通用）

下文命令里的 `tc` 指**本技能目录下的 `bin/tc`**（跨平台 Node 启动器，不依赖 `/bin/sh`）。Windows 用 `bin\tc.cmd`。

| 宿主 | 用户级技能目录 | 项目级技能目录 |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/docker-build/` | `.claude/skills/docker-build/` |
| Codex CLI | `~/.codex/skills/docker-build/` | `.codex/skills/docker-build/` |
| Gemini CLI | `~/.gemini/skills/docker-build/` | `.gemini/skills/docker-build/` |
| DeepSeek Harness / 通用 agents | `~/.agents/skills/docker-build/` | `.agents/skills/docker-build/` |

- 如果 `tc` 已在 PATH：直接 `tc build ...`；否则用 **`<技能目录>/bin/tc build ...`**，或把 `<技能目录>/bin` 加进 PATH。
- 若技能是平台直接从 GitHub 读取的（技能目录里没有 `bin/tc`）：改用 `node <仓库>/bin/toolchain.mjs build ...`，或按仓库 README 先跑 `node bin/install-skill.mjs` 生成启动器。
- 工具链位置按顺序找：`DOCKER_BUILD_TOOLCHAIN_HOME`（兼容 `CONTRACT_TOOLCHAIN_HOME`）→ 当前目录向上找到的 `<项目>/toolchain/bin/toolchain.mjs` → 安装时记录的路径（`toolchain.json`）。换机器/搬迁后设置环境变量或重装即可。
- 前置条件：**Node ≥ 18**、**Docker CLI**（能 `docker build` / `docker run`）。本技能不重复实现引擎，只调用工具链。
- 安装/卸载（由人执行，agent 不需要自己装）：`node bin/install-skill.mjs --skill docker-build [--host dsh|claude|codex|gemini|all]`；卸载加 `--remove`。平台差异与步骤见工具链仓库 `docs/DOCKER-BUILD-SKILL.md`。

## 一、协议契约（照做即可，不用猜）

整条链路四个命令，每步都有明确的输入输出。**`--json` 模式不交互**（stdout 只有 JSON，人读信息走 stderr）；交互确认只能在终端里进行。

```bash
# ① 扫描：拿结构化计划（不构建）
tc build <路径> --dry-run --json
# ② 问用户：confirm/missing 必问；关键字段即使已识别也列出让用户可覆盖（一次问完）；
#    其它字段可逐项编辑，或直接用 --set key=value 覆盖任意字段
# ③ 构建：把用户确认/覆盖的值用参数传回去
tc build <路径> --yes --platform <平台> --port <端口> --tag <镜像名> --health <路径> ...
tc build <路径> --yes --set stackLabel="Node.js + Python" --set pythonPackages=fastapi,uvicorn --set systemPackages=curl,jq
# ④ 失败时按「失败 → 重跑参数」表换参数重跑
```

压缩包输入支持 `.zip / .tar / .tar.gz / .tgz / .tar.bz2 / .tar.xz`；monorepo 子目录里的栈会自动以子目录为栈根（`stackRoot`）构建。
**语言可以是多种**（如 `Node.js + Python`）；**依赖分前端/后端**（`frontendDeps` / `backendPackages` + Python 依赖、系统依赖），依赖清单与语言都能人工改；**所有字段都可以人工修改**（防扫描误判）。

**退出码**（脚本/agent 据此判断）：

| 退出码 | 含义 | 你该做什么 |
| --- | --- | --- |
| `0` | 成功（构建 + 冒烟 + 测试都过） | 告诉用户镜像名与结果 |
| `2` | 还缺必填信息（`missing` 没补） | 把缺的项问用户 |
| `3` | 构建 / 冒烟 / 测试失败 | 读 `nextSteps`，问用户或换参数重跑 |
| `130` | 用户中断（Ctrl+C） | 说明已清理，可重新开始 |
| `1` | 参数/路径/环境错误（如路径不存在、env 文件不存在） | 修参数后重跑 |

**`--dry-run --json` 的 stdout 结构**（人读信息在 stderr，stdout 只有 JSON）：

```json
{
  "ok": true, "stack": "node", "stackLabel": "Node.js + Python", "languages": ["Node.js", "Python"],
  "hasDockerfile": true, "stackRoot": "", "edited": [],
  "items": [{ "key": "port", "label": "服务端口", "group": "network", "groupLabel": "端口与网络",
              "value": 5320, "source": "Dockerfile 的 EXPOSE", "status": "ok", "required": true,
              "overridable": true, "keyField": true, "desc": "容器内监听端口，冒烟要用" }],
  "groups": [{ "id": "deps", "label": "依赖环境", "items": ["installCommand", "frontendDeps", "backendPackages", "pythonPackages", "systemPackages", "envNames", "backendDeps"] }],
  "healthCandidates": [{ "path": "/health", "file": "Dockerfile" }, { "path": "/api/health", "file": "src/server.mjs" }],
  "toConfirm": ["platform", "tag"], "missing": [],
  "notes": [], "ignoredOverrides": [], "coverage": { "scannedFiles": 549, "unparsed": [], "limitations": [] }
}
```

- `status`：`ok` 已确定 / `confirm` 有推测值要确认 / `missing` 必填但没有 / `skip` 可选且没有。
- `overridable: true`：**所有字段**都可人工修改（扫描可能误判）；`keyField: true` 的 6 个关键字段（`baseImage`、`startCommand`、`port`、`healthPath`、`platform`、`tag`）在交互式默认逐项询问，其余字段可逐项编辑或 `--set key=value`。
- `healthCandidates`：所有健康检查候选（推荐值仍是 `healthPath` 字段，排第一的是规范度最高的；`--health` 可换成任意候选或 `none`）。
- `languages`：扫描到的全部语言；`stackLabel` 是可改的多语言字符串（`A + B`）。`edited`：人工改过的字段，下游据此以人工值为准（如系统包/Python 包安装、重试时保留覆盖）。
- 缺必填时：退出码 `2`，stdout 也是 JSON：`{ "ok": false, "error": "NEED_INPUT", "blockers": [...], "missing": ["startCommand"], "toConfirm": [...] }`；路径等错误：退出码 `1`，stdout `{ "ok": false, "error": "..." }`。

**构建 `--json` 的输出结构**：

```json
{
  "ok": false, "failedAt": "smoke",
  "image": "kv-probe:latest", "imageId": "sha256:...", "sizeBytes": 123456,
  "steps": [{ "name": "冒烟检查", "status": "failed", "detail": "容器启动后退出（退出码 1）" }],
  "smoke": { "ok": false, "target": "/api/health", "detail": "HTTP 404" },
  "missingEnv": ["API_BASE", "API_KEY"],
  "containerState": { "status": "exited", "exitCode": 1 },
  "dockerfile": "# 自动生成的 Dockerfile 全文（没有自有 Dockerfile 时）",
  "nextSteps": ["准备一个 env 文件……用 --runtime-env-file <文件> 或 --env-file <文件> 重跑……"]
}
```

### 失败 → 重跑参数对照（非交互场景走这条）

agent 通常没有 TTY，所以**不要依赖交互提示**，用 `nextSteps` 里的参数重跑：

| 失败 | 判断依据 | 用这个参数重跑 |
| --- | --- | --- |
| 缺运行环境变量 | `missingEnv` 非空，日志出现「必须填写 / required env」 | 准备 env 文件（`KEY=VALUE`），`--runtime-env-file <文件>` 注入（**不要**把值打进镜像） |
| 容器启动后退出 | `containerState.status=exited` | 看容器日志：修 `--start`、补 `--runtime-env-file` |
| 运行中但健康检查不通 | `containerState.status=running` 且 `smoke.ok=false` | `--health <正确路径>`（可从 `healthCandidates` 选）；不确定就 `--health none` 用 TCP 探活；端口不对改 `--port` |
| 构建失败 | `failedAt=build` | 看 `buildLogTail` 与 `dockerfile`（自动生成时全文可见）：`--base` / `--install` / `--compile`；重试加 `--no-cache` 排除缓存 |
| 测试失败 | `failedAt=test` | 失败原样保留；修代码或确认 `--test`；测试容器会拿到 `--runtime-env-file` 注入的变量 |
| 用户要求先跳过探活 | — | `--skip-smoke`（报告会标明不保证可访问；仍会继续跑测试） |
| 扫描到不支持的生态（如只有 Java） | `notes` 里有「只支持 Node / Python / Go / 静态站点」 | 请用户提供 Dockerfile，或用 `--base` / `--start` 指定构建方式 |
| 源码里有 Dockerfile | `hasDockerfile=true` | 构建**完全按该 Dockerfile**；`--base/--install/--compile/--start` 不生效（计划里会给出 ⚠ 警告）。要改就改 Dockerfile，或删掉它让工具生成 |
| 要保留/清理镜像 | — | 加 `--save <f.tar>` 导出 tar；加 `--rm` 成功后删本地镜像（默认保留） |

> Node 20+ 的内置选项也叫 `--env-file`：路径写错时 Node 会在进入本工具前报 `node: <path>: not found`（退出码 9）。请优先用 **`--runtime-env-file`**；`--env-file` 仍兼容但仅在文件存在时可用。

## 二、怎么用（三步）

### 1. 先扫描，不要直接构建

```bash
tc build <代码目录或压缩包> --dry-run --json
```

`--json` 输出结构化计划，`--dry-run` 保证不真的构建。人读模式会按 7 个模块分组展示（源码与运行时 / 依赖环境 / 构建参数 / 端口与网络 / 健康检查 / 平台与镜像 / 验证），每项带来源，健康检查会列出全部候选。

### 2. 把要确认的项汇总问用户（一次问完，不要一项一项问）

- **`confirm` 和 `missing` 必须问**；
- **关键字段即使 `status=ok` 也要列出来**（让用户能覆盖）：基础镜像 `baseImage`、启动命令 `startCommand`、服务端口 `port`、健康检查 `healthPath`、目标平台 `platform`、镜像名 `tag`；
- **所有字段都能改**：依赖（`frontendDeps` 前端 / `backendPackages` 后端 / `pythonPackages` / `systemPackages` / `envNames`）、语言（`stackLabel` 可多语言）、装依赖/编译/测试命令、基础镜像、端口、健康检查、平台、镜像名、扫描覆盖等；Web 上全部是输入框（依赖在前端/后端两个折叠面板里），CLI 交互可选「逐项修改其它字段」或 `--set key=value`；
- 每项说清：**是什么、工具猜的值、猜测依据**；健康检查有多个候选时把候选列出来让用户选（或填 `none` 用 TCP）。

推荐表达：

> 我扫了一下，打这个镜像需要确认 4 项（其余已自动识别，关键字段也可以改）：
> 1. **目标平台**：猜的是 `linux/amd64`（部署机常见）——你的服务器是什么架构？
> 2. **启动命令**：猜的是 `npm run start`（package.json 的 start 脚本）——对吗？
> 3. **健康检查**：找到了 3 个候选：`/health`（Dockerfile）、`/api/health`、`/v1/health`，默认用 `/health`——选哪个？不确定就填 `none`。
> 4. **基础镜像**：`node:22-bookworm`（你的 Dockerfile 里写的）——要换吗？

用户给了答案就跳过；用户说「都按你猜的」，直接用推断值。
**交互式直接构建**时（终端 TTY、不加 `--yes`），CLI 会按上面顺序逐项问：回车接受当前值，输入新值即覆盖，健康检查可输候选编号。

### 3. 用确认过的值构建

```bash
tc build <路径> --yes --platform linux/amd64 --port 5320 --tag my-svc:1.0 --health /health
# 扫描错了？任意字段都能用 --set 改（列表用逗号；--set source=<新路径> 等于换源码重扫）
tc build <路径> --yes --set stackLabel="Node.js + Python" --set pythonPackages=fastapi,uvicorn --set systemPackages=curl,jq
```

人工修改会真正生效：`pythonPackages` 决定 pip 装什么（有 requirements 清单时默认按清单；人工改过后以人工清单为准）、`systemPackages` 决定 apt/apk 装什么、`stackLabel`/`frontendDeps`/`backendPackages`/`envNames`/`backendDeps`/`scanCoverage` 用于确认与记录；`source` 改成新路径会重新扫描。

一次构建包含四步（任一步失败都会停并给出原因 + 日志）：

| 步骤 | 做什么 |
| --- | --- |
| 准备上下文 | 源码只读复制到临时目录；没有 Dockerfile 就按扫描结果生成一个（含系统包/Python 依赖安装） |
| 构建镜像 | `docker build`，自动加 `--platform` |
| 冒烟检查 | 起容器 → 请求健康路径（或 TCP 探活 + 检查容器内端口监听）→ 不通就打印容器日志 |
| 运行测试 | 有测试命令就在容器里跑（会注入运行时 env，不进镜像） |

**失败后交互式决策**（TTY 下）：缺 env → 给 env 文件重试；冒烟失败 → 改健康路径重试 / 忽略探活继续跑测试（`--skip-smoke`，测试照跑）/ 结束；构建失败 → `--no-cache` 重试 / 结束；测试失败 → 保留失败结束。

## 三、字段清单（7 个模块）

**源码与运行时**（源码、语言/运行时、扫描覆盖）→ **依赖环境**（装依赖、**前端依赖**、**后端依赖包**、Python 依赖、系统依赖、运行时环境变量、后端依赖核查）→ **构建参数**（基础镜像、编译、启动命令）→ **端口与网络**（服务端口）→ **健康检查** → **平台与镜像**（目标平台、镜像名）→ **验证**（测试命令）。

- 依赖在 Web 上拆成「前端依赖 / 后端依赖」两个**可折叠面板**（点开可查看/修改/确认全部）：前端依赖 = Node 前端包/构建工具；后端依赖 = Node 后端包 + Python/Go/Java/Ruby/PHP/Rust/.NET 的包；Python 依赖与系统依赖是实际装进镜像的清单。
- 依赖归类的启发式：先按常见前端/后端包名单，判断不了时看项目有没有前端源码（有→前端，没有→后端）；分类不准可直接改两边清单。
- **全部字段可人工修改**（防扫描误判）；表格里「参数」列是常用快捷写法，任意字段都可用 `--set key=value`。

| 字段 | 参数 | 工具怎么推断 | 备注 |
| --- | --- | --- | --- |
| 语言/运行时 | `--languages` / `--set stackLabel=…` | 主栈 + 分析到的全部生态，多语言合成为 `Node.js + Python` | 可改；不支持的生态会明确提示 |
| 基础镜像 | `--base` | 按栈推断；**有 Dockerfile 时以 FROM 为准**；检测到 apt 系统包时 Node 改用 `node:<N>-bookworm` | 可覆盖 |
| 装依赖 | `--install` | 锁文件：npm ci / pnpm / yarn / pip / go mod | 可留空 |
| 前端依赖 | `--frontend-deps` / `--set` | Node 前端包与构建工具（优先常见名单；其余按是否有前端源码归类） | 可改/清空 |
| 后端依赖包 | `--backend-packages` / `--set` | Node 后端包 + Python/Go/Java/Ruby/PHP/Rust/.NET 包 | 可改/清空 |
| 编译 | `--compile` | `package.json` 的 `build` 脚本 | 可留空 |
| 启动命令 | `--start` | `scripts.start` / `main.py` / go 产物 / Dockerfile CMD / compose / Procfile | 可覆盖 |
| 服务端口 | `--port` | Dockerfile EXPOSE / compose / 源码 `PORT \|\| 8080`、`.listen(3000)` / `.env` | 可覆盖 |
| 健康检查 | `--health` | Dockerfile HEALTHCHECK、源码路由（含 health/ready/live/ping/status），按规范度排序；候选全列出 | 可覆盖；`none`＝TCP 探活 |
| 测试命令 | `--test` | `test` 脚本 / 有 `tests/` 用 pytest | 可留空 |
| 运行时环境变量 | `--env` | 扫 JS/Python/Go/Java 读取点、Dockerfile ENV、compose、`.env*`（**只记名字，不收集值**） | 可留空 |
| Python 依赖 | `--python-packages` / `--set` | 子目录里的 `requirements*.txt` / `pyproject.toml` / `Pipfile` / `environment.yml` / `setup.py`；Dockerfile `pip install` 兜底 | 可改；自动装进生成的 Dockerfile（人工改过后以人工清单为准） |
| 系统依赖 | `--system-packages` / `--set` | Dockerfile / 脚本里的 `apt-get` / `apk` / `yum` 安装 | 可改（人工清单为准）；同族自动装；常见跨发行版包名翻译（`python3-pip`↔`py3-pip` 等）；翻译不了的写进 Dockerfile 注释 |
| 后端依赖核查 | — | 主栈之外的依赖生态（Python / Go / Java / Ruby / PHP / Rust / .NET），含子目录 | 没有时明确写「已核查，无后端依赖」 |
| 扫描覆盖 | — | 盘点文件数、语言、未解析项、跳过目录 | 未解析项同时写进 `notes` |
| 目标平台 | `--platform` | 默认 `linux/amd64`（永远标 confirm） | 可覆盖；**必须问** |
| 镜像名 | `--tag` | `package.json` 的 name + version | 可覆盖；问或按项目名 |

**永远不要**替用户决定目标平台；**永远不要**向用户索要环境变量的值（密钥不该进镜像，只在运行时注入）。

## 四、需要停下来问用户的时机

| 时机 | 怎么处理 |
| --- | --- |
| 计划里有 `missing` | 必须问，不能猜着往下跑 |
| 计划里有 `confirm` 或关键字段 | 汇总问一次（见上），带上工具猜的值、来源、健康候选 |
| 冒烟失败 | 把容器日志贴给用户，问：给 env 文件重试 / 改健康路径重试 / 忽略探活继续跑测试 / 结束 |
| 构建失败 | 贴构建日志尾部（`buildLogTail`）与自动生成的 `dockerfile`，问：无缓存重试 / 结束 |
| 测试失败 | 原样报告，不要当通过 |
| 用户中途要停 | `Ctrl+C` / `SIGTERM`：退出码 130，自动停掉冒烟容器、杀 docker build、删临时上下文（`abortBuild()` 幂等） |

中断后重新开始是安全的——工具不写用户源码目录，每次构建都从干净上下文开始。

## 五、常见失败与处理

| 现象 | 常见原因 | 怎么修 |
| --- | --- | --- |
| `COPY failed: ... not found` | 依赖文件不在上下文里 | 检查锁文件/依赖文件是否存在、是否被 `.dockerignore` 排除 |
| 构建很慢 / 巨大 | 把 `node_modules`、`.git`、`dist` 带进上下文 | 工具生成默认排除项并**合并**你源码里的 `.dockerignore`，不会覆盖你的规则 |
| 冒烟失败但日志显示服务在跑 | 健康路径 / 端口不对 | 从 `healthCandidates` 换一个，或 `--health none` 先用 TCP 确认端口 |
| 端口连不上 | 监听 `127.0.0.1` 而非 `0.0.0.0`，或 `--port` 不对 | 改启动参数绑 `0.0.0.0`，或核对 `--port` |
| 容器立刻退出 | 缺 env / 缺配置 / 启动命令错 | 看容器日志；`--runtime-env-file` 注入运行时变量；修 `--start` |
| 系统包没装上 | 基础镜像与包管理器不匹配、包名无法翻译 | 换同族基础镜像（如 `--base node:22-bookworm` 配 apt 包）；Dockerfile 注释会列出没装的包 |
| arm 机器上构建 amd64 很慢 | 需要模拟 | 明确告知模拟开销；本地验证用 `linux/arm64` |
| 测试失败 | 真实失败 | **原样保留，不要当成通过**；把失败项告诉用户 |

详细排查见 [references/failure-playbook.md](references/failure-playbook.md)，各栈 Dockerfile 生成规则见 [references/stacks.md](references/stacks.md)。

## 六、Web 端（可选）

`tc build-serve`（默认 `http://127.0.0.1:4820`）把同一套交互搬到浏览器：填/上传源码 → 扫描 → 确认页 → 构建（实时日志 + 步骤）→ 失败决策（注入 env / 改健康路径 / 跳过探活继续 / 结束）→ 中断。

确认页：**所有字段都是可编辑输入框**（改过的字段才作为人工覆盖提交）；语言是**多选 chips + 可编辑文本**（如 `Node.js + Python`）；依赖环境拆成**可折叠的「前端依赖 / 后端依赖」面板**（展开后可查看、增删、确认全部）；健康检查列出候选可点选；平台是下拉；改「源码」后构建会按新路径重新扫描。支持**在浏览器上传压缩包**（`.zip/.tar/.tar.gz/.tgz/.tar.bz2/.tar.xz`，落临时目录，任务结束后清理），也支持直接填本机路径。只监听本机，接口只接受本机请求。

## 七、什么时候不要用这个技能

| 用户要的事 | 为什么不适用 | 改用 |
| --- | --- | --- |
| 只改代码、修 bug、加功能 | 本技能只负责把现有代码打成镜像并验证 | 直接改代码；改完再回来构建 |
| 要部署到线上 / 配 K8s / 改基础设施 | 本技能止于「镜像 + 冒烟验证」 | 部署由用户的发布流程处理 |
| 要打包交付给第三方（含交付清单/校验和） | 那是交付流水线的事 | 用 `algorithm-delivery` 技能或 `project-packaging` |
| 只是问概念、不想真构建 | 不需要跑命令 | 直接回答，或 `tc build --dry-run` 只看计划 |

## 八、不要做的事

1. **不要跳过确认直接构建**：`confirm` 项没问过就构建，等于拿用户的部署环境赌博。
2. **不要编造环境事实**：端口、启动命令、健康路径只要没有依据，就必须问。
3. **不要索要密钥**：环境变量只记名字。
4. **不要把失败写成通过**：构建失败、冒烟失败、测试失败都要如实报告退出码和日志。
5. **不要往用户代码目录写东西**：所有生成物（Dockerfile、.dockerignore、上下文）都在临时目录。
6. **不要未经同意删镜像**：清理本地镜像只在用户明确要求时（`--rm`）。
