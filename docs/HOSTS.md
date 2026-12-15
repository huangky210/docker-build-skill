# 在 Gemini CLI / Codex / Claude Code / DSH 中使用

四个宿主都读取 `skills/<名字>/SKILL.md`（frontmatter：`name` + `description`），所以**同一份技能目录**可以同时安装到四处。
Gemini CLI 与 Codex 还认 `.agents/skills/` 作为别名；本仓库的安装器会把技能分别装进每个宿主的原生目录，保证内容逐字节一致。

本仓库结构：`skills/docker-build/` 是技能源目录（`SKILL.md` + `references/`），`bin/` 是安装器与启动器模板。安装器把它装成各宿主的 `skills/docker-build/`。

## 从 GitHub 获取并安装

```bash
git clone https://github.com/huangky210/docker-build-skill.git
cd docker-build-skill

node bin/install-skill.mjs                        # 装到所有已存在的宿主（dsh/claude/codex/gemini）
node bin/install-skill.mjs --host gemini          # 只装一个：dsh | claude | codex | gemini
node bin/install-skill.mjs --remove               # 卸载
# --skill docker-build 可写可不写（本仓库只有这一个技能，默认就是它）
```

也可以不装技能、直接用 CLI：`node bin/toolchain.mjs build <代码目录> --dry-run`；或把本仓库放在目标项目的 `toolchain/` 下，启动器会自动发现。

安装器只往**已存在**的宿主根目录装（`~/.claude` 不存在就跳过并在输出里说明）；`~/.gemini`、`~/.codex`、`~/.claude`、`~/.agents` 任一存在即可。
`--host all` 是默认值。

| 宿主 | 用户级安装目录 | 项目级目录（可选） |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/docker-build/` | `.claude/skills/docker-build/` |
| Codex CLI | `~/.codex/skills/docker-build/` | `.codex/skills/docker-build/` |
| Gemini CLI | `~/.gemini/skills/docker-build/` | `.gemini/skills/docker-build/`（需 `/trust` 工作区） |
| DeepSeek Harness / 通用 agents | `~/.agents/skills/docker-build/` | `.agents/skills/docker-build/` |

项目级安装：把装好的 `~/.claude/skills/docker-build/`（或任意宿主目录）复制到项目的 `.claude/skills/`（或 `.codex/skills/`、`.gemini/skills/`、`.agents/skills/`）即可。

安装内容（两个技能结构相同，`docker-build` 为例）：

```
docker-build/
  SKILL.md            # 交互协议与路由（agent 加载入口）
  references/         # 渐进披露：stacks.md（各栈 Dockerfile 规则）、failure-playbook.md（失败排查）
  bin/tc              # 跨平台 Node 启动器（macOS/Linux，shebang 为 node）
  bin/tc.cmd          # Windows 启动垫片（cmd / PowerShell）
  toolchain.json      # 安装时记录的工具链绝对路径（= 本仓库 clone 到的目录）、环境变量名
```

## 启动器 `tc` 怎么找工具链

`bin/tc` 是 Node 脚本（不需要 `/bin/sh`），按顺序找包含 `bin/toolchain.mjs` 的工具链目录：

1. 环境变量 `DOCKER_BUILD_TOOLCHAIN_HOME`（指向本仓库 clone 到的目录，含 `bin/toolchain.mjs`）；
2. 当前目录向上找到的 `<项目>/toolchain/bin/toolchain.mjs`（把本仓库 clone/复制成项目的 `toolchain/` 时自动发现）；
3. 安装时记录在 `toolchain.json` 的路径（`node bin/install-skill.mjs` 时本仓库的位置）。

用法：`<技能目录>/bin/tc build ./app --dry-run`；或把 `<技能目录>/bin` 加进 PATH 后直接用 `tc build ...`。
Windows：`<技能目录>\bin\tc.cmd build ...`。换机器 / 移动仓库后：设置 `DOCKER_BUILD_TOOLCHAIN_HOME`，或在新位置重新跑一次 `install-skill.mjs`。
前置条件：**Node ≥ 18**、**Docker CLI**。

## 各宿主差异与注意点

| 宿主 | 读取位置 | 备注 |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/` 或 `.claude/skills/` | `allowed-tools` 生效（本技能的 `Read Bash Glob Grep Write Edit` 即按此声明）；`/docker-build` 或自然语言触发 |
| Codex CLI | `~/.codex/skills/` 或仓库 `.codex/skills/`（也扫 `.agents/skills/`） | 未显式调用前只加载 name/description；额外的 `when_to_use`/`allowed-tools` 字段被忽略，不影响使用 |
| Gemini CLI | `~/.gemini/skills/` 或 `~/.agents/skills/` 别名 | 工作区 `.gemini/skills/` 需 `/trust` 工作区后加载；额外 frontmatter 字段被忽略 |
| DSH / 通用 agents | `~/.agents/skills/` | 加载完整 SKILL.md；`allowed-tools` 按通用约定 |

额外 frontmatter 字段（`when_to_use`、`allowed-tools`）是可选增强：不支持的宿主会忽略，不会报错。
`SKILL.md` 里的命令都是普通 shell 命令，不需要宿主专有工具名；把 `tc` 换成 `<技能目录>/bin/tc` 也能直接跑。

## 为什么是"薄封装"

- 规则与实现只有一份（本仓库；安装时 skill 不复制引擎），避免两份真相源。
- `tc` 优先用安装记录/环境变量指向的仓库；若把本仓库放到目标项目的 `toolchain/` 下，则自动优先用项目内那份。
- 需要临时指向别处：`DOCKER_BUILD_TOOLCHAIN_HOME=/path/to/docker-build-skill <技能目录>/bin/tc build ...`。
- 平台差异（路径、frontmatter 字段、Windows 启动）都收在启动器和本文件里，不写进 SKILL.md 的协议部分。

## 安装后验证

```bash
# 1) 四个宿主内容一致（逐字节）
for h in ~/.agents ~/.claude ~/.codex ~/.gemini; do
  [ -f "$h/skills/docker-build/SKILL.md" ] && echo "✓ $h" || echo "✗ $h";
done

# 2) 从任意目录调用启动器（不依赖 PATH）
~/.gemini/skills/docker-build/bin/tc --help | head -3

# 3) 跑一次只读扫描
~/.claude/skills/docker-build/bin/tc build <代码目录> --dry-run --json

# 4) 卸载
node bin/install-skill.mjs --skill docker-build --remove
```

`docker-build` 的完整交互协议、Web 使用、故障恢复与已知边界见 [DOCKER-BUILD-SKILL.md](DOCKER-BUILD-SKILL.md)；总览见 [README.md](../README.md)。
