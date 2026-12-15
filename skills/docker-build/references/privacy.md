# 源码扫描、构建隐私与镜像扫描

先确认项目可信。安装、编译、启动和测试都会执行项目代码。预览只分析源码与忽略规则，不运行这些命令，也不调用 Trivy。

## 仅检查源码

在本地对授权的项目目录或可信压缩包使用下列命令。两条命令均不生成镜像，不执行项目代码。压缩包需具备相应的 tar 或 unzip 工具，需预留足够解压空间。Web 的两个独立按钮使用同一套检查。

```sh
tc privacy ./app --json
tc vuln ./app --scan-fail-on high --scan-output ./dependencies.json
```

- **隐私**　只用内置规则检查名称与文本内容，即使 `.dockerignore` 排除的文件也会检查。文件名提示为 MEDIUM，常见明文口令、URL 凭据为 HIGH，私钥标记和常见令牌格式为 CRITICAL。敏感文件名本身不能证实泄露。每行最多记一条内容发现，位置从 1 开始。人工复核后，若确认为已暴露的凭据，请撤销并轮换。
- **范围**　不读版本控制目录、node_modules、常见 Python 虚拟环境或缓存，跳过二进制、软硬链接、特殊文件和大于 2 MiB 的文件。最多 5 万路径、64 层、256 MiB 和 1000 条发现。检查 `coverage.skipped`、`partial` 与 `truncated`。普通个人信息、混淆、编码、跨行拼接和自定义格式可能漏报。未检查 Git 历史。
- **依赖漏洞**　用本地 [Trivy 文件系统扫描](https://trivy.dev/docs/latest/guide/target/filesystem/) 检查支持的依赖文件快照，包含可识别的开发依赖。常见输入包括 `package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`requirements.txt` 中的固定版本、`poetry.lock`、`go.mod`、`Cargo.lock`、`Gemfile.lock`、`composer.lock`、`gradle.lockfile` 和 `packages.lock.json`。不调用包管理器，也不在线解析远程依赖。漏洞库首次下载和后续更新需要网络及本地缓存空间。扫描结果依赖本机数据库，缺失或不支持的清单、未锁定的版本、私有包、系统包、基础镜像及业务代码漏洞可能不在覆盖范围内。没有可分析的带版本依赖会报错。
- **判读**　`status=completed` 表示在设定范围内完成，需另看 `summary.total`。`partial` 表示覆盖不完整，核对跳过计数、未锁定版本和已分析的清单数量。默认 `--scan-fail-on none` 仅报告。设为 `unknown|low|medium|high|critical` 时，达到门槛或覆盖不完整均阻断。退出码 0 表示按所选策略完成，1 表示参数、路径或写入错误，3 表示阻断或检查失败，130 表示中断。
- **保存**　CLI 和网页展示前 100 项。`--scan-output` 在源码目录外写入已收集的全部结果，父目录必须已存在，会替换同名普通文件。POSIX 权限为 0600。报告仍可能包含内部路径、包名、版本等元数据，分享前复核。发现只表明存在风险线索，未命中也无法保证完全安全。

## 隐私隔离矩阵

| 入口 | 默认行为 | 需人工核对 |
| --- | --- | --- |
| 所有构建 | 从临时上下文排除 `.git`、`.env`、`.env.*`、`*.env`、指定的运行时文件和构建凭据及其文件别名 | 样例文件同样排除。复制到别处的内容、硬编码值和编码后的副本可能保留 |
| 自动生成 Dockerfile | 继续强制排除 npm、pip、Maven、Gradle、netrc 等已有凭据配置。额外默认过滤下方高风险名称 | 应用依赖非敏感配置时，确认内容后才可在项目忽略文件中用精确的 `!` 规则恢复新增类别。恢复后仍有告警 |
| 项目自带 Dockerfile | 预检可能进入上下文的凭据路径，保留项目忽略规则，优先读 `Dockerfile.dockerignore` | 确认所有 COPY、ADD 和多阶段复制。项目忽略文件需是独立普通文件。复杂忽略模式可能保守告警 |
| 运行时注入 | `--runtime-env-file` 交给冒烟与测试容器，工具按常见敏感变量名提取值做日志脱敏 | Docker 管理员和容器内代码仍可访问。只给测试凭据，使用外置文件 |
| 私有依赖 | `--build-secret` 仅临时挂载到对应安装步骤，隐藏构建日志 | 安装脚本仍可复制或外发凭据。共享 builder 的层和 pip 缓存可能长期保留，敏感任务使用独立 builder |
| 日志与报告 | 对 URL 凭据、常见口令参数、Bearer 或 Basic 认证、私钥块和已知运行时敏感值做遮盖，日志先处理再截尾 | 任意变形、多个输出流拼接、业务日志、路径、镜像历史、Docker 自己的日志和外部系统未必受保护 |
| 镜像检查 | 默认关闭。启用后检查已验证的本地镜像 ID，过滤扫描器原始日志、密钥值与代码片段 | 未发现问题不能证明镜像安全。扫描范围与规则库、文件类型和版本有关 |
| 文件交付 | tar、扫描 JSON 和 CycloneDX 逐文件暂存后原子替换，POSIX 权限 `0600` | 不加密，Windows 另查 ACL。目录应私有且在源码外。SBOM、路径、版本、内部依赖都可能敏感 |

### 文件名预检

```sh
tc build ./repo --dry-run --privacy-strict --json
```

- `sensitiveFiles` 仅列相对路径、类别和是否排除，优先展示风险项，最多 40 条。预检按名称与文件身份判断，不读取候选文件内容。常规源码分析仍会读取项目清单、忽略规则和入口代码。
- 新增默认过滤包括 `.aws`、`.ssh`、`.gnupg`、`.kube`、`.docker`、`id_rsa*`、`id_ed25519*`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`、`*.ppk`、`.git-credentials`、`.yarnrc.yml`、`nuget.config`、`auth.json`、`.bundle/config`、`service-account*.json`、`.pgpass` 和 `.my.cnf`。
- `*.pem` 与 `*.key` 可能是服务必需的证书，默认告警。未登记的多重硬链接也会提示风险，请核实来源或改用独立文件。严格模式在有未排除的风险或预检不完整时阻断。看 `executable` 和 `blockers`，实际构建在复制时再次检查。仅当用户明确核对并接受风险时才用 `--allow-sensitive` 隐藏普通告警。它不恢复文件，也不覆盖严格模式。

## 按需扫描

先安装经核验的 [Trivy](https://github.com/aquasecurity/trivy/releases) 到 PATH。实测版本为 0.77.0。扫描器只读取本地 Docker 镜像，关闭遥测和版本检查。漏洞库可能需要联网下载或更新。只查密钥时可选 `secret`。不要把私有源码、镜像或扫描产物自动上传到外部服务。

```sh
tc scan demo:local --scan-scanners secret --scan-fail-on unknown --json
tc build ./repo --yes --privacy-strict --scan --scan-fail-on high --json
tc scan demo:local --scan-output ../findings.json --scan-sbom ../bom.json
```

- 构建时需显式加 `--scan`。先核验镜像 ID 和平台，再扫描，通过后才运行冒烟、测试、导出和移除标签。扫描故障和命中阈值都会以 `failedAt=scan`、退出码 3 结束，保留本地镜像。单独检查无需运行容器。
- `--scan-scanners` 默认 `vuln,secret`，可只选一种。`--scan-fail-on` 默认 `none` 仅报告。可按最低阻断等级选择 `unknown`、`low`、`medium`、`high`、`critical`，同时适用于漏洞和密钥。要阻断任何密钥，单独选 `secret` 和 `unknown`。按 `scan.scanners` 判定实际范围。
- 检查 `scan.status`、`summary`、`findings` 和 `truncated`。主报告最多展示 100 项。`--scan-output` 保存全部脱敏条目。`--scan-sbom` 另存组件清单。构建时两者必须在源码目录外，不能与 tar、输入文件或彼此重名。父目录须存在。报告和 SBOM 分别写入，失败时按本次结果核对文件，避免误用旧产物。

## 分享前检查

1. 复核镜像各层、构建历史、私有源和扫描命中。误打入凭据时先停发，按组织流程轮换受影响凭据，移除来源后重建。
2. 只分享必要摘要。检查绝对路径、项目名、内网地址、包名和版本。不要把真实业务报告、SBOM、原始扫描输出或 tar 自动放进 CI 产物。
3. `--rm` 仅请求移除本地标签。导出文件、其他标签、镜像层和构建缓存需另行核对。按授权清理指定文件和资源，避免全局清理。
4. Web 上传包默认保留上限约 2 小时，运行中暂缓回收。成功、取消、显式结束及正常关停会清理对应上传。异常终止时检查临时目录。
