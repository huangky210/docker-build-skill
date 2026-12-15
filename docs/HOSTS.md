# 宿主安装和日常使用

支持从 [GitHub 技能子目录](https://github.com/huangky210/docker-build-skill/tree/main/skills/docker-build) 直接安装。完整目录含 `SKILL.md`、`references/`、`bin/`、`src/`、`web-build/` 和 `package.json`。启动器从自身目录加载工具，安装后可移走原始仓库。不要只复制 SKILL.md。

## 安装或更新

在可信目录运行 [README 中的 npx 命令](../README.md)，或使用下面的 Windows PowerShell 命令。重复执行即更新，末尾加 `--check` 比较当前安装与来源文件，加 `--remove` 卸载。在公司网络无法访问 npm 或 codeload 时，也可以从审核过的仓库根目录执行 `node bin/install-skill.mjs --host codex`。

```powershell
npx.cmd --yes --package="https://codeload.github.com/huangky210/docker-build-skill/tar.gz/refs/heads/main?t=$([DateTime]::UtcNow.Ticks)" docker-build-install --host codex
node "$HOME\.codex\skills\docker-build\bin\tc" --version
```

将 `codex` 换成 `claude`、`gemini` 或 `dsh` 即可指定其它宿主。不指定或指定 `--host all` 时只处理已存在的宿主目录。安装器使用 `toolchain.json` 记录版本和管理的文件。支持升级旧版安装和本仓库完整子目录安装。遇到无法确认归属的同名目录、软链接或文件冲突时，先核对并备份个人改动。卸载保留非受管文件。

## 各宿主差异与注意点

| 宿主 | 读取位置 | 备注 |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/` 或 `.claude/skills/` | `allowed-tools` 生效（本技能的 `Read Bash Glob Grep Write Edit` 即按此声明）；`/docker-build` 或自然语言触发 |
| Codex CLI | `~/.codex/skills/` 或仓库 `.codex/skills/`（也扫 `.agents/skills/`） | 使用 `name` 和 `description` 描述技能及触发场景 |
| Gemini CLI | `~/.gemini/skills/` 或 `~/.agents/skills/` 别名 | 工作区 `.gemini/skills/` 需 `/trust` 工作区后加载；额外 frontmatter 字段被忽略 |
| DSH / 通用 agents | `~/.agents/skills/` | 加载完整 SKILL.md；`allowed-tools` 按通用约定 |

触发条件写在 `description` 中，保留 `allowed-tools` 供支持该字段的宿主使用。
`SKILL.md` 里的命令都是普通 shell 命令，不需要宿主专有工具名；把 `tc` 换成 `<技能目录>/bin/tc` 也能直接跑。

在 Windows 上，压缩包检查优先使用系统自带的 `System32\tar.exe` 处理 tar 与 zip，避免 Git Bash 误读盘符。

## 安装后验证

重启宿主，在项目根目录用 `$docker-build` 发出请求，也可将下面的路径替换为所选宿主的路径运行。使用 `node` 启动也适用于下载后没有保留执行权限的文件。

```bash
TC="$HOME/.codex/skills/docker-build/bin/tc"
node "$TC" --version
node "$TC" doctor
node "$TC" privacy .
node "$TC" vuln .
node "$TC" build . --dry-run --json
```

仅隐私检查需要 Node.js ≥ 18。依赖漏洞检查另需 Trivy。构建镜像需要 Docker。查看[交付说明](DOCKER-BUILD-SKILL.md)和[检查范围](../skills/docker-build/references/privacy.md)。
