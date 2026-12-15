# 构建/冒烟/测试失败的排查顺序

失败时工具会打印：哪一步失败、退出码/容器状态、容器日志（冒烟失败）或构建日志尾部（构建失败），
并在 `nextSteps` 里给出可直接重跑的参数。`--json` 时这些字段都在 stdout 的 JSON 里：
`failedAt`、`steps`、`smoke`、`missingEnv`、`containerState`、`nextSteps`、`dockerfile`、`buildLogTail`、`containerLogTail`。

按下面顺序判断，不要瞎猜。

## 0. 先看退出码与 failedAt

| 退出码 | 含义 |
| --- | --- |
| `0` | 请求完成。查看 `steps` 区分通过与跳过，扫描成功另看 `executable` |
| `2` | 未确认执行、未选服务或缺必填信息（`missing` / `NEED_INPUT`），补参数或交互式重跑 |
| `3` | `failedAt` 是 `build` / `smoke` / `test` / `export` / `cleanup` 之一 |
| `1` | 参数/路径错误（路径不存在、env 文件不存在、镜像名不合法等） |
| `130` | 用户中断 |

## 1. 构建失败（failedAt=build）

工具会自动把日志尾部放进 `buildLogTail`，自动生成的 Dockerfile 全文在 `dockerfile` 字段。

| 日志关键字 | 原因 | 处理 |
| --- | --- | --- |
| `COPY failed: ... file does not exist` | 要 COPY 的文件不在上下文里 | 检查锁文件/依赖文件是否真的存在；是否被 `.dockerignore` 排除。已有 Dockerfile 时项目专用忽略文件优先，自动模板合并项目 `.dockerignore` |
| `failed to compute cache key` | 上一阶段没有产出被 COPY 的路径 | 常见于没有依赖时 `node_modules` 不存在——生成的 Dockerfile 已用 `mkdir -p` 兜底 |
| `npm ERR!` / `pip install` 报错 | 依赖装不上（网络、私有源、版本冲突） | 检查软件源和版本。不要把含凭据的配置复制进镜像。排查缓存时加 `--no-cache` |
| `No executable Spring Boot jar` 或 `Multiple Spring Boot jars` | 未找到唯一的可执行 Boot 包 | 检查 Maven 的 repackage 或 Gradle 的 bootJar 产物。若使用自定义打包方式，核对 `--compile`、`--start` 和产物路径 |
| Gradle 或 Maven 显示成功但没有执行单测 | 未发现测试源码、任务被跳过或缺测试引擎 | 检查 `src/test/java`、JUnit 引擎以及测试任务的实际结果。用 `--test` 指定需要执行的任务 |
| Rails 显示 `TZInfo::DataSourceNotFound` | 缺少运行时区数据 | Alpine 自动模板为 Rails 保留 `tzdata`。覆盖系统包时请包含它，或通过 Gemfile 提供 tzinfo-data |
| Rails 或 Rack 无法提供 HTTP 服务 | Web 服务器、原生扩展或应用配置缺失 | 核对 Gemfile 中的 rackup、WEBrick 或 Puma，查看应用日志、实际监听端口和数据库配置。自定义系统包时需自行提供原生扩展的编译依赖 |
| Bundler 或 Composer 依赖安装失败 | 锁文件、编译库或 PHP 扩展不匹配 | 核对基础镜像版本、包管理器和本地路径依赖。检查项目是否需要额外系统包或扩展 |
| Rust 或 .NET 的运行文件缺失 | 发布目录为空或入口推断有误 | 确认编译阶段的 `/out/` 里有程序或 DLL，最终镜像中对应路径为 `/app/` |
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

保留失败退出码和断言，处理敏感信息后再展示日志。测试容器与冒烟容器分开，都会收到 `--runtime-env-file`。

- `test.stage=build` 适用于自动生成的 Go、Java、Rust、.NET 模板。若准备测试镜像失败，测试命令尚未执行。先检查 `--target build` 日志、依赖源和编译产物，再排查具体断言。
- `test.stage=runtime` 适用于其余模板和项目自带的 Dockerfile。确认最终镜像具备 `sh`、测试文件和所需工具。详见[各栈构建规则](stacks.md)。

## 4. 确认与覆盖

- `NEED_INPUT` 时先看 `services` 和 `blockers`。用 `--service` 选择候选，再补齐 `missing`，把尚未确认的 `confirm` 汇总一次问完。非交互构建需要 `--yes`。
- 健康检查候选见 `healthCandidates`。Web 保持参数重试会保留原路径。更改健康路径、注入运行配置和无缓存重试是独立操作。
- `--set key=value` 可重复。先看 `items[].effect` 和 `ignoredOverrides`。已有 Dockerfile 时，底座、安装、编译、启动和依赖安装覆盖均不生效。需要调整这些行为时请核对项目文件。

## 5. 导出与清理

- `failedAt=export` 时检查父目录、空间、镜像 ID 和标签。工具不会主动清理本地标签。不要用其它镜像替换旧的交付包。
- `failedAt=cleanup` 时先核对 `export.ok` 和 `export.sha256`，再检查标签是否仍指向已验证的镜像以及是否被其它容器占用。不要按标签强制删除不明镜像。
- `--rm` 只在前序步骤成功后执行。构建、测试或导出时 Ctrl+C 会中断并清理临时资源。强制结束进程或 Docker 不可用时还需核对临时目录和容器。不要执行全局清理。

## 外部依赖排查

- 数据库连接失败时，先用测试账号核对网络名、数据库服务别名、容器端口和数据库就绪状态。同一 Docker 网络中用服务别名，容器里的 localhost 指向自身。导出回载后仍需重新提供运行配置。
- 私有依赖下载失败时，检查 BuildKit、外部文件的只读权限、配置标识、scope 和依赖源。不要把令牌打印到日志。验证匿名访问被拒、带配置可以下载，再核对导出层。临时凭据轮换后加 `--no-cache`。
- 模块缺包时，在含根 POM 或 workspaces 的目录重新扫描，核对 `modules`，用 `--module` 保留上游依赖。独立目录用 `--service`。验证目标端口、服务响应和真实测试断言。

## 隐私与镜像扫描

- `--privacy-strict` 阻断时看 `sensitiveFiles` 和 `blockers`，优先移出凭据或修正忽略规则。严格预检覆盖项目自带 Dockerfile。
- `failedAt=scan` 时区分 `scan.status=blocked` 与 `error`。前者需修复命中项或由用户决定策略。后者检查 Trivy、Docker、漏洞库和产物目录。可对已有 ID 执行 `tc scan`，不必先重建。不要自动关闭扫描。
- `--build-timeout` 仅控制单次 Docker 构建。项目脚本提供独立 Python 环境时核对脚本和目标架构，缺少匹配发行包时先确认包版本、基础镜像与平台。
