# 构建/冒烟/测试失败的排查顺序

失败时工具会打印：哪一步失败、退出码/容器状态、容器日志（冒烟失败）或构建日志尾部（构建失败），
并在 `nextSteps` 里给出可直接重跑的参数。`--json` 时这些字段都在 stdout 的 JSON 里：
`failedAt`、`steps`、`smoke`、`missingEnv`、`containerState`、`nextSteps`、`dockerfile`、`buildLogTail`、`containerLogTail`。

按下面顺序判断，不要瞎猜。

## 0. 先看退出码与 failedAt

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功（构建 + 冒烟 + 测试通过；`--skip-smoke` 时报告会标 `smokeSkipped`） |
| `2` | 缺必填信息（`missing` / `NEED_INPUT`），补参数或交互式重跑 |
| `3` | `failedAt` 是 `build` / `smoke` / `test` 之一 |
| `1` | 参数/路径错误（路径不存在、env 文件不存在、镜像名不合法等） |
| `130` | 用户中断 |

## 1. 构建失败（failedAt=build）

工具会自动把日志尾部放进 `buildLogTail`，自动生成的 Dockerfile 全文在 `dockerfile` 字段。

| 日志关键字 | 原因 | 处理 |
| --- | --- | --- |
| `COPY failed: ... file does not exist` | 要 COPY 的文件不在上下文里 | 检查锁文件/依赖文件是否真的存在；是否被 `.dockerignore` 排除（工具会合并你的 `.dockerignore`） |
| `failed to compute cache key` | 上一阶段没有产出被 COPY 的路径 | 常见于没有依赖时 `node_modules` 不存在——生成的 Dockerfile 已用 `mkdir -p` 兜底 |
| `npm ERR!` / `pip install` 报错 | 依赖装不上（网络、私有源、版本冲突） | 看具体错误；私有源需要底座预装或 `.npmrc`；重试加 `--no-cache` |
| `no such image` | 基础镜像名错或拉不到 | 确认 `--base`，或需要登录镜像仓库 |
| `apt-get` / `apk` 报找不到包 | 包名与基础镜像发行版不匹配 | 看 Dockerfile 里「无法自动翻译」注释；换同族 `--base`（apt 包配 bookworm/slim，apk 包配 alpine） |
| `exec format error` | 平台不匹配 | 用 `--platform` 指定目标机架构 |

重试：`tc build ... --no-cache`（交互式选 `[1] 无缓存重试`）。

## 2. 冒烟失败（failedAt=smoke）

先分清是**没起来**还是**起来了但健康路径不对**——报告里的 `containerState` 直接给了答案：

- `containerState.status=exited` → 启动后退出（`exitCode` 是真实退出码）；看容器日志
- `containerState.status=running` → 容器活着但探活失败；看 `smoke.target` 与日志

工具在探活期间会轮询容器状态：容器提前退出就立刻按「启动后退出」失败，不会空等 60 秒。

| 情况 | 动作 |
| --- | --- |
| 服务起来了，健康路径不对 | 从 `healthCandidates` 换一个，或 `--health <路径>`；`--health none` 只用 TCP 探活 |
| 缺运行环境变量（日志里出现「必须填写 / required env」） | 准备 `KEY=VALUE` 的 env 文件，用 `--runtime-env-file <文件>` 注入（`--env-file` 兼容别名，但 Node 20+ 会先校验它）；**值不要打进镜像** |
| 监听 127.0.0.1 | 让用户把启动参数改成绑 `0.0.0.0`，否则容器外连不上 |
| 端口不对 / TCP 探活发现没监听 | 改 `--port`（容器内监听端口）；报告 `steps` 会写「端口 N 没有监听」 |
| 启动命令错 | 改 `--start` |
| 用户明确要求先跳过探活 | `--skip-smoke`：报告标「不代表服务可访问」，但仍会继续跑测试 |

> 交互式：给 env 文件重试 / 改健康路径重试 / 忽略探活继续跑测试 / 结束。
> 非交互：按 `nextSteps` 重跑，例如 `--runtime-env-file smoke.env`、`--health /api/health`、`--skip-smoke`。

## 3. 测试失败（failedAt=test）

测试失败就是失败，原样报告，**不要重试成通过、不要把失败写成通过**。
测试容器会拿到 `--runtime-env-file` 注入的运行时变量（不进镜像）；仍失败时把失败用例与断言错误贴给用户。

## 4. 缺必填 / 交互覆盖

- `missing` 必须问用户；`confirm` 汇总一次问完（带猜测值与来源）。
- 关键字段（基础镜像、启动命令、端口、健康检查、平台、镜像名）即使已识别，也可以让用户覆盖：
  CLI 交互会列出来；非交互用 `--base/--start/--port/--health/--platform/--tag`。
- **所有字段都能改**（防扫描误判）：语言（多语言 `A + B`）、前端依赖/后端依赖包、Python 依赖、系统依赖、环境变量、装依赖/编译/测试命令、扫描覆盖等；`--set key=value` 可覆盖任意字段，Web 确认页全部为输入框（依赖分前端/后端折叠面板，点开可查看/增删/确认全部）。
- 健康检查有多个候选时用 `healthCandidates` 展示，用户可选编号/路径/`none`。
- 有 Dockerfile 时 `--base/--install/--compile/--start` 不生效（计划里有 ⚠ 警告）；要改就改 Dockerfile 或删掉它让工具生成。

## 5. 用户中途打断

`Ctrl+C` / `SIGTERM` 后工具会（退出码 130）：

- 停掉冒烟用的容器（`docker rm -f`）
- 杀掉还在跑的 `docker build` 子进程
- 删除临时构建上下文
- 不删已构建出的镜像（除非用户要求，或加 `--rm`）

再次启动是干净的，不会残留半成品状态。
