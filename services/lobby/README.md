# Cubit Lobby（可选，自托管）

只做「6 位房间码 → 房间摘要 / 房主审批 / 一次性票据」的轻量会合服务；不转发 Minecraft 流量，数据面仍走 EasyTier + 现有 MCL1 票据。**启动器默认关闭**：在「设置 → 联机 → 大厅地址」填 HTTPS 地址后才启用。

## 运行

需要 Node 22.18+ 或 24（原生运行 `.ts`，无第三方依赖、无 npm install）：

```powershell
$env:MCL_LOBBY_HOST = '127.0.0.1'
$env:MCL_LOBBY_PORT = '8787'
node services/lobby/src/main.ts
```

本机演示/测试：`http://127.0.0.1:8787`（启动器只允许回环地址使用 http；公网必须 HTTPS）。

## 公网部署

- 服务本身**只监听 127.0.0.1（或内网地址）**；不要把 `http` 直接暴露公网。
- 用 Caddy / Nginx 终止 TLS 并反向代理到本机端口，反代需保留/设置 `X-Forwarded-For`（服务只信任来自回环连接的这个头）。
- 启动器设置里填 `https://lobby.example.com`（可带路径前缀）。

## 协议（JSON over HTTP）

错误统一返回 `{ code, message, retryAfterMs?, host? }`（429 时带 `Retry-After` 头）。房主接口使用 `Authorization: Bearer <registrationSecret>`；服务端只保存 secret 的 SHA-256。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/rooms` | 房主注册 `{code, registrationSecretHash, ticket, hostName, mcVersion, loader, loaderVersion?, maxMembers, autoApprove, expiresAt}`；409 `CODE_TAKEN` |
| POST | `/v1/rooms/{code}/heartbeat` | 房主心跳（约 25s）并刷新 `ticket`/`expiresAt` |
| GET | `/v1/rooms/{code}/requests` | 待审批列表 `{requests:[{id,memberName,mcVersion,loader,loaderVersion,createdAt}], autoApprove}` |
| POST | `/v1/rooms/{code}/requests/{id}` | 审批 `{approve: true|false}` |
| DELETE | `/v1/rooms/{code}` | 关房，保留 15 分钟 `ROOM_CLOSED` tombstone |
| POST | `/v1/rooms/resolve` | 成员解析 `{code}` → 公开摘要（不含票据/密钥） |
| POST | `/v1/rooms/{code}/join` | 成员申请 `{memberName, mcVersion, loader, loaderVersion?}`；需要审批时 202 `{state:'pending', requestId}`；`autoApprove` 时直接 200 返回票据；版本不一致 409 + `host` |
| GET | `/v1/rooms/{code}/join/{requestId}` | 轮询状态；`approved` 时返回一次性 `ticket`；`rejected` / `expired` 返回对应状态；房已关 410 `ROOM_CLOSED` |

## 限流与安全（默认值，见 `src/server.ts`）

- 每 IP 令牌桶：resolve 10/突发、20/分；join 6、10/分；register 3、5/分；heartbeat 6、6/分；其他 20、30/分；超限 429 + `retryAfterMs`。
- 未知码枚举惩罚：每 IP 5 分钟内 10 次未知码 → 锁 60s（指数递增，上限 15 分钟）。
- 每 IP 活跃房 ≤ 3；全局活跃房 ≤ 1000；每房待审批 ≤ 10；每码每分钟申请 ≤ 20；请求体 ≤ 8KB；待审批 120s 过期；房间 60s 无心跳过期；房间最长 12h；tombstone 15min。
- 日志只记录路由/错误消息（码打码），**不记录 ticket/secret/请求体**；无 Cookie/账号；CORS 不开放给浏览器。

## 测试

在仓库根目录：`npx vitest run services/lobby/test`（根 `vitest.config.mts` 已包含 `services/lobby/**/*.test.ts`）。
