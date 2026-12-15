# 各技术栈的 Dockerfile 与构建上下文

先运行 `tc build <路径> --dry-run --json`，检查 `services`、`stackRoot`、`stack` 和 `hasDockerfile`。如果检测到多个服务，先按候选目录选择一个。根目录用 `--service .`。

```sh
tc build ./repo --service services/api --dry-run --json
tc build ./repo --service services/api --yes --port 9018 --health /health
```

工具以选中目录为构建根。单一子服务会自动选中。自动生成 Dockerfile 时，扫描和复制都会排除其他独立服务。若项目依赖服务目录之外的工作区文件、共享包或锁，请在包含这些输入的共同根目录提供 Dockerfile，选择该根目录构建。

| 构建根的内容 | 采用的方式 |
| --- | --- |
| 已有 `Dockerfile` | 原样构建，保留该目录内的跨服务 `COPY` 输入 |
| Node.js、Python、Go、静态站点 | 在临时目录生成对应模板 |
| Java、.NET、PHP、Ruby、Rust 或未知栈 | 有 Dockerfile 时直接使用。缺少 Dockerfile 时需提供 `--base` 和 `--start`，并按需补全 `--install`、`--compile` |

## 项目自带 Dockerfile

- 以最终阶段的 `FROM`、`ENTRYPOINT`、`CMD`、`EXPOSE` 和 `HEALTHCHECK` 推断运行配置。用 `FROM <阶段名>` 继承的设置会保留，独立编译阶段的端口不会带入运行阶段。扫描器无法读出远端基础镜像内置的启动命令。
- `--base`、`--install`、`--compile`、`--start`、`--system-packages` 和 `--python-packages` 不修改项目的 Dockerfile。检查计划中的 `ignoredOverrides` 和 `notes`。
- `--port` 指定容器内实际监听的端口，`--health` 指定 HTTP 探活路径。它们不会改写项目启动脚本。使用 `--health none` 时只做 TCP 探活。
- 测试默认在运行镜像中通过 `sh -c` 执行。采用 scratch 或 distroless 的自有镜像通常没有 shell，运行镜像也可能缺少测试源码或编译器。请单独安排构建阶段测试，核对报告中的实际测试结果。

## Node.js

基础镜像按 `engines.node` 推断主版本，默认 `node:22-alpine`。仅检测到 apt 系统包时改用 `node:<主版本>-bookworm`。优先识别 `package.json` 中的 `packageManager`，其次检查锁文件，兜底选 npm。

| 包管理器 | 有匹配锁文件时 | 没有锁文件时 |
| --- | --- | --- |
| npm | `package-lock.json` 或 `npm-shrinkwrap.json` 用 `npm ci` | `npm install` |
| pnpm | `pnpm-lock.yaml` 用 `pnpm install --frozen-lockfile` | `pnpm install` |
| Yarn | `yarn.lock` 默认用 `--frozen-lockfile`，识别到现代 Yarn 时用 `--immutable` | `yarn install` |

1. `deps` 阶段安装依赖。普通 npm 项目先复制清单和锁文件以便复用缓存。工作区、本地依赖、安装脚本、`.npmrc`、`binding.gyp`、自定义安装命令及 pnpm/Yarn 项目会先复制源码。
2. 运行阶段接收 `node_modules` 或整个 `/app`。复制整个目录可保留工作区链接、Yarn PnP 文件和安装生成物。pnpm/Yarn 在两个阶段都启用 Corepack，并传递下载缓存。首次构建可能需要联网下载包管理器。
3. 两个阶段均按需安装系统包。有 Python 辅助清单时，运行阶段按清单目录安装，例如 `cd ./vendor/py && python3 -m pip install --no-cache-dir -r requirements.txt`。
4. 执行项目的 `build` 脚本后再设 `NODE_ENV=production` 和 `PORT`，优先执行 `start`，其次执行 `serve`。检测到有效的 `test` 脚本时按相同包管理器运行测试。服务要监听容器网络地址并使用计划端口。

## Python

默认镜像为 `python:3.12-slim`。扫描显示的包名只用于核对。安装时直接读取原始清单，保留版本、extras 和环境条件。每个目录按表中顺序选择一种方式。

| 匹配条件 | 默认安装方式 |
| --- | --- |
| `requirements.txt` | `pip install --no-cache-dir -r requirements.txt` |
| `pyproject.toml` 或 `setup.py` | 复制整个项目后执行 `pip install --no-cache-dir .` |
| `Pipfile` | 安装 pipenv。有 `Pipfile.lock` 用 `pipenv sync --system`，否则用 `pipenv install --system` |
| 只有一份 `requirements*.txt` 变体 | 用 `pip install --no-cache-dir -r <原文件名>` |
| 只有 Conda 环境文件，或多份没有主次的 requirements 变体 | 主栈需明确指定 `--install`、`--python-packages` 或自有 Dockerfile。辅助目录中无法判断的清单会在生成文件中注明 |

- 纯版本的 `requirements.txt` 可单独缓存安装层。包含 `-r`、`-c`、本地包或路径等引用时，先复制源码再在原目录安装。简单主清单或缺少主清单时可补装独立子目录清单。主清单已引用其他文件时，避免重复执行子目录安装。
- `pip install .` 读取项目声明。需要严格按照 `poetry.lock` 或 `uv.lock` 还原环境时，请指定相应工具和安装命令，或使用自有 Dockerfile。
- 扫描常见入口文件中的 FastAPI、Flask 实例。若 `main.py` 声明 `api = FastAPI()` 且选用 `--port 9018`，生成 `uvicorn main:api --host 0.0.0.0 --port 9018`。请在依赖中声明相应服务程序。显式 `--start` 保持原样，需要自行与探活端口对齐。
- 检测到 `tests/` 时默认执行 `pytest -q`。测试依赖需在镜像中可用，其他测试方式可用 `--test` 指定。

## Go

- 从 `go.mod` 的 `toolchain`、`go` 依次推断版本，兜底用 `golang:1.22-alpine`。默认在 `build` 阶段执行 `go mod download` 和 `go build -o /app/server .`。遇到本地 `replace` 或自定义安装命令时先复制源码。
- 没有系统包且沿用默认编译和启动命令时，设置 `CGO_ENABLED=0` 与 `GOFLAGS=-tags=timetzdata`。运行阶段用 `FROM scratch`，复制服务程序和 CA 证书，以 `/app/server` 直接启动。
- 需要系统包或设置了 `--compile`、`--start` 时，运行阶段改用 Alpine 或 Debian，安装 CA 证书、时区数据及适用的系统包。自定义编译仍须输出 `/app/server`。需要 CGO、动态库或其他运行文件时，应确认工具链与运行镜像兼容，必要时使用自有 Dockerfile。
- 运行镜像用于冒烟。自动模板的 `go test ./...` 或 `--test` 命令在同一构建上下文的 `--target build` 镜像中执行，可访问 Go 工具链与测试源码。用 `test.stage` 核对测试阶段。

## 静态站点

默认使用 `nginx:alpine`，将站点复制到 `/usr/share/nginx/html/`。默认监听 80。覆盖端口时同时写入 nginx 的 `listen` 和 Dockerfile 的 `EXPOSE`。若使用 `--base`，镜像应兼容 nginx 目录和启动方式。已有预构建的 `dist/` 可直接作为源码目录，或用项目的 Dockerfile 复制产物。

## 依赖分层与人工覆盖

- **前端依赖** `frontendDeps` 与 **后端依赖** `backendPackages` 用于核对和记录。修改 `stackLabel` 也只改变展示的语言标签。实际依赖由安装命令、原始清单和下列覆盖决定。
- `--system-packages` 可替换扫描结果。生成模板按基础镜像的包管理器安装，尝试翻译常见的 apt/apk 包名（如 `python3-pip` 与 `py3-pip`）。无法翻译的扫描项会出现在计划提示和 Dockerfile 注释中。
- `--python-packages 'fastapi==0.115.12,uvicorn[standard]>=0.29,<1'` 可替换 Node.js 或 Python 模板的 Python 清单。清空表示跳过安装。Python 主栈同时覆盖包清单和 `--install` 时，包清单优先。

## 构建上下文与 .dockerignore

源目录只读，临时上下文用完清理。两种方式都会在复制前排除 `.git`、`.env`、`.env.*`、`*.env`，以及显式 `--runtime-env-file` 指向的文件和它的同文件别名。运行时文件通过 Docker 注入冒烟与测试容器。其他敏感文件仍需项目自行排除。

- **自动生成**时，工具跳过常见依赖、缓存和构建产物目录，合并默认规则与项目的 `.dockerignore`，保留用户反向规则顺序。已经跳过的文件无法用 `!` 重新加入。
- **自有 Dockerfile** 保留 `dist/`、`build/` 等输入和项目原有的忽略文件，由 Docker 按 `Dockerfile.dockerignore` 优先于 `.dockerignore` 的规则处理。缺失的普通本地 `COPY` 输入会产生提示。变量、通配、跨阶段复制和最终忽略规则由 Docker 解析。
