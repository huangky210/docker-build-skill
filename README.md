# docker-build-skill · 自动打镜像

[![CI](https://github.com/huangky210/docker-build-skill/actions/workflows/ci.yml/badge.svg)](https://github.com/huangky210/docker-build-skill/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

给一个代码目录或压缩包，**扫描 → 逐项确认/覆盖 → 构建镜像 → 起容器冒烟 → 跑测试**；失败时停下告诉你卡在哪、下一步怎么改。
可作为 agent 技能装到 **Gemini CLI / Codex CLI / Claude Code / DeepSeek Harness**，也可以直接当 CLI 或本机 Web 页面用。

- 仓库：<https://github.com/huangky210/docker-build-skill>
- 技能协议：[skills/docker-build/SKILL.md](skills/docker-build/SKILL.md)
- 交付/移植说明：[docs/DOCKER-BUILD-SKILL.md](docs/DOCKER-BUILD-SKILL.md) · 宿主差异：[docs/HOSTS.md](docs/HOSTS.md)

## 它能做什么

- **自动推断**：语言/运行时、基础镜像、装依赖/编译/启动命令、服务端口、健康检查、目标平台、镜像名、测试命令……每一项都标出来源。
- **所有字段都能人工修改**（防扫描误判）：Web 确认页每行都是输入框（只提交你改过的字段）；CLI 交互可逐项改；非交互用 `--set key=value` 覆盖任意字段。
- **语言支持多种**：如 `Node.js + Python`；Web 用多选 chips + 可编辑文本。
- **依赖分前端/后端**：`前端依赖` / `后端依赖包` 两个可折叠面板（点开查看、增删、确认全部）；`Python 依赖`、`系统依赖` 是实际装进镜像的清单，人工改过后以人工清单为准。
- **健康检查候选全部暴露**：`healthCandidates` 进 JSON / Web / 文档，交互可输候选编号或路径；也可 `--health none` 用 TCP 探活。
- **失败会交代**：构建失败贴构建日志、冒烟失败贴容器日志、测试失败原样保留，并给出 `nextSteps`；交互/Web 可「给 env 文件重试 / 改健康路径 / 忽略探活继续跑测试 / 无缓存重试 / 结束」。
- **真实验证**：起容器做健康检查（HTTP 或 TCP 监听确认），再在临时容器里跑测试命令。
- **Web 界面上传压缩包**：zip/tar/tar.gz/tgz/tar.bz2/tar.xz（≤512MB），展开确认页、实时日志、失败决策、中断。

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

装好后各宿主目录（内容逐字节一致）：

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
~/.gemini/skills/docker-build/bin/tc --help | head -3
~/.gemini/skills/docker-build/bin/tc build examples/hello-api --dry-run --json | head -c 300
```

## 使用方式

### 1）在 Gemini CLI / Codex CLI / Claude Code / DSH 里（对话式确认）

在宿主会话里说：

> 帮我给 `/path/to/你的项目` 打个镜像，先扫描给我确认

agent 会按 `SKILL.md` 协议执行：`--dry-run --json` 扫描 → 把待确认项/健康候选汇总问你 → 用 `--yes --json` 构建 → 失败时按 `failure-playbook.md` 重试或告诉你下一步。
**所有字段都可改**（语言、前端/后端依赖、Python/系统依赖、环境变量、命令、端口、平台、镜像名、扫描覆盖等）；**不要向 agent 提供密钥值**（只给变量名，运行时用 env 文件注入）。
默认**没有**工具自带的交互页面：确认发生在宿主对话里；想要页面见下面 Web 或自己终端跑交互式 CLI。

### 2）CLI（终端交互式）

```bash
~/.gemini/skills/docker-build/bin/tc build ./my-service            # 扫描 → 逐项确认/覆盖 → 构建 → 冒烟 → 测试 → 失败决策
~/.gemini/skills/docker-build/bin/tc build ./my-service --dry-run  # 只看计划，不构建
```

（也可以不装技能：`node bin/toolchain.mjs build ./my-service`；或把 `<技能目录>/bin` 加进 PATH 后直接用 `tc`。）

第一轮问 6 个关键字段（基础镜像/启动命令/端口/健康检查/平台/镜像名）+ `confirm`/`missing`；随后问「还要逐项查看/修改其它字段吗 [y/N]」，选 `y` 可改其余全部字段。
失败后菜单：给 env 文件重试 / 改健康路径重试 / 忽略探活继续跑测试 / 无缓存重试 / 结束。

### 3）非交互 / agent 协议（`--json` 不交互）

```bash
TC=~/.gemini/skills/docker-build/bin/tc

$TC build ./my-service --dry-run --json
$TC build ./my-service --yes --json --platform linux/amd64 --port 5320 --tag svc:1.0 --health /health
$TC build ./my-service --yes --json --runtime-env-file smoke.env

# 任意字段覆盖（列表用逗号；--set source=<新路径> 等于换源码重扫）
$TC build ./my-service --yes --json --set stackLabel="Node.js + Python" \
    --set pythonPackages=fastapi,uvicorn --set systemPackages=curl,jq
```

- 退出码：`0` 成功；`2` 缺必填（`NEED_INPUT`）；`3` 构建/冒烟/测试失败；`1` 参数/路径错误；`130` 中断。
- 常用参数：`--base --start --port --health --platform --tag`（关键字段）、`--install --compile --test --env`、`--languages --frontend-deps --backend-packages --python-packages --system-packages`、`--save f.tar`、`--rm`、`--skip-smoke`、`--no-cache`。
- 详细字段/JSON 契约/失败重跑表见 [skills/docker-build/SKILL.md](skills/docker-build/SKILL.md) 与 [references/failure-playbook.md](skills/docker-build/references/failure-playbook.md)。

### 4）Web 界面（可选，本机）

```bash
~/.gemini/skills/docker-build/bin/tc build-serve        # 默认 http://127.0.0.1:4820
node bin/toolchain.mjs build-serve --port 4830          # 不装技能也能起
```

浏览器打开地址：填本机路径或**上传压缩包** → 分组确认页（**所有字段可改**、**语言多选**、**依赖「前端依赖 / 后端依赖」可折叠面板**、健康候选点选、平台下拉、改源码重扫）→ 实时构建日志 → 失败决策 / 中断。
页面只监听 `127.0.0.1`；不会自动打开浏览器；远程机器用 SSH 隧道（`ssh -L 4820:127.0.0.1:4820 user@host`）。

![Web 确认页：全字段可改、语言多选、前后端依赖折叠](docs/build-web-groups-2026-12-14.png)

![Web 失败决策](docs/build-web-2026-12-14.png)

### 示例

`examples/hello-api` 是一个最小 Node 服务（`/health` + `PORT`），可直接试：

```bash
node bin/toolchain.mjs build examples/hello-api --dry-run --json
node bin/toolchain.mjs build examples/hello-api --yes --platform linux/arm64 --tag hello-api:test
```

## 测试与审计

```bash
node --test tests/*.test.mjs       # 83 项；无 Docker 时真实构建用例会自动跳过
node bin/install-skill.mjs         # 审计前先装到本机宿主（审计会检查四宿主内容一致）
node scripts/audit-skill.mjs       # 41 项：结构/元数据/触发/安装/交互契约/错误处理/文档/可移植性
```

**CI（GitHub Actions）**：`.github/workflows/ci.yml`

- `Tests & audit (Ubuntu, Node 22)`：预拉 `node:22-alpine` → 全量 83 项测试（真实构建/冒烟/测试）→ 安装四宿主 + 41 项审计 → CLI 冒烟。
- `Portability (ubuntu / macos / windows, Node 22)`：创建宿主目录 → 安装技能 → 审计 → 技能打包与可移植性测试（无需 Docker）；验证 Windows `tc.cmd`/路径注入与 macOS/Linux 的 Node 启动器。

最近一次运行：**4 个 job 全部通过**（Ubuntu 全量测试 + 审计；macOS / Windows / Linux 可移植性）。CI 失败时会把失败摘录写进 job 的 Annotations，便于定位。

- `tests/imagebuild*.test.mjs`：扫描、计划、分组、Dockerfile 生成、真实构建/冒烟/测试、失败决策、交互式伪 TTY、多语言/依赖分层/全字段覆盖、TCP 探活、真实样例。
- `tests/build-web.test.mjs`：Web API（计划/构建/失败重试/上传/中断）与页面静态检查。
- `tests/skill-packaging.test.mjs` / `tests/skill-portability.test.mjs`：技能打包/审计、四宿主安装与逐字节一致、Node 启动器解析顺序、文档链接与平台说明。
- 真实构建用例覆盖 Node / Python / Go / 静态站点 / 已有 Dockerfile / 压缩包；需要本机 Docker 与可用基础镜像。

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

- 自动生成 Dockerfile 只覆盖 Node / Python / Go / 静态站点；其它生态只识别并提示（可用已有 Dockerfile 或 `--base`/`--start`）。
- 跨发行版系统包只翻译常见包名（apt↔apk），其余写入 Dockerfile 注释；小众包请换同族 `--base` 或自带 Dockerfile。
- 不支持 compose/K8s 多服务编排；测试步骤不等同完整 CI；Web 为单机工具（无鉴权、任务表在内存、上传 2 小时过期）。
- 扫描是静态启发式（不执行代码）；未解析项会在 `coverage`/`notes` 里列出，所有字段可人工修正。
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
