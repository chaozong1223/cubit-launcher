# 联机真机验证（2026-10-24 晚）

> 目标：不是「单测绿了」，而是用**真实的 EasyTier sidecar** 走一遍「房主开房 → 邀请码带 WAN 端点 → 成员拨过去 → 端口转发 → 控制面握手」。
> 复现命令见文末。

## 1. 环境

| 项 | 值 |
|---|---|
| 机器 | 本机（Windows 10.0.26100），非管理员 |
| 网卡 | `10.91.60.10`（局域网）、`26.125.118.57`（Radmin VPN）、若干 169.254 自动地址 |
| EasyTier | 2.7.0，取 `release/win-unpacked/resources/easytier`（哈希校验通过的发行副本） |
| 入口 | `src/main/modules/net/__tests__/real-tunnel.test.ts`（`MCL_REAL_TUNNEL=1` 才跑，默认 skip） |

## 2. 结果：通了

```
✓ real EasyTier tunnel (opt-in: MCL_REAL_TUNNEL=1) > lets a member reach the host control plane through the invite WAN endpoint 2062ms

[real-tunnel] member args: ["-i","10.144.144.2","--network-name","mcl-4y6ja","--no-tun","--no-listener",
  "-p","tcp://10.91.60.10:51919","--port-forward","tcp://127.0.0.1:51928/192.168.77.1:51924",
  "-r","127.0.0.1:51926","--rpc-portal-whitelist","127.0.0.1/32","--private-mode","true",
  "--relay-network-whitelist","mcl-4y6ja","--enable-quic-proxy","--enable-kcp-proxy","--use-smoltcp",
  "--encryption-algorithm","chacha20","--disable-ipv6"]
[real-tunnel] member control listener accepted after 266ms
```

验证到的事实：

1. 房主 sidecar 起来，`tunnel.state = up`，`ports.peer > 0`；
2. `copyInvite()` 的 payload 里 `endpoints[0]` 是 **`{kind:'wan', host, port: peerPort}`**，`tunnel.controlPort` 与房间控制端口一致；
3. 成员 sidecar 用邀请码里的 WAN 端点做 `-p tcp://…`，`--port-forward` 在本地开出控制端口；
4. `MemberControl.connect()` 拿到 `WELCOME`：房间号一致、成员列表里有房主 → **控制面 HMAC 认证、版本/加载器校验、心跳都真实跑通了**；
5. 全流程 ~2.0s（两个 sidecar 冷启动）。

一台机器上两个 sidecar 互拨，走的是本机 LAN 地址而不是回环——因为 EasyTier 明确拒绝 loopback peer（`WSAEADDRNOTAVAIL 10049`，`args.ts` 里 `assertPeerUsable` 的守卫是对的）。

## 3. 顺手挖出的两个真问题

### 3.1 §4「公网探测拿到空 stdout」不是 asar 的锅

在**纯 Node**（不在 Electron、不在 asar）里对同一个 sidecar 执行 `easytier-cli --rpc-portal 127.0.0.1:<rpc> node`，原始输出是：

```
| Virtual IP     | 10.144.144.1/24                      |
| Hostname       | GL-SXWBSCOOREEJ                      |
| Proxy CIDRs    | 127.0.0.55/32->192.168.77.1/32       |
| Peer ID        | 3596975020                           |
| UDP Stun Type  | Unknown                              |
| Interface IPv4 | 26.125.118.57                        |
| Interface IPv4 | 10.91.60.10                          |
| Interface IPv6 | fdfd::1a7d:7639                      |
| Listener 1     | tcp://10.91.60.10:51459              |
```

**没有 `Public IPv4` 行**，exit code 0，stderr 空。原因写在表里：`UDP Stun Type | Unknown` —— STUN 没打通时 EasyTier 根本不打印公网地址。所以打包版日志里的 `candidates: []` 是**真实结果**，不是子进程环境问题；之前手工执行能拿到 IP，是那次 STUN 成功了。

结论与改动：

- `publicip.ts` 现在解析 `UDP Stun Type` 写进日志和 `probeDetail`，空结果会解释成「STUN 未打通」而不是无话可说；
- 公网地址的主来源改为 HTTPS echo（`ip.3322.net` → `icanhazip.com` → `api.ipify.org`），实测返回 `219.143.23.90`，与手工查的一致；
- 手填地址仍然优先（`effective: 10.91.60.10` 的例子见日志）。

### 3.2 成员侧原来会「抢跑」握手

`startMember()` 只等 sidecar 的 RPC 端口就返回，**本地 port-forward 监听还要 ~250ms 才起来**。原来的 `tryTunnel` 紧接着就 `MemberControl.connect()`，于是：

```
LinkError: connect ECONNREFUSED 127.0.0.1:63604
    at Socket.<anonymous> src/main/modules/net/control.ts:520
```

——隧道其实是好的，却被判成 `NETWORK_UNREACHABLE`，然后整个候选被放弃。现在 `connectMemberControl()` 会对 `NETWORK_UNREACHABLE` / `HEARTBEAT_TIMEOUT` 重试 4 次（400/800/1200ms 退避），版本/加载器/认证类错误立即失败。单测覆盖：`retries the control handshake while the sidecar is still opening its port-forward`。

## 4. 中继真机实验：没通（2026-10-24 19:06）

想验证"双方都连不上对方、只能靠中继"的场景，起了**第三个** EasyTier 进程当中继：

- 拓扑：房主 `-p tcp://<lan>:<relayPort>`，成员 `-p tcp://<lan>:<relayPort>`（成员完全不知道房主地址），中继节点在同一网络名/密钥下 `-l tcp://<lan>:<relayPort>`、无 port-forward、无 TUN。
- 观察：
  - 中继节点 202–216ms 就绪（RPC 可连）；
  - 成员的 sidecar 确实连上了中继：`CORE::INSTANCE::CONNECTION … new peer connection added … remote_addr: tcp://10.33.135.230:<relay>`；
  - 成员的本地 port-forward 端口能 accept TCP；
  - 但控制面握手**每次都是 `read ECONNRESET`**：5 次重试、跨 ~40 秒，全部一样。
- 结论：**"仅靠中继"这条路径没有被证明可用**。要么三个节点没真正合并进一个虚拟网络（网络名/密钥不一致、或 `--private-mode true` 拒绝转发），要么房主的 `192.168.77.1` 代理映射在中继链路上不可路由。
- 下一步诊断（下次开工先做这个）：房主和成员都起来后，用
  `easytier-cli --rpc-portal 127.0.0.1:<relayRpc> peer`
  读中继自己的 peer 表，看房主和成员是否互相可见；再对比 `--private-mode true` 与不加它的差别。
- 复现脚本保留在 `src/main/modules/net/__tests__/real-relay.test.ts`（**`describe.skip`**，文件头写了现象），等有真公网中继时改回 `describe` 直接跑。

## 4.5 出口地址是会变的（2026-10-24 两次实测）

同一台机器一个小时内：出口公网 IP `219.143.23.90` → `219.143.23.125`；局域网地址 `10.91.60.10` → `10.33.135.230`。所以：

- 手填的公网地址**会过期**（运营商 NAT 池、DHCP 换网），「设置 → 联机」里手填只适合做兜底，长期还是靠探测；
- 文档、邀请码、截图里的地址都不能当常量引用。

## 5. 没验证到的

- **真正的跨网络**：两个不同出口的设备之间（需要对方机器，或一次真实的端口映射）。
- **中继转发**：见 §4——配置/UI/TCP 可达性测试都有，真机"仅中继"拓扑未通。
- **CGNAT 场景**：运营商级 NAT 下没有端口映射，必须中继；这一点只能靠用户侧的机器验证。
- **打包后 UI**：agent 会话起不了 Electron GUI（见 `docs/12` §9），`设置 → 联机` 面板要本人双击启动后点一次。

## 5. 复现

```powershell
# 需要 release/win-unpacked/resources/easytier（或设置 MCL_EASYTIER_BUNDLE 指向别处）
$env:MCL_REAL_TUNNEL='1'
npm.cmd --prefix mc-launcher exec vitest run src/main/modules/net/__tests__/real-tunnel.test.ts --reporter=verbose
```

默认（不设环境变量）该文件整组 skip，不会拖慢常规 `npm test`。

## 6. 2026-12-29 短码修复与端到端复查

审计发现 6 位短码有两处缺陷，已按 `docs/04` §6.2.1 的两层模型修复：

1. **安全模型回退**：`createRoomIdentity()` 的 `netSecret` 恢复为 `crypto.randomBytes(32)`，不再由 6 位短码派生；短码只在 LAN 发现公告与 LAN 控制面监听上使用独立的 `deriveLanJoinSecret(code)` token，隧道/alias 控制监听仍只接受长票里的随机 256-bit token。`HostControl` 对失败 HELLO 按 IP 限速（默认 5 次/60 秒锁定 60 秒）；该限速只统计失败握手，**不防御能收到明文多播的同局域网客户端**，LAN 短码加入与 Minecraft LAN 世界同属“同网可信”边界。
2. **端口错配**：6 位短码改为只在同一局域网有效——房主通过 UDP 多播 `224.0.2.60:4446` 公告短码与 LAN 控制面端口（无密钥），成员 `joinByCode()` 发现后建立控制面连接，世界端口一律由 `WELCOME`/`EVENT` 提供（普通开房是 Minecraft 随机端口，独立服可为任意端口）。跨网加入必须使用完整 `MCL1.` 邀请码。
3. **顺带修正**：`shareServer()` 之前没有把已监听端口写入 `HostControl.world`，导致 `WELCOME` 里世界端口为空；现已在启动成员前 `setWorld({port,...})`。`join()` 的忙碌校验移到短码分支之前，已在房间时再按短码不会泄漏旧连接。UI 把「6 位短码（同局域网）」「完整邀请码（跨网）」拆成两个复制按钮并更新提示。

### 6.1 本轮实测结果

| 测试 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm.cmd run typecheck` | **通过**（exit 0） |
| 全量检查 | `npm.cmd run check` | **通过**：Test Files 87 passed / 15 skipped；Tests 720 passed / 29 skipped |
| 短码真实 LAN 端到端 | `MCL_REAL_SHORTCODE=1 npx vitest run src/main/modules/net/__tests__/real-shortcode-lan.test.ts --reporter=verbose` | **通过**（1 passed，1803ms）：真实 UDP 多播发现 + 真实 TCP 控制面；短码 `EMKDHQ` 加入成功，世界端口 `57342` 连通 `MCL-E2E-WORLD-OK`；房主改端口为 `57343` 后成员同步并连通 `MCL-E2E-WORLD-2-OK`；未知短码 `ZZZZZZ` 返回 `INVITE_INCOMPLETE`、`state=error, transport=none`；房主离开后成员收到断开。全程 `tunnel=null`、`tunnel.state=idle`。 |
| 真机 EasyTier 隧道（长票回归） | `MCL_REAL_TUNNEL=1 MCL_EASYTIER_BUNDLE=release/win-unpacked/resources/easytier npx vitest run src/main/modules/net/__tests__/real-tunnel.test.ts` | **通过**（1 passed，3278ms）：改用随机网络密钥后「WAN 端点 → 隧道 → 控制面 WELCOME」仍通过；结束后无 `easytier-core` 残留进程。 |

证据文件：`docs/evidence/shortcode-lan-e2e.txt`。

### 6.2 仍未验证 / 边界

- 仍只验证了**同一台机器**上的 LAN 短码多播/控制面/端口连通（真实多播回环 + 真实 TCP）；两台物理设备之间的多播可达性（含多网卡/防火墙）与真实 Minecraft 客户端进服未在本轮复跑（`.e2e` 实例不存在，`MCL_REAL_LAN` 仍跳过）。
- 6 位短码**跨网**加入已取消：没有注册服务器或房主审批机制时，30-bit 短码不能安全地充当远程能力凭证；跨网请发完整邀请码。
- 短码未做 10 分钟定时轮换：当前随房间存活（房间默认 12 h 自动关闭，房主可随时关闭）。
- 同局域网安全边界：房主多播公告是明文，WELCOME 只用短码派生的对称 token 签名，同网窃听者可获得短码并正常加入或冒充房主控制面；这不是新的远程风险（隧道密钥已随机化），但若需要防同网攻击，需要另做协议增强（发现请求/响应不广播短码 + WELCOME 用房间 Ed25519 签名 + 房主确认），不在本次改动范围内。
- 默认发现的中继 `183.66.27.22:39409` 从 GitHub Azure runner 不可达；房主配置社区中继 `tcp://us01.225284.xyz:11010` 的跨网路径已在 §7 实测通过（成员 `transport=relay`）。`real-relay.test.ts` 仍保持 `describe.skip`，§4 的“仅中继”复现实验未复跑。
- 实体第二台 PC、真实 Minecraft 客户端跨网进服、CGNAT、打包后 UI 双击验证仍未完成（见 §5 与 §7.4）。

## 7. 2026-12-29 两台设备真实跨网验证（完整邀请码）

### 7.1 拓扑

| 端 | 位置 / 系统 | 网络出口 | 说明 |
|---|---|---|---|
| 房主 | 本机 `GL-SXWBSCOOREEJ` | WLAN `10.33.135.230`（BUAA-Mobile），公网出口 `219.143.23.125`，日志时点 | Windows，EasyTier 2.7.0 使用打包内置副本，自动公网探测开启；被 NAT，无公网入站 |
| 成员 | GitHub Actions `windows-latest` runner（Azure） | `172.134.241.96`（runner 日志内 `api.ipify.org` 返回值） | 全新 checkout 临时分支 `dae548c`，EasyTier 2.7.0 从 GitHub release 下载并校验 SHA256 |

- 邀请：**完整 `MCL1.` 传票（1071 字节）**，房间短码 `K9KR3E`，TTL 30 分钟；通过环境变量交给成员侧。证据文件不保存传票本身。
- 房主侧手动增加一个可达的社区公共中继 `tcp://us01.225284.xyz:11010`（来自 <https://ruixuan.online/uptime/easytier> 公共节点列表），所以邀请里共 2 个 relay 端点：自动发现到的 `tcp://183.66.27.22:39409` + 上面配置的中继；另有 WAN/LAN 端点。
- 世界：房主在 `0.0.0.0:57664` 运行 TCP 替身服务（回 `MCL-CROSSNET-OK`），不是 Minecraft 本体。
- 成员侧执行的是真实 `RoomService`（`npm run build` 之外用 Vite 把 `net` 模块打成单文件 `crossnet-probe.mjs`，Node 24 在 runner 上运行），不是伪造日志。

### 7.2 结果：两台设备真实跨网通

成员侧按 `wan → lan → relay → relay` 顺序候选：

| 候选 | 结果 |
|---|---|
| `tcp://219.143.23.125:57669`（WAN） | `NETWORK_UNREACHABLE: control connect timeout`（主机在对称 NAT 后，公网入站不可达） |
| `tcp://10.33.135.230:57669`（LAN） | 同上（不在同一局域网） |
| `tcp://183.66.27.22:39409`（默认发现的共享中继） | 同上（runner 到该中继 TCP 连接超时；同机探针实测 `225284.xyz:11010`、`easytier.weiai.org.cn:11010`、`183.230.36.171:11010`、`us01.225284.xyz:11010`、`et.basd1.de:11010` 可达，`mc.yqst.top` 被拒、`et.0612.fun` 超时、`183.66.27.22:39409` 超时） |
| `tcp://us01.225284.xyz:11010`（房主配置的社区中继） | **成功**：EasyTier `new peer connection added … remote_addr tcp://us01.225284.xyz:11010`；成员 `state=connected, transport=relay, tunnel=up, worldPort=57664, localWorldPort=58904, members=2`；WELCOME 房主 `mc=1.20.1/vanilla` |

- 成员连到本地 EasyTier 端口转发 `127.0.0.1:58904`，服务端替身收到探测并返回 `MCL-CROSSNET-OK`（成员 `member_result.ok=true`）。
- 房主日志：`member joined {memberId:"3138f7cf0afa"}` → `host_result {probes:1, joinedSeen:true, members:1, worldPort:57664}`，随后成员 `client_leave`，房主 `host_exit=0`，两侧均无残留 `easytier-core`。
- 完整证据：[docs/evidence/crossnet-ticket-e2e.txt](evidence/crossnet-ticket-e2e.txt)。

### 7.3 测试中发现并修复的缺陷

- **邀请里的多个 relay 端点只有第一个会被尝试**：`RoomService.tunnelPeers()` 原来用 `payload.endpoints.find(kind === 'relay')`，只取第一个中继。第一次带两个中继运行时，成员尝试完 WAN/LAN/默认中继（183.66…）就失败，邀请里的第二个中继（us01…）根本没进入候选。
- 修复：`tunnelPeers()` 改为遍历全部 `relay` 端点（去重），并新增单测 `tries every relay endpoint in the invite, not only the first one`；提交 `d784fd8 fix(net): try every relay endpoint in the invite, not just the first`。修复后重跑同一拓扑，第 4 个候选命中并成功。
- 这直接对应 7.1 的“配置了可达中继”，也说明为什么不用此修复时带备用中继的邀请会形同虚设。

### 7.4 边界与结论

- **已证明**：两台位于不同网络出口的 Windows 设备（本机 + GitHub Actions Azure runner）用**完整邀请码**经真实 EasyTier 2.7.0 侧车建立隧道（经公共中继），完成控制面 WELCOME + 世界端口转发 + TCP 数据往返。这是首次跨越“两台设备 / 两个网络”的实测通过。
- **未证明**：
  - 不是 Minecraft 客户端/服务端真实进游戏；世界是 TCP 替身服务，进游戏最后一步仍需结合 `docs/08` 与原版限制验证。
  - 不是 Electron UI 操作，成员侧通过打包出的真实 `RoomService` 模块执行；打包版 UI 仍需人工双击确认。
  - 成员是 GitHub Actions 托管的临时 Windows runner，不是实体第二台 PC（但确实是第二台设备、第二网络）。
  - 主机位于对称 NAT 后，**WAN 直连与 P2P 打洞均未打通**；本轮成功走的是中继。
  - 默认自动发现仅给出 `183.66.27.22:39409`，它在 GitHub Azure runner 上不可达；`public.easytier.top` / `public2.easytier.cn` 静态兜底仍不可用（官方公共节点已关闭）。所以“开箱即用”的跨网仍受默认中继可达性限制；需要在房主设置里配置可达中继（现有设置入口）或改进内置中继发现的多源/测速/降级（见审计建议）。
