# 各语言栈的自动 Dockerfile

只在**源码里没有 Dockerfile** 时生成。用户有 Dockerfile 就用他的，不覆盖。

生成时还会根据扫描结果补两件事（用户有 Dockerfile 时由用户的 Dockerfile 负责）：

- **系统依赖**：Dockerfile/脚本里 `apt-get install` / `apk add` / `yum install` 的包，按基础镜像的包管理器安装；
  常见跨发行版包名自动翻译（`python3-pip`↔`py3-pip`、`build-essential`↔`build-base`、`libglib2.0-0`↔`glib`、
  `libgomp1`↔`libgomp`、`pkg-config`↔`pkgconfig`、`libssl-dev`↔`openssl-dev` 等），翻译不了的包**不硬装**，
  在 Dockerfile 里写注释列出，并在 `systemPackages`/`--dry-run` 里看得到。
- **Python 依赖**：子目录里的 `requirements*.txt` 等；Node 项目检测到 Python 依赖时会补装 `python3` + `pip`
  并 `pip install -r` 各清单（非 Python 主栈也如此）。

## Node.js

```dockerfile
FROM <base> AS deps
WORKDIR /app
COPY package.json ./
COPY package-lock.json ./          # 有哪个锁文件就 COPY 哪个
RUN sh -c "<install>"
RUN mkdir -p /app/node_modules     # 没有依赖时 npm 不建目录，下一步 COPY 会失败

FROM <base>
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN <系统包安装>                    # 扫描到系统包时：apk add / apt-get install
ENV PIP_BREAK_SYSTEM_PACKAGES=1    # 检测到 Python 依赖时
COPY <requirements 文件> /tmp/req-0.txt
RUN python3 -m pip install --no-cache-dir -r /tmp/req-0.txt
RUN sh -c "<compile>"              # 有 build 脚本才加
EXPOSE <port>
CMD ["sh", "-c", "<start>"]
```

- 包管理器按锁文件定：`package-lock.json`→npm，`pnpm-lock.yaml`→pnpm（自动 `corepack enable`），`yarn.lock`→yarn
- 基础镜像：`node:<engines 主版本或 22>-alpine`；**检测到 apt 系系统包且没有 apk 包时改用 `node:<N>-bookworm`**，
  这样 apt 包能直接安装（用户显式 `--base node:22-alpine` 时走上面的包名翻译/注释路径）。
- 子目录栈（monorepo）：以 `stackRoot`（清单所在目录）为构建上下文，`package.json` 等都在上下文根。

## Python

```dockerfile
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1
RUN <系统包安装>                    # apt 系；翻译不了的写注释
COPY requirements.txt ./
ENV PIP_BREAK_SYSTEM_PACKAGES=1
RUN sh -c "pip install --no-cache-dir -r requirements.txt"
COPY <额外 requirements> /tmp/req-0.txt
RUN python3 -m pip install --no-cache-dir -r /tmp/req-0.txt
RUN sh -c "<start>"                # 或 CMD
EXPOSE <port>
CMD ["sh", "-c", "<start>"]
```

- 启动命令推断：在**栈根目录**找 `main.py`/`app.py`/`manage.py`/`server.py`；依赖里有 fastapi/uvicorn 就用
  `uvicorn <模块>:app --host 0.0.0.0`。多服务 monorepo 推不出来时会要求 `--start`。
- 额外 Python 清单（如 `vendor/figedit/requirements.txt`）也会装进镜像。

## Go

```dockerfile
FROM <base> AS build
WORKDIR /app
RUN <构建阶段系统包>                # 按 base 的包管理器；翻译不了的写注释
COPY go.mod ./
COPY go.sum ./                     # 有才 COPY
RUN sh -c "go mod download"
COPY . .
RUN sh -c "go build -o /app/server ."

FROM alpine:3.20                   # 只有 apt 系统包时改用 debian:bookworm-slim
RUN <运行时系统包 + ca-certificates tzdata>
WORKDIR /app
COPY --from=build /app/server /app/server
EXPOSE <port>
CMD ["/app/server"]
```

## 静态站点

```dockerfile
FROM nginx:alpine
RUN <系统包安装>                    # 扫描到时
COPY . /usr/share/nginx/html/
EXPOSE 80
```

## 未知栈

没有识别出语言、也没有 Dockerfile 时，只能用用户显式给的值拼一个最小 Dockerfile。
这种情况必须让用户提供 `--base` 和 `--start`，否则拒绝构建。

## 依赖分层与人工修改

扫描会把依赖分成两层展示（确认页里是两个可折叠面板，点开可查看/增删/确认全部）：

- **前端依赖**（`frontendDeps`）：Node 前端包与构建工具（react/vue/vite/typescript/@types 等按常见名单归类；判断不了时看项目有没有前端源码——有归前端，没有归后端）。
- **后端依赖**（`backendPackages`）：Node 后端包（express/koa/fastify/pg/redis 等）+ Python/Go/Java/Ruby/PHP/Rust/.NET 生态的包。
- 另有两个**实际装进镜像**的清单：**Python 依赖**（`pythonPackages`，pip 安装，Node 主栈也会补 python3/pip）与**系统依赖**（`systemPackages`，apt/apk 安装）。

归类不准或扫描漏了，直接人工改（`--set frontendDeps=…`、`--set backendPackages=…`、`--set pythonPackages=…`、`--set systemPackages=…`，Web 上就是输入框）：

- `systemPackages` 人工改过后**以人工清单为准**（按目标镜像把常见 apt/apk 包名互译，其余原样装；不会再套扫描到的旧清单）。
- `pythonPackages` 人工改过后**以人工清单为准**：有 `requirements.txt` 时默认按清单装，人工改过后改为按人工清单直接 `pip install <包…>`；清空则不装 Python。
- `stackLabel` 可写多种语言（`Node.js + Python`）；它用于确认/记录，生成 Dockerfile 的主栈仍由扫描决定，跨语言依赖通过 `pythonPackages`/`systemPackages` 与额外清单落地。
- `frontendDeps`/`backendPackages`/`envNames`/`backendDeps`/`scanCoverage` 是确认与记录字段（不影响构建产物）；所有字段都能改，避免扫描误判。

## 构建上下文与 .dockerignore

源码**只读复制**到临时目录再构建，所以：

- 不会改用户目录；
- 自动生成 `.dockerignore`（排除 `node_modules`/`.git`/`dist`/`.env`/`*.tar`/`Dockerfile.auto` 等），
  并**合并源码里已有的 `.dockerignore`**（追加你的规则，不覆盖、不丢）；
- 构建结束后临时目录删除。
