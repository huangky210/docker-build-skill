# 示例：hello-api

一个最小 Node 服务（`api/server.mjs` + `package.json` + 已有 `Dockerfile`）：监听 `PORT`（默认 8080），提供 `/health` 与 `POST /v1/orders/query`。

用来试 docker-build 的两种路径：

```bash
# 1) 已有 Dockerfile：按 Dockerfile 构建（--dry-run 可看到 FROM/EXPOSE 被识别）
node bin/toolchain.mjs build examples/hello-api --dry-run --json

# 2) 只读扫描 / 真实构建（真实构建需要 Docker 与基础镜像）
node bin/toolchain.mjs build examples/hello-api --yes --platform linux/arm64 --tag hello-api:test
```

不想用它自带的 Dockerfile 时，可以把 `Dockerfile` 临时改名/删除，让工具按扫描结果自动生成。
