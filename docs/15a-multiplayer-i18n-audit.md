# 15A · 联机增强 + 自动汉化：实施前核对报告（待确认）

> 日期：2027-01-02
> 状态：**第一步核对完成；未改产品代码，未改 docs/15**。本文件供确认；确认后再按第 4 节实施。
> 核对范围：`docs/10-handoff.md`、`docs/15-multiplayer-i18n-plan.md`、`docs/04-multiplayer-design.md`、`docs/08-p0-6-lan-e2e.md`、`docs/13-link-real-e2e.md`，以及 `src/main/modules/{net,mods,sdk}`、`LinkPage.tsx` / `ModsPanel.tsx` / `DownloadPage.tsx`、最近 git 提交。文中的 `文件:行号` 与提交号均可在当前工作区复核。

---

## 0. 结论摘要

1. **`docs/15` 的大方向仍成立**：不另造数据面协议，继续用 **EasyTier 2.7.0 no-TUN + MCL1 票据 + RoomService/MCL1 控制面**；自动汉化走「模组自带中文 → CFPA 社区译文 → 机翻补缺」分级，生成独立资源包。自动汉化目前**完全没有实现**，是纯增量工作。
2. **但 `docs/15` 有 6 处现状/假设必须修正后才能照做**（详见 §2）：
   - **公共中继已经是默认启用**：代码会自动请求 `etnode.zkitefly.eu.org` 并把发现的节点及静态兜底节点写进 EasyTier 的 `-p` 参数（`relay-discovery.ts:22-34,128-170`、`room.ts:972-985,1260-1270`、`args.ts:152-155,191-194`），与 `docs/04` §7.4：「公共社区节点默认关闭；用户显式添加」和 `net/README.md:61` 相反。**这是 D4 的核心，不是「是否新增内置列表」，而是「现有默认行为是否保留」。**
   - **G2 说「缺中继发现/探测/自动降级」不准确**：发现、缓存、TCP 探测（`testRelay`）、邀请内全部 relay 逐一尝试（`d784fd8`）都已存在；真正缺的是**健康预检与排序、`forceRelay`、结构化 NAT 显示、以及 relay 状态展示错误**。
   - **G6 / §2.2 的 `HOST_LEFT → ROOM_CLOSED` 映射已经不需要**：控制面收到 `CLOSE` 帧本来就转成 `ROOM_CLOSED`（`control.ts:673-680`）；真正缺的是「房间已关闭后，持旧票据晚到的成员」没有大厅 tombstone 可查。
   - **大厅心跳里「房主在过期前重签」现有公开 API 做不到**：`copyInvite()` 仅在票据已过期时重签（`room.ts:709-725`），`issueCurrentTicket()` 是私有方法（`room.ts:1103`），需要新增可显式刷新票据的方法。
   - **`docs/15` 引用的 SEC-NET-06 被过度解读**：SEC-NET-06 实际是「不实现启动器内 HTTP API 给外部调用；渲染进程只走 IPC」（`docs/02:605`），不禁止主进程调用外部 HTTPS 大厅；真正需要改的是 `docs/01:50,1160` 与 `docs/04:903` §7.5：「不做公网大厅/匹配」。
   - **基线/行数已变化**：当前 HEAD `bf3df48`、测试 741 passed；`docs/15:365` 写的是 `d024c99` / 736 passed（多出 `bf3df48` 等 5 个提交）。`LinkPage.tsx` 现为 784 行（`docs/15:47` 写 785）。
3. **必须复用、不得重写的资产已盘点**（§3）：MCL1 票据/Ed25519、HostControl/MemberControl、EasyTier 参数与固定哈希、LAN 多播短码（LAN-only 随机密钥模型，2026-12-29 已加固）、服务端分享、LAN 世界发现、SDK sidecar、JobRegistry、ZIP reader/writer、options.txt 原子写、safeStorage 注入模式等。
4. **最小改动可以拆成不互相阻塞的四块**：不依赖决策的修复与「缺版本 → 下载页预选」→ 离线 PoC（需 D5 批准开始）→ 大厅/跨网 6 位码（需 D1–D3）→ 自动汉化（需 D6/D7；社区汉化部分不依赖 D6）。建议确认后按此顺序实施，避免先写大厅再回头改票据/UI。
5. **待拍板项**：沿用 D1–D7 并更新 D4 的表述；新增 D8（联网翻译的触发方式：手动一键还是自动执行，建议手动）。详见 §5。

---

## 1. 基线与证据口径

| 项 | 本轮实测（2027-01-02） | 证据 |
|---|---|---|
| 仓库 / HEAD | `D:\DSH-工作文件\mc-launcher`；`bf3df48`（2027-01-01 03:39 +0800，`fix(mods): support >2GB packs and restore NeoForge metadata`） | `git rev-parse HEAD`、`git log -1` |
| 工作区 | 仅 `?? docs/15-multiplayer-i18n-plan.md`（未跟踪）；本轮新增本文件后仍不改源码 | `git status --short` |
| 改动前 typecheck | **退出码 0** | `npm.cmd --prefix mc-launcher run typecheck` |
| 改动前 test | **90 passed / 15 skipped 文件；741 passed / 29 skipped 测试**（6.11s） | `npm.cmd --prefix mc-launcher run test` |
| `docs/15` 写的基线 | `d024c99` 之后 736 passed（`docs/15:365`）已过时；`d024c99..HEAD` 有 5 个提交：`0e7d14c`、`feaa23f`、`e156ea0`、`72bc665`、`bf3df48` | `git log --oneline d024c99..HEAD` |
| 真机/外部条件 | 无第二台实体设备、无 DeepL key、本机未安装 Ollama（`Get-Command ollama` 无结果） | 本机检查 |

> 说明：PowerShell `Get-Content | Measure-Object -Line` 会少计部分多行字符串中的行；本报告行号以 `read` 工具/编辑器行号为准。

---

## 2. 逐项核对 `docs/15`

### 2.1 §1.1「已经具备」逐行核对

| `docs/15` 条目 | 核对结果 | 当前证据（文件:行号 / 提交） |
|---|---|---|
| EasyTier 2.7.0 固定版本、SHA-256、随包、no-TUN、专用 alias | **属实，保持原样复用** | `src/main/modules/net/easytier.ts`、`args.ts:129-196`；票据强制 `provider:'easytier'`/`version:'2.7.0'`（`ticket.ts:374-377`） |
| 房主/成员生命周期、MCL1 Ed25519 ticket、HMAC 控制面、5s/15s 心跳、成员表/延迟、关房通知 | **属实** | `room.ts`、`control.ts`、`ticket.ts`；`shared/net.ts:309-353`；net 测试文件确为 **16 个** |
| 同 LAN 6 位 Crockford 码 `MCL-XXXXXX`，UDP 多播 `224.0.2.60:4446` + LAN 控制面加入，世界端口取自 WELCOME | **属实，且 2026-12-29 已改为 LAN-only 安全模型**：网络密钥为随机 256-bit，短码只派生出独立的 LAN-only token，世界端口从 `WELCOME` 取 | `shortcode.ts:4-17,42-45`；`lan-announce.ts:18-21`；`room.ts:322,543-656`；`control.ts:299-317`；提交 `1a8233c`、`72875e7`；`room.test.ts:555,575,579,705`；`docs/13:115-141` |
| 完整 `MCL1.` 邀请码经 WAN/LAN/每个 relay 端点逐一尝试；端口转发；握手重试 | **属实**；补充：直连 LAN 控制面先试（`room.ts:480-493`），再进入隧道候选 `WAN → LAN peer → 邀请中全部 relay → 本机配置/发现 relay`（`room.ts:1364-1386`），每候选建立成员 sidecar；握手重试 4 次（`room.ts:1307-1357`） | 提交 `d784fd8`（遍历所有 relay）；`docs/13:143-186` |
| 房主日志发现 LAN 端口；`shareServer`；房主可开 LAN 或分享独立服 | **属实，且「服务端分享」是一整条成熟链路，不能只当一行**：`shareServer()` 直接设置真实端口、发公告、起隧道；`ServerPage` 有「分享此服务器」+ 复制短码/完整邀请码；`server/service.ts` 还能把客户端 mods 复制进新服并导出客户端整合包 | 提交 `3c1170f`、`2d91098`、`c86fe2c`、`72875e7`；`room.ts:353-433`；`ServerPage.tsx:40-90,163,336-337`；`server/service.ts:327,645` |
| 错误码与中文文案、手动映射、诊断脱敏、SDK sidecar 清单 | **属实**；实际错误码 27 个（含 `ROOM_CLOSED`/`HOST_LEFT`/`RELAY_*`）；SDK sidecar 已有完整实现（清单校验/命令白名单/SHA-256/启动/停止），LinkPage 已内嵌 SDK 标签页 | `shared/net.ts:15-75`；`sdk/service.ts:18-30,154,298,323`；`LinkPage.tsx:607-613`；`SdkPage.tsx`（184 行） |
| LinkPage：角色/实例、短码/完整邀请码分开复制、隧道徽标、LAN 世界面板、手动指引、诊断、设置页 | **属实**；行数 784（文档写 785）。短码/完整邀请码两按钮见 `LinkPage.tsx`（`copyInvite` 442-453、`copyShortCode` 455-462）；LAN 世界面板 `LanWorldPanel` 252-306，已消费 `lanWorlds`/`joinLanWorld`；不过 `net/README.md:133` 仍写「LinkPage 尚未消费」，已过时 | `LinkPage.tsx:65,174,252-306,372,442-462,637,754`；`net/README.md:133` |
| 版本/加载器类型不一致在加入前/连接时拦截 | **部分属实**：只在传入了 `instanceId` 且本地实例存在时才预检（`room.ts:1662-1664`），且只比较 `mcVersion` + `loader.type`（`room.ts:1665-1678`）；控制面也只校验 `mcVersion`/`loader` 类型（`control.ts:312-317`）。**没有任何 `loaderVersion` 比较**；且成员 HELLO 的 `memberIdentity` 用的是票据里的 `payload.mc`（`room.ts:1396-1408`），不是所选实例的真实版本，所以一旦预检被跳过（例如未选实例），控制面也发现不了差异 | `room.ts:1658-1679,1396-1408`；`control.ts:312-317` |

### 2.2 §1.2 差距表（G1–G8）核对

| # | 文档结论 | 判定 | 需要修正/补充的事实 |
|---|---|---|---|
| G1 | 6 位码仅同 LAN；无跨网会合/大厅 | **仍属实**（缺大厅）；但注意 2026-12-29 已把「跨网短码」明确取消为 LAN-only（`docs/13:136-137`、`docs/04:612-619`），新增大厅跨网 6 位码等于**反转这项已写进文档的安全口径**，必须同步修改 docs/04、docs/06、docs/13、net/README | `shortcode.ts:4-17`、`room.ts:543-656`、`docs/13:136-137,139` |
| G2 | 缺可用默认中继列表/健康探测与自动降级；缺 NAT 类型/连接质量展示；缺强制中继 | **部分过时**：中继发现（`relay-discovery.ts`，`bb6815e`）、所有 relay 端点逐一尝试（`d784fd8`）、`testRelay` 4s TCP 探测（`room.ts:1094-1101`）、公网探测与 `UDP Stun Type` 解析（`publicip.ts:88,152-191`）已存在；**缺的是**：(1) 候选 relay 在启动前无健康排序/剔除；(2) 无 `--disable-p2p`/forceRelay；`forceRelay`/`--disable-p2p` 全仓搜索无实现；(3) NAT 类型只进日志/`probeDetail` 文本，未进入 `RoomInfo`/`NetSettings` 结构化字段；(4) **两个真实展示 bug**：`RoomInfo.tunnel.relay` 只要 `relayPeers.length>0` 就为 true（`room.ts:1754`），导致直连房间也显示「中继」徽标（`LinkPage.tsx:65,657`）；成员走 relay 候选时，`MemberControl` 连接发生在 `this.transport` 被置为 `relay` 之前（`room.ts:1274-1276`），`memberIdentity()` 发 HELLO 的 `path` 依据旧 `transport`（`room.ts:1396-1408`），房主侧成员路径会记成 `direct` | `relay-discovery.ts:22-34,128-170`；`room.ts:976,1262,1364-1387,1754,1274-1276,1396-1408`；`args.ts:152-155,191-194`；`control.ts:334`；`LinkPage.tsx:65,657` |
| G3 | 只有 HostControl 失败 HELLO 按 IP 锁定（5 次/60s）；LAN 多播无鉴权；无大厅/配额/退避 | **基本属实**（5 次/60s/锁 60s 见 `control.ts:81-83`）；走廊冲突要收窄：`docs/01:50,1160` 与 `docs/04:903` §7.5 的「不做公网大厅/匹配」是真冲突；`SEC-NET-06` 只禁「启动器对外 HTTP API / 渲染进程直连本机 HTTP」（`docs/02:605`），**不阻止主进程调用外部 HTTPS 大厅**。LAN 多播明文无鉴权属实（`lan-announce.ts:5-15`） | `control.ts:49-53,81-83`；`docs/02:605`；`docs/01:50,1160`；`docs/04:900-905` |
| G4 | 仅比对 mcVersion + loader 类型；无 loaderVersion；不匹配只弹错；LinkPage 不跳转；DownloadPage 无路由参数 | **全部属实**（详见 §2.3.2）：`TicketPayload.mc` 只有 `{version, loader}`（`ticket.ts:44-57,394-396`）；`RoomInfo.host` 只有 `{name, mcVersion, loader}`（`shared/net.ts:198-202`）；`control.ts` HELLO/WELCOME 只有 `mcVersion/loader`（`control.ts:17-23,39-41,343-356,511-521`）；`router.ts` 无 query 且 `#/download?...` 的 `first` 含 `?`，会落到 default → home（`router.ts:10-13,26-27,75-76`）；`DownloadPage.tsx` 无 query 读取且默认自动选推荐加载器（`DownloadPage.tsx:217-237,295-305,348-351`）；LinkPage 无版本/加载器不匹配后跳转（只有 `navigate('/settings/link')` 与 `/instances`） | 同左；IPC details 传递见 §2.3.2 |
| G5 | 离线账户一键直连：`LinkPage.enterWorld()` 对非 Microsoft 强制 `startGuided()`；`docs/08` 实测 quickPlay 报「无效会话」；LAN 浏览器可进；唯一剩余 P0 阻断 | **仍属实**：`premium = kind === 'microsoft'`（`LinkPage.tsx:372`），非 premium 进 `startGuided()`（533-537）；LAN 世界面板对非 premium 也只走 `onStartGuided`（283-288）；Authlib 账户同样被当作非 premium（372-379）。**尚未做任何离线 PoC**：仓库无 `docs/16-offline-join-poc.md`，搜不到 loopback/LAN 浏览器启动模式或 `quickPlay` 绕行实现；`docs/08:5,50-63,76-81` 仍然有效 | `LinkPage.tsx:252-306,372,533-537`；`docs/08:5,50-63,76-81`；`room.ts:772-805`；`docs/07` 仍把该条列为 FAIL |
| G6 | 旧票据进已关房间返回 `NETWORK_UNREACHABLE` 而非 `ROOM_CLOSED`；无 429/审批错误；NAT 失败泛化 | **事实基本属实，但原因/改法要修正**：(a) 已有 `ROOM_CLOSED`/`HOST_LEFT`/`RELAY_UNAVAILABLE`/`RELAY_REQUIRED` 错误码（`shared/net.ts:15-43`）；(b) **显式关房时成员已经收到 `ROOM_CLOSED`**（`control.ts:673-680`），`room.test.ts:575/579` 已断言；不需要 `HOST_LEFT → ROOM_CLOSED` 的映射；(c) 真正缺口是「没有大厅/tombstone 时，晚到的旧票据无法区分房间不存在、已关闭、网络不可达」，只能得到 `NETWORK_UNREACHABLE`（`room.ts:510-513`）或 `PORT_MAPPING_REQUIRED`（`room.ts:521-524`），现有测试也允许二选一（`room.test.ts:555,705`）；(d) 大厅带来的 429/审批类错误码确需新增 | `control.ts:673-680`；`room.ts:510-524,1544-1552`；`room.test.ts:555,575,579,705` |
| G7 | 大厅/房间列表稳定防刷 | **仍属实（无大厅）**；与 G3 同一决策 D1/D2 |
| G8 | 兼容旧 MCL1 票据/已有测试 | **属实**（16 个 net 测试文件；opt-in 真机测试另有 `real-lan`/`real-tunnel`/`real-shortcode-lan`/`real-relay`）。新字段必须可选（`TicketPayload.mc.loaderVersion?`），**票据版本仍为 v1**，不升版本、不改签名覆盖格式（canonical JSON 自动包含新字段） | `ticket.ts:14-25,219-249,341-403`；`vitest.config.mts`（仅 `src/**/*.test.ts` 纳入默认测试） |

### 2.3 §2 方案假设逐项核对（含协议细节）

#### 2.3.1 大厅协议（§2.2）与现有代码的接口约束

| 假设/步骤 | 现状 | 影响/最小修正 |
|---|---|---|
| 房主用 `POST /v1/rooms` 注册 6 位码、票据、版本摘要，`registrationSecret` 仅存 hash | 无大厅；6 位码由 `deriveCode(roomId)` 从随机 16B roomId 派生（`ticket.ts:145-147,184-204`），不是客户端随便生成；同一 `identity` 的码不可改 | 大厅「`409 CODE_TAKEN` 后客户端重生成并对旧身份重签」需要新增「重建房间身份/换码」路径（`createRoomIdentity` 目前在 `create()` 内部一次性调用，`room.ts:287-293`），或由大厅接受服务端生成的 code 冲突重试（不要强改现有 `deriveCode` 绑定，以免旧票校验失效）。建议在大厅注册冲突时由客户端**重建房间**（关闭当前 LAN 房间后重新 create），而不是让同一 roomId 对应多个码 |
| 心跳每 25s，票据默认 10min，房主在过期前重签并通过心跳刷新 | `DEFAULT_TICKET_TTL_SECONDS=600`（`ticket.ts:25`）；`copyInvite()` 只在 `exp*1000 <= now` 时重签（`room.ts:709-725`），`issueCurrentTicket()` 私有（`room.ts:1103`）；`setWorldPort`/`updateSettings` 也会重签（`room.ts:741,1082-1084`） | 需要在 net 服务中新增**可显式刷新邀请票据**的方法（或让 `copyInvite` 在剩余 TTL 低于阈值时重签并更新票面）；大厅心跳/成员批准时取最新票据。不要在大厅存票据明文/日志（`docs/04:873-884`） |
| 审批队列 `GET .../requests?wait=25`、房主 UI 弹审批、审批后一次性取票 | 控制面有成员上限 8、失败 HELLO 限速；**无审批模型/无后台 HTTP 客户端** | 需要新增审批事件/方法（见 §4.5），LinkPage 房主侧新增请求卡片；`maxMembers` 由现有 `NetSettings.maxMembers` 沿用（`shared/net.ts:264`） |
| `GET /v1/rooms/{code}` 解析返回 host 版本/加载器/loaderVersion | 现有 `RoomInfo.host` 无 `loaderVersion`，票据也无（§2.2 G4） | 先做 §4.1 的 `loaderVersion` 扩展；大厅摘要字段与 `RoomInfo.host` 保持同名同形，不另起格式 |
| 成员拿到 ticket 后完全复用 `RoomService.join({ticket, instanceId})`；顺序写「LAN → WAN → 每个 relay → manual」 | 实际：先直连 LAN 控制面（`room.ts:480-493`），失败再走 `tryTunnel` 候选：WAN → LAN peer → 邀请内所有 relay → 本机配置/发现的 relay（`room.ts:1364-1386`），再 manual fallback | 大厅文档/UI 应按实际顺序描述；不修改 `join()` 的既有降级链。加入前预检可由 `previewInvite` 完成（无需先建隧道） |
| 票据在服务端短期保存、一次性发放、关房即删 + 15min tombstone | 无大厅 | 需客户端在审批通过后取票；大厅必须限制票据/secret 不出日志（`docs/04:884`）；**票据 2048B 上限、最多 4 个端点**（`ticket.ts:17-23`）意味着大厅不能通过票据塞大量端点；房间端点的 WAN/LAN 由房主现网决定 |
| 公开房间列表 | 文档 §2.2 协议未含列表；`docs/01` 禁止大厅匹配 | 默认按 D2=不做列表设计；若用户选做列表需先修订 `docs/01:50` |

#### 2.3.2 缺版本跳转与预选（§2.6）

| 假设 | 现状证据 | 最小修正要点 |
|---|---|---|
| `TicketPayload.mc.loaderVersion?` 可选，旧票无字段按 `null` | 现状无该字段；`validatePayloadShape` 只校验 `mc.version`/`mc.loader` 为字符串（`ticket.ts:394-396`），**不拒绝额外字段**；`issueTicket` 用 canonical JSON 覆盖全部 payload（`ticket.ts:219-249`） | 加可选 `loaderVersion?: string | null`；新票写入；旧票仍通过（`v` 仍为 1）；`MAX_TICKET_BYTES=2048` 仍够用（当前实票约 1KB） |
| `HELLO`/`WELCOME`/`RoomInfo.host` 增加 `loaderVersion?` | `control.ts` HELLO 校验只取 `id/name/mcVersion/loader`（`280-317`）；WELCOME `room` 只有 code/hostName/max/mcVersion/loader（`343-356`、`511-521`）；`RoomInfo.host` 只有 name/mcVersion/loader（`shared/net.ts:198-202`）；`InstancePort.get` 只暴露 `loader:{type}`（`room.ts:84-86`），而实例摘要本来有 `loader.version`（`shared/instance.ts` `LoaderSchema`；`core/version/load.ts:252-301 detectLoader` 已能解析版本） | 只在**已知**时输出字段（可选），避免破坏现有严格快照断言；`InstancePort.get` 的 `loader` 加可选 `version`，`lookupInstance` 读取；`assertMcCompatible` 在双方都有非空 `loaderVersion` 时再比，避免对旧数据误报；比较时应按 loader 类型归一路径（Forge 的 `detectLoader` 已 `normalizeForgeVersion`，Fabric/NeoForge 为库版本） |
| 新增 `previewInvite({ticket})`（或大厅 resolve）用于未连接前预检 | `parseTicket()` 已是纯本地校验（`ticket.ts:256-319`），不依赖隧道；`RoomService` 目前只在 `join()` 里 parse（`room.ts:466`） | 新增 `previewInvite` 纯方法只做 parse+返回摘要（不写房间状态、不改旧 `join`）；管理 LAN 6 位码没有票据，只能沿用发现后的错误/摘要 |
| 错误 `details` 带 `host:{mcVersion,loaderType,loaderVersion}`，IPC 保留 | 主进程错误整形会保留 `toShape().details`（`kernel/error-shape.ts:74-112`；`ticket.ts:85-97`；测试 `kernel/error-shape.test.ts:68-78`）；**但渲染层 `describeError()` 只拷 `technicalMessage` 与 `causeCode`，丢掉其余 details**（`backend.ts:259-297`） | 需要把 `details`（或明确提取的 `host`）纳入 `UiErrorInfo` 并传给 LinkPage；或者 LinkPage 捕获原始 `IpcError` 读取 details；或直接依赖 preview/room.host 不靠异常 details。三种取最小改动，建议给 `UiErrorInfo` 加可选 `details` 并只透传非敏感字段 |
| `LinkPage` 本地实例不匹配时在调用 `backend.link.join` 前拦截并展示「下载该版本」卡片 | LinkPage 目前只在 join 抛错后 `setActionError(describeError(cause))`（`LinkPage.tsx:410-440`），不显示 host 版本卡片也不跳转；`room.host` 只显示 mcVersion/loader（`LinkPage.tsx:89,647-658`） | 用 `room.host`（房主视角）或 `previewInvite`（成员粘贴票据时）比较本地所选实例；缺少版本时展示卡片 + 按钮 `navigate('/download?mc=...&loader=...&loaderVersion=...')`；保留 6 位短码 LAN 流程不强制 |
| `router.ts` 支持 `#/download?mc=...&loader=...&loaderVersion=...`，不影响现有无 query 路由 | `router.ts` 无 query 字段；`parseHash` 直接 `raw.split('/')`（`router.ts:10-13`），`#/download?mc=...` 目前会被当作未知路由落到 home（`75-76`）；`DownloadPage` 不接收 route 参数 | 先按 `?` 拆出 `pathPart` 与 `query`（保留原 `path` 值格式），`Route` 增 `query?: Record<string,string>`；`DownloadPage` 用 `useRoute()` 或由上层传 query；无 query 路由行为保持不变 |
| DownloadPage 预选：类型/MC 版本/加载器版本；找不到不假装已选 | `TYPES` 已含 vanilla/forge/neoforge/fabric/quilt（`DownloadPage.tsx:27-35`）；`type` 默认 `vanilla`、`versionId` 默认空、`loaderList` 依赖 `[loaderType, versionId]`（`217-237`）；现有自动选择 effect 会选推荐/最新稳定版（`295-305`） | 预选优先级必须高于自动选择：URL 指定 `loaderVersion` 存在 → 选中；不存在 → 显示黄色提示且**不自动替换成推荐版**（或明确“已改为推荐版”并要求确认）。`mc` 不在 manifest → 保留原选择并横幅提示。顶部显示「来自联机房间：房主使用 Minecraft X · Loader Y Z」横幅（可关闭）。装完不自动开始导入/联机，回联机页重新输入 |
| 装完后重试 | 会话状态：LinkPage 的输入 `invite` 是组件本地 state，跳转后卸载丢失（`LinkPage.tsx:433-440` 一带） | 文档允许重新输入；如要保留 6 位码可在 sessionStorage 仅存非秘密短码；**不要把完整 MCL1 票据写入 localStorage/sessionStorage**（`docs/04:877` 精神：秘密不落渲染进程持久化） |

#### 2.3.3 中继/关房其它修正（§2.7 / G6）

- `RoomInfo.tunnel.relay` 目前 = `transport === 'relay' || relayPeers.length > 0`（`room.ts:1754`）。这不仅让链接页徽标误报（`LinkPage.tsx:65`），还使 `LinkPage.tsx:657`「中继: 是」对纯 LAN/P2P 房间也显示是。**最小改法**：把 `tunnel.relay` 改为「当前成员/房间实际经中继」语义（现有测试没有对 `tunnel.relay` 的断言，可安全修）；另外用 `NetSettings.relayPeers`（`room.ts:1019-1033`）展示「已配置/已发现 N 个」。`LinkPage` 的 `netSettings` 是一次性 `useAsync(..., [])`（`LinkPage.tsx:383`），发起房间/隧道后不会刷新，`relayCount`（388 行）可能一直是 0——应在 room 状态事件时重载 settings 或从 room 事件携带的数量显示。
- 成员 HELLO 的路径 bug：`tryTunnelPeer` 先 `connectMemberControl()`（内部 `memberIdentity` 依据 `this.transport==='relay'` 决定 path），随后才设置 `this.transport`（`room.ts:1274-1276`）。修法：把候选 `via` 作为参数传给 `memberIdentity` / `MemberControl`，让 HELLO 携带真实 `path`；不改控制面格式。需补 `room.test.ts`：relay 候选成员的 `RoomMember.path==='relay'`。
- `publicip.ts` 已把 `stunType` 解析并写入日志/说明（`publicip.ts:88,166-188`），但 `PublicIpResult`/`PublicIpProbe` 仅 `{ip, detail}`（`shared/net.ts:281-285`），`RoomService` 只把 `detail` 存 `probeDetail`（`room.ts:927-957` 一带）。可加可选 `stunType`/`natHint` 到 probe 结果与 `NetSettings`，不破坏旧 schema（可选字段）。UI 文案：`UDP Stun Type=Unknown` ≠ 已失败（`docs/13:56`）；只如实展示，不承诺打洞成功。
- `forceRelay`：当前无任何实现；EasyTier 2.7.0 是否支持 `--disable-p2p` 需实施前用真实 sidecar `--help`/参数验证（本报告不假设）；加 `NetModuleConfig.forceRelay?`、`NetSettingsUpdateSchema.forceRelay?`、`args.ts` host/member 参数与 `TunnelPort` 透传；默认 false，旧调用不变。
- 中继健康排序：可在 `relay-discovery.ts` 增加带注入 `probeTcp` 的 `rankRelayPeers`（复用 `room.ts:1095` 的 `testRelayTcp` 思路），不新造网络栈；只在 D4 允许的公共发现/静态列表启用；用户自填 relay 始终保留，不因探测失败被删除（只排后并在 UI 标注不可达）。`tests/relay-discovery.test.ts` 现有测试（发现成功/空响应回退静态）应保持默认行为可配置，若 D4 选择改为默认关闭，必须新增开关测试并更新既有断言。
- 关房：`handleMemberClosed` 在显式 CLOSE 时会把 `error=ROOM_CLOSED` 保留，重连一次失败仍保留原 error（`room.ts:1467-1527`）；`control.ts` 已把 CLOSE 帧无视 reason 映射为 `ROOM_CLOSED`（`673-680`）。**不要**把所有网络失败都硬改成 `ROOM_CLOSED`（会误导 LAN 掉线/防火墙）；旧票据晚到只能通过大厅注册表/tombstone 才能可靠给出 `ROOM_CLOSED`，或维持现有 `NETWORK_UNREACHABLE` 文案并写清可能原因（`room.ts:511-513` 已写「房间可能已关闭、邀请码已过期，或双方不在同一网络」）。

#### 2.3.4 §2.8 改动范围缺口

`docs/15:199-207` 的联机改动清单遗漏了这些已存在且必须动到的文件（最小计划里补上，但只按需改）：

- `src/main/modules/net/relay-discovery.ts`（D4 开关、健康排序/静态名单处理）
- `src/main/modules/net/publicip.ts`（`stunType` 结构化输出）
- `src/main/modules/net/shortcode.ts` / `lan-announce.ts`（6 位解释与公告里的 `loaderVersion?`；LAN-only 模型与限速语义保持）
- `src/main/modules/net/config.ts` / `easytier.ts` / `args.ts`（`forceRelay`、relay 传递验证、持久化）
- `src/main/modules/net/index.ts`（新配置项装配；无需改冻结的 kernel/preload）
- `src/renderer/app/pages/ServerPage.tsx`（服务端分享已用同一 `shareServer`/短码；若 `loaderVersion` 或大厅开关影响分享入口，需同步提示；不重写其分享逻辑）
- `src/renderer/app/data/backend.ts`（`describeError` details / 新方法通道）
- `src/renderer/app/pages/LinkSettingsPanel.tsx`（D4 开关/公共中继说明/NAT 显示）
- `docs/06-user-guide.md`、`docs/13` §6.2/§6.3（跨网短码政策被大厅方案反转）与 `net/README.md`（安全模型 & 方法数）

### 2.4 §3 自动汉化核对

| 项 | 结论 | 证据/修正 |
|---|---|---|
| 是否已有汉化实现 | **没有**。仓库检索 `i18n|CFPA|translat|CubitAutoZhCn` 仅命中无关字面（如 `translateY`、`cfPackBytes`）；`src/main/modules/mods/` 只有 `archive.ts / metadata.ts / modpack.ts / downloader.ts / service.ts / handlers.ts / index.ts` | 全仓 grep；目录清单 |
| 模组元数据读取 | 可复用 `readModMetadata()`（解析 `fabric.mod.json`、Forge/NeoForge `mods.toml` 等，`metadata.ts:238`），它用 `openZipFile`（现在已是文件随机读取） | `mods/metadata.ts:238-292`；`mods/service.ts:231-246,362` |
| ZIP 读写 | 复用 `core/zip/reader.ts`（安全检查、CRC、随机读、流式提取；`openZipFile` 在 `reader.ts:598`，`extractEntryTo` 在 427）；生成资源包可用 `core/zip/writer.ts:36 createStoredZip`（**仅 stored 不压缩**，无 zip64，符合小资源包） | 现有实现；`bf3df48` 之前扫描界面已有 |
| `options.txt` | **有可复用的原子写/备份模式**：`applyGameLanguage`（`core/launch/options.ts:28-91`，保留其他行/CRLF、一次 `.bak`、`writeTextAtomic`）与 `applyGameFullscreen`（93 起）；**但没有 `resourcePacks` 的解析/写入/恢复函数**。`core/instance/share/export.ts:373-376` 只是原样复制 `options.txt`，不是“读取处理资源包” | `options.ts:28-91,93-`；`options.test.ts`；`export.ts:373-376`。`docs/15:368` 的结论（需新增）成立，但表述应改为「有语言/全屏的原子写函数可扩展，无 resourcePacks 助手」 |
| 实例目录解析 | 可复用 `gameDirectory()`（`core/instance/settings.ts:17`）与 mods 服务里 `resolveInstance` 的 `instanceDir/gameDir` 解析（`mods/service.ts:225-226`） | 同上 |
| 任务编排/取消 | 可复用 `JobRegistry`/`JobContext`（`core/job/kernel.ts:67-266,306-424`），mods 导入任务已用同一模式（`mods/service.ts:140-162,1081+`） | 同上 |
| 密钥存储 | 可复用现有 safeStorage 注入模式：`modules/catalog/secure-storage.ts`（`encryptStringAsync`/`decryptStringAsync`，拒绝 `basic_text`）与 `core/curseforge/settings.ts:48-54,96-100` 的 cipher 接口/测试注入；`modules/auth/cipher.ts` 是同步版。**不要把 safeStorage 直接引入可在纯 Node 测试的 core 代码**，遵循现有 DI 模式 | `secure-storage.ts` 全文；`core/curseforge/settings.ts:48-100` |
| CFPA 许可 | 今天用 Node 拉 GitHub 官方 README 复核：授权段仍为 **CC BY-NC-SA 4.0**（署名-非商业-相同方式共享）；`docs/15:19,31,218,353` 正确。**运行时下载、不打包进 GPL 二进制、免费非商用、署名+许可链接**的前置仍需 D7 确认 | `https://raw.githubusercontent.com/CFPAOrg/Minecraft-Mod-Language-Package/main/README.md`（2027-01-02 拉取，HTTP 200） |
| 机翻 Provider | 本机未安装 Ollama、无已知 DeepL key；仓库没有通用外部翻译客户端（`mods/downloader.ts` 是专用 `https.get` 包体下载；`download` 模块 HTTP 客户端只服务 Mojang/资源源策略，不适合直接发 DeepL POST）；需要在 `i18n/providers/` 新建小型可注入的 HTTP 客户端 | `Get-Command ollama` 无；`downloader.ts`、`download/core/http.ts` |
| 数据源构建 | `createStoredZip`/`readJsonEntry` 已有；CFPA zip 内是 `assets/<ns>/lang/zh_cn.json`（`.lang` 需兼容旧版）；CFPA 版本资产名/大小 / `.md5` 见 `docs/15:218,353,366`（此前实测 1.20 包 2,155,904B、MD5 一致、595 namespace）；1.21.1 包需按实际 Release 资产选择（`-1-21.zip` / `-1-21-Fabric.zip` 等），实施前再在线核对 | `docs/15:218,353,366` |
| UI 挂载 | `ModsPanel` 已有搜索/筛选/批量/安装/导入/导出工具条（`ModsPanel.tsx:43-46,236-257,286-369`），只对 `kind="mods"` 加「自动汉化」入口与新面板即可；不需要改资源包/光影行为 | `ModsPanel.tsx`；`InstanceDetailPage.tsx:336-338` |
| 契约/通道 | 新方法加到 `shared/mods.ts` 的 `contract.methods` / `events`（当前 244 行结束），`mods/handlers.ts`（35 行）、`mods/index.ts:12-30`（事件转发）、`backend.ts` 通道路由与 API（`CH.mods*` 在 470-482、`mods` API 在 792/1137-1159） | 同上 |
| 运行时“游戏运行中不写 options.txt” | 现有 mods 服务没有 LaunchPort；可在 `I18nService` 通过 `getService('launch')` 可选读取运行状态，或在 `mods/index.ts` 注入 `status(instanceId)`；若 running 则暂存待应用或拒绝并提示关闭游戏。**必须检查真实 LaunchOrchestrator 状态**（不编造） | `net/index.ts` 通过 `getService<LaunchPort>('launch')` 获取服务是已有先例；`launch` 服务状态接口在 `core/launch/orchestrator.ts` |

### 2.5 文档 ↔ 当前代码矛盾清单（按严重度）

1. **公共中继默认行为**（重要）：`docs/04:898` §7.4「公共社区节点默认关闭；用户显式添加；不写入产品默认配置」+ `net/README.md:61`「公共节点不写死；只在 config/MCL_LINK_RELAY」**vs** `relay-discovery.ts:22-34` 写死 `DISCOVERY_NODE_URLS` 与 `STATIC_RELAY_PEERS`，`discoverRelayPeers` 在无发现时回退静态公共节点，`room.ts:976,1262` 无条件调用，`args.ts:152-155,191-194` 将其写入 `-p`。当前实测 `https://etnode.zkitefly.eu.org/node1` 返回 `tcp://183.66.27.22:39409`（200；node2 为 302），即默认仍会使用该公共节点。**需要用户决定保留（改文档+隐私提示）还是改为显式开关（改代码+测试）**。
2. **6 位短码口径**：`docs/04:612-619,675-679`、`docs/13:136-137,139`、`docs/06-user-guide.md:222-236`、`net/README.md:45-51,129` 已确立「6 位短码仅同局域网；跨网必须完整票据」；`docs/15` D1/G1 提议跨网 6 位码大厅。这不是代码 bug，而是**产品/安全口径冲突**：选 D1 后必须同步改这些文档，并在 UI/文档说明「同 LAN 短码仍免审批 + 大厅跨网路径」两条路。
3. **大厅红线引用**：`docs/15:56` 把 `SEC-NET-06` 列为大厅冲突。实际 `docs/02:605` 禁止的是启动器对外提供 HTTP API / 渲染进程直连本机 HTTP；真实冲突是 `docs/01:50,1160` 与 `docs/04:903` §7.5 的「不做公网大厅/匹配」。大厅出站客户端不违反 SEC-NET-06，但自建服务自身必须遵守 `SEC-NET-03`（不监听 `0.0.0.0`/`::`；`docs/02:602`）。
4. **旧票据关房语义**：`docs/15:110,195` 要求 `handleMemberClosed` 把 `HOST_LEFT` 映射为 `ROOM_CLOSED`；现状是 CLOSE 帧无论 reason 已经映射为 `ROOM_CLOSED`（`control.ts:673-680`），无需重复改；缺的是晚到旧票据的 tombstone 查询。
5. **中继缺口描述**：`docs/15:55` 说「缺可用默认中继列表/健康探测与自动降级」；发现、缓存、`testRelay`、全部 relay 尝试已有（§2.1/§2.2），真正缺健康排序、默认开关决策、forceRelay、结构化 NAT 展示及展示 bug（`room.ts:1754`、`room.ts:1274-1276/1396-1408`）。
6. **基线过期**：`docs/15:365` 是 `d024c99` / 736 passed；现 HEAD `bf3df48` / 741 passed；`docs/15:47` 785 行 vs 现 `LinkPage.tsx` 784 行。`docs/15` 本身未跟踪、未提交，本轮不改它。
7. **历史交接文档过期**：`docs/10-handoff.md:18-19` 写当前提交 `236c798`、498 passed；§5（117-161 行）多项「未完成」现已实现：分享包（`src/main/core/instance/share/`）、投影（`SchematicsPage.tsx`、`core/schematic/`）、链接导入（`catalog/__tests__/link-import.test.ts`）、皮肤（`modules/skin`）、SDK 清单（`modules/sdk`、`SdkPage.tsx`）、内存/性能（`PerfPage.tsx`）；`src/main/modules` 现含 18 个模块。**docs/10 只能作环境坑/工作方式参考，不能再当现状基线**（§3 坑仍有效：`npm.cmd`、`pack-safe`、低完整性、PowerShell 写 TS 乱码）。
8. **net/README 内部过期**：`net/README.md:8` 写「14 methods / 5 events」，实际契约有 **15 methods**（已含 `shareServer`，`shared/net.ts:309-353`）；`README.md:133` 写「LinkPage 尚未消费」LAN 世界事件/接口，但 `LinkPage.tsx:252-306,637,754` 已消费；`README.md:61` 与默认公共中继发现矛盾；`README.md:116-122` 的测试数字是 2026-12-29 当时值。
9. **docs/15 §6 对 options.txt 的描述**：`docs/15:368` 说「options.txt 资源包处理逻辑当前只在导出整合包时读取，没有写入/启用资源包的现成实现」；准确说法：`core/launch/options.ts` 已有 `applyGameLanguage`/`applyGameFullscreen` 的原子写+备份（可扩展复用），但确实没有 `resourcePacks` 解析/写入助手；导出路径只是复制文件（`share/export.ts:373-376`）。
10. **文档写「当前没有 PoC」**：`docs/15:153-168` 只是计划；仓库不存在 `docs/16-offline-join-poc.md`，也无 loopback/LAN 浏览器启动模式代码；`docs/08`（2026-10-21）的「quickPlay 离线无效会话、LAN 浏览器可进」仍是有效证据（`docs/08:5,50-63,76-81`），需在实施阶段做 PoC 后更新。
11. **`docs/15:110` 的顺序描述「LAN → WAN → 每个 relay → manual」**与 `room.ts:480-493,1364-1386` 的实际顺序（先直连 LAN 控制面，再 WAN → LAN peer → 全部邀请 relay → 本机 relay）不一致；实施文档/UI 按代码为准。
12. **`docs/04` §6.2.2 票据端点表写 `lan|relay`**，实际代码有 `wan|lan|relay`（`ticket.ts:27-31,362-373`）；minor，但大厅摘要/UI 不要漏 WAN。
13. **`docs/15` 引用的 `docs/13` §6.2「跨网短码加入已取消」**与大厅提案冲突（同第 2 条）。

> 注：`docs/08` 与 `docs/13` 的实测数字/日期是历史证据，本身不必"更新成新结果"；但被 `docs/15` 当成现状前提的部分（如仅短码 LAN、仅手动中继）需以最新代码/新实测为准。

---

## 3. 必须复用、禁止重写的现有实现（清单）

| 领域 | 现有资产（文件/提交） | 复用方式/约束 |
|---|---|---|
| EasyTier 数据面 | `net/easytier.ts`（固定 2.7.0、SHA-256、随包/下载）、`args.ts`（no-TUN、alias、私网监听断言、peer 守卫）、`ticket.ts` 强制 `easytier/2.7.0` | 只在其上**加可选参数/新字段**；不得换脚手架、不得引入 Terracotta 运行时（除非用户另选 B 且改 docs/04/票据验证） |
| MCL1 票据 | `net/ticket.ts`：Ed25519 自签、v1、canonical JSON、`MAX_TICKET_BYTES=2048`、`MAX_TICKET_ENDPOINTS=4`、`createRoomIdentity` 随机 256-bit `netSecret`、`parseTicket` 全量校验 | 新字段可选；**不升 v2、不改签名/编码**；任何新入口必须继续通过 `parseTicket`；ticket/secret 绝不进日志 |
| 控制面 | `net/control.ts`：HostControl/MemberControl NDJSON、HMAC、心跳、失败 HELLO 每 IP 5/60s 锁 60s、LAN-only token 只接受于 `allowLanCode` 监听、`CLOSE→ROOM_CLOSED` | 只扩展可选字段/事件回调；限速/握手常量保留；不得绕过 `allowLanCode` 边界 |
| 房间状态机/降级链 | `net/room.ts`：create/shareServer/join/joinByCode/enterWorld、健康检查、世界端口发现、WAN/LAN/relay 候选、manual fallback、重连一次 | 大厅/loaderVersion 都挂在现有方法外侧或可选分支；不另起 RoomService |
| LAN 短码与发现 | `net/shortcode.ts`、`lan-announce.ts`（224.0.2.60:4446，无秘密公告）、`room.ts:joinByCode`、`net/discovery.ts`（LAN 世界 UDP 4445 + 日志） | 保持 LAN-only 信任模型；跨网走 D1 大厅；不要退回「短码派生隧道密钥」的旧实现（`a7f61d8` 后来被 `1a8233c` 修正，见 `shortcode.ts:4-17`） |
| 中继/公网体验 | `net/relay-discovery.ts`（`bb6815e`）、`net/config.ts`（`relayPeers`、`publicIp`、`autoProbe`）、`net/publicip.ts`（`parseUdpStunType`、echo 兜底）、`room.ts:1094-1101`（`testRelay`）、`LinkSettingsPanel.tsx`、`LinkPage.tsx:174,383-388,657-658` | 在现有发现/探测上补健康排序与展示修正；D4 决定默认开关；旧 `relayPeers` 配置与 `MCL_LINK_RELAY` 保留 |
| 服务端分享 | `room.ts:353-433 shareServer`、`ServerPage.tsx:40-90,336-337`、`server/service.ts`（`create`/`exportClientPack`/复制 mods）、`net/handlers.ts:29`、`shared/net.ts:300-307`（`3c1170f`/`2d91098`/`c86fe2c`/`72875e7`） | 不重写/不替换；大厅/版本字段若影响分享入口只加可选参数/提示；短码 LAN + 完整邀请码复制已就绪 |
| 第三方联机 SDK | `net/../sdk/service.ts`（清单校验/命令白名单/SHA-256/sidecar 生命周期）、`SdkPage.tsx`、`LinkPage.tsx:607-613` | 保持独立，不在本任务改动范围内；大厅/汉化不要碰 |
| 错误/诊断/UI 基础 | `shared/net.ts` 错误码与消息、`kernel/error-shape.ts`（保留 `LinkError.toShape()` 与 details）、`backend.ts` `describeError`/`invoke`、`LinkPage.tsx` 角色/房间/设置面板 | 新增错误码/字段保持可选；补 `describeError` details 透传仅限必需字段 |
| 模组基础设施 | `core/zip/reader.ts`（openZipFile/CRC/安全路径/流式提取，`bf3df48` 后增强）、`core/zip/writer.ts:36 createStoredZip`、`mods/metadata.ts:238 readModMetadata`、`mods/service.ts` 扫描/实例解析（225-226,362）、`core/instance/settings.ts:17 gameDirectory`、`core/job/kernel.ts`、`mods/index.ts`/`handlers.ts`/`backend.ts` 契约注册模式 | 汉化服务只读 mod jar、复用 `openZipFile`/`createStoredZip`/`JobRegistry`；新代码放 `mods/i18n/`，不改现有 modpack 下载/导入行为 |
| options.txt | `core/launch/options.ts:28-91 applyGameLanguage`、`:93- applyGameFullscreen`（保留其他行、一次 `.bak`、原子写） | 扩展一个新函数（如 `applyResourcePackAndLanguage`）复用同一行处理/原子写/备份逻辑；新函数做 JSON 风格 `resourcePacks:[...]` 的**最小 parse/保留其它 pack/回滚**，不要另起 options 读写器 |
| 密钥存储 | `modules/catalog/secure-storage.ts`（safeStorage + 拒绝 basic_text）、`core/curseforge/settings.ts:48-100`（cipher 接口+注入）、`modules/auth/cipher.ts` | 为 i18n 新建独立 cipher 接口/存储，用同一 safeStorage 注入模式；测试注入 fake cipher；密钥明文不落盘、不进日志/渲染进程 |
| 构建/打包/测试 | `scripts/pack-safe.mjs`（只能 `npm.cmd --prefix mc-launcher run pack`，保留 `release\win-unpacked\data`）；`vitest.config.mts` include `src/**/*.test.ts`；真机 opt-in 环境变量（`MCL_REAL_SHORTCODE`/`MCL_REAL_TUNNEL`/`MCL_REAL_LAN`）；低完整性/Electron 启动坑（见 docs/10 §3） | 新增大厅若放 `services/lobby/` 要注意默认 vitest/tsconfig 只含 `src/**`，需要单独 include 或测试放 `src/main/modules/net/__tests__/`；不改现有测试默认行为（opt-in 才跑真机） |

---

## 4. 差距 → 最小改动实施计划（确认后）

> 原则：**每项只动实现该差距所必需的文件**；旧契约方法/字段不改语义，新字段一律可选；不顺手重构无关代码；每阶段跑 typecheck/test 并补对应单测。

### 4.1 阶段 1（不依赖决策，可先做）：`loaderVersion` + 缺版本跳转预选 + 明确错误

#### A. `loaderVersion` 元数据（向后兼容）

| 文件 | 改动 |
|---|---|
| `src/main/modules/net/ticket.ts` | `RoomIdentity.mc` / `CreateIdentityInput` 加可选 `loaderVersion?: string | null`；`TicketPayload.mc` 加可选 `loaderVersion?: string | null`；`issueTicket` 写入；`validatePayloadShape` 对存在时的字符串长度/类型校验（建议 ≤64，空串归一为 null/忽略）；`MAX_TICKET_BYTES` 不变；**不改 v1 结构必需字段**，旧票解析路径原样通过 |
| `src/main/modules/net/room.ts` | `InstancePort.get` 返回类型里 `loader:{type:string; version?:string|null}`（现有实例服务已提供 `loader.version`，只是结构性端口没声明，`shared/instance.ts` + `core/version/load.ts:252-301`）；`lookupInstance` 返回值加 `loaderVersion`；`create()`、`shareServer()` 把版本传入 `createRoomIdentity`（`shareServer` 输入可加可选 `loaderVersion`）；`issueCurrentTicket`/ticket 保留；`assertMcCompatible(host, instanceId)` 增加只读可选第三字段 `loaderVersion`；仅当双方都有非空值且 loader 类型一致时比较，不匹配抛 `LOADER_MISMATCH`（或新增 `LOADER_VERSION_MISMATCH`？**建议复用 `LOADER_MISMATCH` + details 带 host/local 版本**，避免新增错误码破坏现有 UI 映射；若要单独码需用户知悉）；`LinkError` details 放 `host:{mcVersion, loaderType, loaderVersion}` 与 `local:{...}`；`lookupInstance` 只读不改 |
| `src/main/modules/net/control.ts` | `HostControlOptions`、`ControlMemberInput`、`MemberWelcome.room` 增可选 `loaderVersion?: string | null`；HELLO 校验（280-317 行）接受可选字段；WELCOME（343-356）回传；`MemberControl` 解析 WELCOME 兼容旧房主无该字段；`HostControl` 比较仅在双方均有值时比较（旧成员无则跳过），并写日志/抛 `LOADER_MISMATCH` 带 details；成员 `HELLO` 的 `mcVersion/loader/loaderVersion` 应来自**所选实例真实信息**（无实例时退回票据值），见 `memberIdentity` 修改 |
| `src/main/modules/net/room.ts` | `memberIdentity(payload)`（1396-1408 行）改为优先用 `options.instance?.get(instanceId)` 的 `mcVersion/loader.type/loader.version`（若可选），否则用票据；`memberIdentity` 同时接受候选 `via`（修 G2 的 path bug：见阶段 2）；`joinByCode` 的 `assertMcCompatible` 加 announcement.render loaderVersion；`applyWelcome` 更新 `shortHost`/parsed 元数据时保留 loaderVersion |
| `src/main/modules/net/lan-announce.ts` | `RoomAnnouncement` 加可选 `loaderVersion?: string | null`；`encodeRoomAnnouncement` 有值才写；`decode/validate` 兼容缺省；`MAX_ANNOUNCE_BYTES=1024` 复核（加字段约 20B，仍安全）。`room.ts:startAnnouncement`/`joinByCode` `shortHost` 带上 |
| `src/shared/net.ts` | `RoomInfoSchema.host` 加 `loaderVersion: z.string().nullable().optional()`（**仅已知时**在 snapshot 输出；旧数据缺省仍合法）；`LinkErrorSchema` 可加 `details?: Record<string, unknown>`（可选）供 RoomInfo.error 携带不匹配信息；**不删除/不改名任何旧字段** |
| `src/renderer/app/data/backend.ts` | `UiErrorInfo` 加 `details?: Record<string, unknown>`，`describeError` 从 `IpcError.details` 透传（仅在需要时；至少 host 元数据不被丢） |
| 测试 | `ticket.test.ts`：旧票（无 loaderVersion）验签通过、新票带版本 roundtrip、非法类型/超长拒绝；`control.test.ts`：旧 HELLO/WELCOME 兼容 + 新字段不匹配报 `LOADER_MISMATCH`（带 details）；`lan-announce.test.ts`：旧公告无字段可解、新公告带版本；`room.test.ts`：有/无 loaderVersion 的三档比对、未选实例不误拦、错误 details.host、shareServer 带版本 |

**旧协议/旧测试影响**：旧票/旧成员/旧公告全部继续可用；`RoomInfo` 新增字段为可选，现有 `toMatchObject` 断言不受影响（若严格 `toEqual` 需更新 snapshot 测试）；`LinkErrorSchema` 加可选 details 不破坏旧错误；`memberIdentity` 改用真实实例元数据可能让原先「未选实例时随票通过」的场景更严格——这是修复但需在测试中覆盖，若用户实例缺失/未知则退回原行为避免误伤。

#### B. 预检与缺版本跳转（LinkPage / DownloadPage / router）

| 文件 | 改动 |
|---|---|
| `src/shared/net.ts` | 新增不破坏旧方法的 `previewInvite`：input `{ticket: string}`，output `{code, host:{mcVersion, loader, loaderVersion?}, expiresAt}`（校验失败沿用 `LinkError` 码：MALFORMED/SIGNATURE_INVALID/EXPIRED）；`handlers.ts` 增加；`LinkService` 接口加；不放任何 secret 字段 |
| `src/main/modules/net/room.ts` | 实现 `previewInvite(ticket)`：只调用 `parseTicket`（不写 `role/state`、不联网、不启隧道）；返回摘要；不改变 `join()` |
| `src/main/modules/net/handlers.ts` | 注册 `previewInvite`（`shared/net.ts` 契约自动生成 IPC 通道，不动冻结 kernel/preload） |
| `src/renderer/app/router.ts` | `Route` 增 `query?: Record<string,string>`；`parseHash` 先按 `?` 拆 `pathPart/queryPart`，只对 `download`（可对所有路由无害）解析 `URLSearchParams`；`path` 保持旧值不含 query 或明确不变（现有引用 `path` 用于展示/导航需检查） |
| 新增 `src/renderer/app/router.test.ts`（或 `__tests__/router.test.ts`；vitest include `src/**/*.test.ts`） | 用例：`#/download` 旧行为不变；`#/download?mc=1.20.1&loader=forge&loaderVersion=47.2.0` 解析为 download + query；未知/缺参数安全；其他路由回归 |
| `src/renderer/app/pages/DownloadPage.tsx` | 用 `useLocation/useRoute` 读取 query 预选（按 manifest 与 loaderList 就绪时机）：`loader` → `type`（`vanilla|fabric|forge|neoforge|quilt`，不支持值 ignorer + 提示）；`mc` → `versionId` 仅当 manifest 含该版本，否则横幅提示且不改选择；`loaderVersion` → 等 `loader.list(type, mc)` 返回后精确匹配选中（保留用户之后手动修改的自由）；找不到时明确黄色提示，不静默选推荐。避免与现有「自动选推荐加载器」effect 打架（加 `prefillApplied`/query 依赖的处理顺序）。顶部显示来源横幅；提供清除预选/关闭提示；**不自动开始安装**；普通用户直接进入无 query 时行为与现在完全一致 |
| `src/renderer/app/pages/LinkPage.tsx` | 维护 `pendingHost`（来自 `room.host` 或 `previewInvite` / 捕获错误的 details）；`join()` 前：对 MCL1 票据调用 `previewInvite` 并与所选实例比对（比对逻辑可抽成共享纯函数放如 `src/shared/net-compat.ts` 或 `net/compat.ts` 供主/渲染共享）；对本地不匹配直接展示「缺少房主版本/版本不一致」卡片，不调用 `backend.link.join`；卡片显示 `Minecraft X · Loader Y · 版本 Z`（Z 未知时写「未知」）与按钮 `下载该版本` → `navigate('/download?mc=...&loader=...&loaderVersion=...')`。`run()` 捕获到 `VERSION_MISMATCH`/`LOADER_MISMATCH` 时也生成同一卡片；不自动跳转，用户点按钮再跳。完整票据输入不被写入持久化存储（重新输入即可）；6 位 LAN 码保持原流程（发现后如不匹配同样给卡片） |
| `src/renderer/app/data/backend.ts` | 加 `link.previewInvite` 通道与类型；若 LinkPage 需要直接读错误 details 则依赖阶段 A 的 `UiErrorInfo.details` |
| 测试/验证 | 单测覆盖不匹配三档、旧票兼容、路由解析；UI 手测（打包版副本/D:\CubitLauncher 或 dev）走「1.20.1 + Forge 无 loader / 缺版本」跳转并核对预选与提示；现有测试全跑 |

**旧协议/旧测试影响**：`Route.path` 不带 query 或行为不变；既有路由与 LinkPage 普通流程不受影响；新增 `previewInvite` 是纯增量；DownloadPage 无 query 行为保持不变。

### 4.2 阶段 2（可选，先 PoC，需 D5 批准开始）：离线账户一键直连

- **先做 PoC，不动产品代码**（产物：`docs/17-offline-join-poc.md`，因为 `docs/15` 原计划的 `docs/16` 名称被本报告占用；如需按原文命名可把本报告改名或接受 `docs/17`）：
  1. 用现有 1.20.1 真实客户端与 `.e2e`/现有资产，离线房主 LAN 世界 + 离线成员：复现 `--quickPlayMultiplayer` 的「无效会话」（确认 docs/08 结论在当前机仍成立，记录房主/成员日志）。
  2. 同场景加仅本机 `127.0.0.1:0` TCP 转发（复用 `target.ts` 私网校验规则，仅本机绑定）→ `server={127.0.0.1, port}` → quickPlayMultiplayer：记录是否仍然失败（注意：客户端 authlib 对离线 token 的 `joinServer` 失败可能在连接至任何服务器前就发生；PoC 目的就是取得事实）。
  3. 测试现有 `LanWorldPanel`/原版 LAN 浏览器路径复现：成员启动到主菜单，游戏内 LAN 列表出现房主世界并进入（已有 docs/08 证据；复跑一次记录当前版本）。
  4. 测试 Authlib/皮肤站账户（现有 authlib-injector）是否可走 quickPlay（`premium` 判断是否应放宽到有可用会话的 authlib 账户）。
- **按结果选择**（未经 D5 明确选择不落地）：
  - **P0 合规首选（若 loopback 对 quickPlay 有效）**：新增 `net/local-proxy.ts`（仅 `127.0.0.1`、房间存活期、TCP 转发至 LAN/隧道目标，复用 `target.ts`），在 `RoomService.enterWorld` 对该场景把 server 设为本机转发地址；只对生效场景启用，不修改游戏/账户/服务端验证；加单测与真机验证。
  - **P1 合规次选（多一次 LAN 列表点击）**：新增「启动到多人游戏列表 + 本机/局域网广播联机大厅条目」路径；复用 `lan-announce.ts` 的 UDP 广播模式（但 MC LAN 列表有自己的 `[MOTD]...[AD]port[/AD]` 广播格式，需 PoC 验证），或继续引导使用原版 LAN 浏览器（当前 `LanWorldPanel` 已有发现 UI；离线分支现在只引导启动游戏，可加「游戏内局域网列表」操作步骤并可能需要本地转发条目）。不改验证逻辑。
  - **P2（认证补丁，如 McLanFix 类 JVM agent）**：**在用户书面确认前绝不实现/打包**；若用户选择，需修订 `docs/02:32,184-237`（MC-05~09）、`docs/01:50` 红线及 `docs/08/07` 验收口径，固定版本+SHA-256+许可声明、仅离线房间启动注入、显式二次确认与显著 UI 标注，不能作为默认/正版路径；本报告不预判许可/哈希。
  - 若 PoC 后没有合规一键方案：保持 G5 现状（`startGuided`/LAN 列表点击），在 `docs/07/08` 如实写「未闭环（缺…）」，不伪造.

### 4.3 阶段 3（不依赖大厅，可先于/并行于 D1–D3，但 D4 影响实现）：NAT/中继体验与关房语义

| 差距 | 最小改动（文件） |
|---|---|
| 直连房间误显示「中继」 | `room.ts:snapshot` 的 `tunnel.relay` 改为按实际路径（成员 `transport==='relay'`；房主按是否有成员实际 relay？若无法知道，至少 `transport==='relay'`；不要把 `relayPeers.length>0` 算进去）；`LinkPage.tsx:65` 徽标文案随实际；如需展示「已配置 N 个中继」用 settings.relayPeers 并在 room 事件后 reload（`LinkPage.tsx:383` 改依赖）。补 `room.test.ts` 断言直连房间 `tunnel.relay===false`、relay 房间 true |
| 成员 relay 候选在房主侧被记成 direct | `room.ts:tryTunnelPeer` 把 candidate.via 传给 `memberIdentity`/`MemberControl`，HELLO 的 `path` 在连接前就按候选类型填写（不要提前改 `transport` 导致失败回滚状态混乱，传参数最干净）；补 `room.test.ts` relay 成员 path 断言 |
| NAT 类型暴露 | `publicip.ts` 的 `PublicIpResult` 增可选 `stunType?: string|null`（`probePublicIpv4` 的 CLI 分支带上；echo 分支 null）；`shared/net.ts` 的 `PublicIpProbeSchema`/`NetSettingsSchema` 加可选字段；`room.ts` 保存并返回；`LinkPage`/`LinkSettingsPanel` 显示「NAT/STUN: 值」+ 文案（Unknown 时不要声称已穿透）；旧值/旧设置缺省 null 兼容；更新 `publicip.test.ts`/`room.test.ts` |
| `forceRelay` | 先用真实 EasyTier 2.7.0 验证 `--disable-p2p` 参数；`config.ts`（`NetModuleConfig.forceRelay?` 默认 false）、`shared/net.ts`（`NetSettingsSchema`/`NetSettingsUpdateSchema` 可选）、`room.ts`（settings/updateSettings、传入 tunnel）、`easytier.ts` 的 `HostArgsInput/MemberArgsInput/TunnelPort`、`args.ts`（host/member 追加 `--disable-p2p`）、`LinkSettingsPanel.tsx`（开关 + 说明：仅对称 NAT 排障时开）；单测断言参数仅在开启时出现、默认不变 |
| 中继健康排序与 D4 | `relay-discovery.ts` 增 `probeRelayPeers`/排序辅助（注入 `testRelayTcp` 等价函数，不真连测试）；`room.ts` 启动 host tunnel 前/成员启动前，对发现或静态公共 relay 做短超时 TCP 探测（并行、限时 1–2s）并按可达优先排序；**失败不抛错**（仍保留用户自填 relay，按现有回退链尝试）；按 D4 决定公共发现默认开关（见 §5）。不改 `tunnelPeers` 的既有候选顺序类别，只在同类内排序；更新 `relay-discovery.test.ts`/`room.test.ts` |
| 关房语义 | 不为 `handleMemberClosed` 添加 HOST_LEFT 映射（已正确 `ROOM_CLOSED`）；仅：旧票据晚到错误保留 `NETWORK_UNREACHABLE`（文案已有「可能已关闭/过期/不在同网络」），待大厅阶段加 tombstone 后由 lobby resolve 返回 `ROOM_CLOSED`；补测试锁定显式关房 `ROOM_CLOSED`（已有）与晚到 ticket 当前行为（避免后续误回归） |

### 4.4 阶段 4（需 D1–D3）：大厅 + 跨网 6 位房间码

> 依赖：D1 允许独立服务 & 部署方式；D2 范围（默认不做公开列表）；D3 审批默认（默认逐次审批，自动接受仅房主显式开关）。未确认前不创建 `services/lobby/` 的产品代码。

**服务端（新增，独立部署，默认关闭）**

- 新增 `services/lobby/package.json`、`tsconfig.json`（或直接与根 tsconfig/vitest 合并 include `services/**/*.ts`）、`src/server.ts`（`node:http` + `node:crypto`，无框架；可复制少量类型 schema，不引入依赖）、`src/limits.ts`、`src/store.ts`、`src/main.ts`（监听显式 host/port；`0.0.0.0` 由外部反代终止 TLS 时按 `SEC-NET-03` 需明确配置例外/只由反代暴露，服务本身默认 `127.0.0.1` 或私有地址）、`README.md`（部署/Docker/systemd/HTTPS 反代示例、限流参数）、测试（见下）。
- 端点按 `docs/15:88-111` 实现并落实 `§2.3` 限流（全局并发 ≤200、每 IP token bucket resolve/join/register/heartbeat/other、失败码枚举惩罚 10 次/5min→60s 指数至 15min、每房待审批 ≤10/每分钟 join ≤20、房间 TTL ≤12h、码唯一、tombstone 15min、body ≤8KB、5s 超时/长轮询 25s、每 IP 活跃房 ≤3、全局房上限配置）；日志只记 code 哈希/状态/计数，**绝不记录 ticket/secret/完整 code 以外的敏感信息**（code 本身在请求里，日志按设计用 hash）；无 Cookie/账号；HTTPS 由反代或原生 TLS。
- 注册冲突处理：见 §2.3.1，建议 `409 CODE_TAKEN` 时由房主关闭当前房重建身份（或大厅接受服务端分配新码并返回给房主；不破坏 `deriveCode(roomId)`）；协议文档写清。
- 审批：D3 默认逐次审批；房主 `autoApprove` 开关（若允许）在房间注册时带上并在 UI 明示风险；同 LAN 6 位码不经过大厅，保持免审批。
- 公开房间列表：若 D2=否（建议），不实现 `GET /rooms` 列表；若 D2=是，先修订 docs/01 并新增审核/分页/限流/隐私设计，单独里程碑。

**客户端（沿用现有 net 模块，不重写协议）**

| 文件/新文件 | 改动 |
|---|---|
| `src/shared/net.ts` | 新增 `lobbyBaseUrl?` 到 `NetSettingsSchema`（nullable，默认 null/空）、`lobbyEnabled` 可选？；新增方法（命名待定，建议）：`lobbyResolve(input:{code}) → {host:{name,mcVersion,loader,loaderVersion?}, requiresApproval, online}`；`lobbyRequestJoin(input:{code, instanceId, memberName?}) → {requestId, state:'pending'\|'approved', ticket?}`；`lobbyJoinStatus(input:{requestId}) → {state, ticket?, reason?}`；`lobbyApprove(input:{requestId, approve}) → {ok}`；`lobbyReject` 可合并；房主审批事件 `lobbyRequests`/`lobbyRequestClosed`；新错误码 `LOBBY_UNAVAILABLE`、`LOBBY_RATE_LIMITED`、`JOIN_PENDING`、`JOIN_REJECTED`、`JOIN_EXPIRED`、`ROOM_CLOSED` 复用（大厅 resolve tombstone 返回它）；旧错误码/方法不变；`RoomInfoSchema.host.loaderVersion?` 与阶段 1 共用 |
| `src/main/modules/net/lobby.ts`（新） | 主进程 HTTPS 客户端（`node:https`，仅 `https:`，测试用 loopback HTTP 例外需显式 allowInsecure）；JSON 请求/响应校验（zod schema 放 `shared` 或本地），超时、`Retry-After`/429 指数退避（最多 3 次、尊重上限）、不自动疯狂重试；不写 ticket/secret 日志；可注入 fetch/clock 以便单测；不把 lobby 客户端逻辑塞进 `ticket.ts`/`control.ts` |
| `src/main/modules/net/config.ts` + `index.ts` | `NetModuleConfig` 增 `lobbyBaseUrl: string|null`（默认 null）；`index.ts` 创建 lobby client 传入 RoomService（或 lazy 从 settings 读）；不新增依赖/不改冻结 kernel |
| `src/main/modules/net/room.ts` | (1) 房主：`create`/`shareServer` 成功后，若 `lobbyBaseUrl` 已配置且开启，后台注册房间（不阻塞/不使 LAN 开房失败；大厅失败只记录/提示）；心跳 25s 更新摘要；通过新增公开方法（如 `refreshInvite()`，或在 `copyInvite` 剩余 TTL < 120s 时重签）拿到新票据并更新大厅；关房 `leave()`/12h timer 时 `DELETE`；收到大厅审批事件后暴露给 UI/方法；(2) 成员：`joinByCode` 找不到 LAN 公告且大厅已配置 → 调 `lobbyResolve` 得到摘要 → 版本预检（复用阶段 1 比对，不匹配抛带 host details 的 `VERSION_MISMATCH`/`LOADER_MISMATCH` 供下载页跳转）→ 需审批则 `lobbyRequestJoin` + 长轮询/状态查询（暴露 pending 状态，可取消）→ 拿到 ticket 后调用现有 `join({ticket, instanceId})`（LAN 公告存在时仍优先现有 LAN 短码路径，**不改变同 LAN 体验/旧测试**）；(3) 若大厅不可用/超时/429：给出明确错误与退避提示，回退现有 LAN 短码/完整票据（`INVITE_INCOMPLETE` 文案仍提示跨网完整邀请码）；大厅 URL 未配置时完全不发请求，行为与今天一致；(4) 新事件/状态方法透传 `RoomService.onEvent`/handlers |
| `src/main/modules/net/handlers.ts` + `src/renderer/app/data/backend.ts` | 新增方法通道/API（`link.lobby*` 等）与审批事件订阅；旧方法签名不变 |
| `src/renderer/app/pages/LinkPage.tsx` | 输入 6 位码：若配置了大厅且 LAN 未发现，提示正在跨网查找/进入大厅流程（Resolve → 版本卡片/审批等待态/取消/重试倒计时 429）；房主侧顶部「加入请求」卡片（显示请求方名称/目标版本/时间，同意/拒绝；自动接受开关若 D3 允许需明示）；大厅不可用/未配置时继续展示「6 位短码仅限同一局域网；跨网请用完整邀请码」；保留两个复制按钮与现有 LAN 世界面板；审批通过拿到 ticket 后走现有成员连接/enterWorld 逻辑（离线见阶段 2 结果） |
| `src/renderer/app/pages/LinkSettingsPanel.tsx` + `NetSettings` | 显示/编辑 `lobbyBaseUrl`（默认空；HTTPS 校验；仅主进程调用；保存后需重建/重注册当前房间）与 D4 开关（公共中继）；说明隐私/风险；不把 key/secret 放渲染进程 |
| 测试 | 服务端单测：每端点/IP token bucket（429+Retry-After）、枚举失败惩罚递进、审批队列上限、body 大小/字段上限/超时、并发上限 503、6 位冲突 409、关房 tombstone → `ROOM_CLOSED`、TTL、ticket/secret 不落日志（捕获 logger 输出断言）、自动审批（D3）；客户端单测（注入 HTTP）：resolve 成功/未知码/tombstone/429 退避、审批 pending→approved→ticket、拒绝/过期/关房、取消、超时回退、只对 https、旧 `joinByCode` 无大厅时不变；集成：本地临时 HTTP lobby + 两个 RoomService 进程（opt-in `MCL_REAL_LOBBY=1`）；**新增 `MCL_REAL_LOBBY` 验收用例需在实现时按用户机器条件标明真机/仅本地** |

**必须同步改的文档**（在实现 PR 内）：`docs/01:50,1160`（若允许大厅，改为「不做公开房间列表/社交大厅；允许房间码会合服务」等按 D1/D2 措辞）、`docs/02`（新增/修订大厅外联服务的 SEC-* 条款：不暴露启动器 HTTP API、服务端默认绑回环/私网、限流/隐私/无票据日志；`SEC-NET-06` 原文不改其本意）、`docs/04` §6.2.1/§6.2.4（跨网 6 位码改由大厅，LAN 短码仍 LAN-only）、§7.4/§7.5（公共中继默认策略按 D4；大厅条款）、`docs/06-user-guide.md:222-236`（6 位码跨网新流程 + 仍保留完整票据）、`docs/13` §6.2/§6.3（标注历史 LAN-only 模型与大厅阶段的关系）、`net/README.md`（方法数、LinkPage 消费、公共中继、6 位码流程）、`docs/15`（更新状态/决策/基线）。

### 4.5 阶段 5（自动汉化；与大厅/离线独立，可并行开发）

#### 新增（`src/main/modules/mods/i18n/`）

| 文件 | 职责/关键验收 |
|---|---|
| `lang.ts` | JSON `{key:value}`（1.13+）与 `.lang`（≤1.12.2 `key=value`）读取/写出；只接受字符串值；空/损坏行忽略并计入问题；单测 |
| `archive.ts` | 通过 `openZipFile` 枚举每个 mod jar 的 `assets/<ns>/lang/en_us.(json|lang)` 与 `zh_cn.(json|lang)`；限制 jar/条目大小（沿用 zip limits），不加载整包；返回每 namespace 的 en/zh 条目 + 元数据；多 namespace 分开记录；跳过 `.disabled`；损坏 jar 记录原因不阻塞其他 |
| `cfpa.ts` | 从 CFPA 官方 Release `autobuild`（可选镜像，默认官方）下载对应 MC 版本/加载器资产到 `dataRoot/modules/mods/i18n/cfpa/`；校验官方 `.md5`；缓存/24h 检查；下载失败保留旧包；按 namespace 索引 `zh_cn`；仅在运行时下载，不随包分发；元数据记录版本/资产名/MD5/许可链接；单测 mock HTTP/文件 |
| `packFormat.ts` | MC 版本 → `pack_format` 单文件映射（1.12.2→3、1.13–1.14.4→4、1.15–1.16.1→5、1.16.2–1.16.5→6、1.17→8、1.18→9、1.19–1.19.3→12、1.19.4→13、1.20–1.20.1→15、1.20.2→18、1.20.3–1.20.4→22、1.20.5–1.20.6→32、1.21–1.21.1→34，需查表核对；1.20.2+ 写 `supported_formats` 范围）；单测 |
| `guard.ts` | 占位符/格式符/颜色码/换行/URL/标签保护：唯一哨兵替换 → 校验返回每个哨兵恰好一次、无新增/缺失（或等价结构断言）→ 还原；printf（`%s`、`%1$s`、`%d`、`%.2f`、`%%`）、`{0}`/`{name}`、`§a`/`§x`…、`\n`/`\\` 等；失败不产出该 key；单测覆盖破坏占位符/少哨兵/多哨兵 |
| `glossary.ts` | 从已处理 jar 的 `en_us ↔ CFPA zh_cn` 同 key 对齐抽取高频稳定术语（≥2 次、译法一致；item/block/entity key 优先），与内置基础表合并；持久化 `glossary.json` 带版本；翻译前哨兵替换术语、还原固定中文；缓存键含 glossary 版本；单测 |
| `cache.ts` | 键 `sha256(provider|model|srcLang|targetLang|glossaryVersion|promptVersion|sourceText)`；值仅成功译文；不缓存失败/拒绝条目；按 provider 分文件原子写、启动加载到内存 Map；跨实例共享；UI 显示条数/命中/清除；单测（命中不调用、失败不写、不同 glossary/prompt/provider 不命中） |
| `providers/types.ts` + `deepL.ts` + `ollama.ts` + `mock.ts` | `TranslationProvider` 接口（`translateBatch(texts) → translated[]` 或逐条），可注入 HTTP/clock；DeepL：用户自备 key（经 safeStorage 加密保存/主进程读取），`POST`（按实际 API，建议官方 DeepL API；超时/401/403/429/5xx/网络错误映射为 `MODS.I18N_AUTH_FAILED/RATE_LIMITED/PROVIDER_UNAVAILABLE` 等 AppError；不发送源文本以外的数据）；Ollama：`http://127.0.0.1:11434` 本地 HTTP（可配置 host 仅循环地址，模型名如 `qwen3:4b`；超时/模型缺失明确错误）；mock 用于单测；**DeepL 真实调用需要 key，Ollama 本机未安装 → 真机项标注未验证（缺…）** |
| `service.ts` | 编排：设置读取（`autoCheck` 默认 true、`allowOnlineTranslate` 默认 false、provider、model、key 状态、缓存/报告/撤销状态）；扫描模组列表（复用 `mods/service.ts` 的实例解析或 `scanInstances`+`gameDirectory`（`core/instance/settings.ts:17`））；**分级**：jar 有有效 `zh_cn` → `已有汉化` 跳过；CFPA 有对应 namespace → 取与本地 `en_us` key 交集 → 全/部分覆盖；剩余 key 仅当 `allowOnlineTranslate` 且 provider 可用时才走机翻；否则状态 `缺少汉化（未开启联网翻译）`（不静默失败）；机翻逐条/小批调 provider+guard，失败按条回退英文并记失败数；整体 provider 失败则任务失败，不写/切换资源包；用 `JobRegistry`（`core/job/kernel.ts`）启动/进度（节流 100ms）/取消/暂停语义（至少取消；新方法 `i18nCancel`）；取消保留已缓存成功条目，不留下半成品包/不改 options；运行前检查实例是否在运行（通过注入的 launch status 端口或 `getService('launch')` 可选）：若运行中拒绝应用并提示关闭游戏，或只生成待应用包（按 D8/实现说明）；报告写 `dataRoot/modules/mods/i18n/reports/` 或包内 `cubit-i18n-report.json`（每模组状态、社区/机翻/失败计数、机翻 key、CFPA 版本/MD5/许可、时间） |
| `pack.ts` | 生成独立资源包（`<gameDir>/resourcepacks/CubitAutoZhCn.zip`，ASCII 名；`createStoredZip` 生成）：`pack.mcmeta`（`pack_format`+description+supported_formats）、`assets/<ns>/lang/zh_cn.json|.lang`（只写实际译文 key，不写空串/失败 key）、`cubit-i18n-report.json`、`LICENSE-CFPA.txt`（含 CFPA 译文时）+ 署名；生成先写临时文件/目录，全量校验后原子 rename；替换旧包仅在新包完整生成后；不修改 mod jar；不处理 resourcepacks/shaderpacks 目录；`options.txt` 启用/恢复：读取现有 `lang:`、`resourcePacks:[...]`（保留用户其他 pack/顺序），把 `file/CubitAutoZhCn.zip` 加入资源包列表（按文档追加末尾，实际生效需真机核验优先级），把 `lang:` 设 `zh_cn`；首次启用前保存原始 `lang` 与原资源包列表/是否含本包（备份文件或 `.bak` 机制，参照 `applyGameLanguage` 的一次 `.bak` 约束；注意不要覆盖用户原有 `.bak` 语义——可存独立 `options.txt.cubit-i18n-bak` 或存 state 文件）；撤销时仅移除本包条目并恢复原 `lang`（若用户之后改过其他 pack 保留修改）；**不覆盖用户同时的 options 变化**：写前比较/原子写；**实例运行中不写**（由 service 检查）；失败不启用半成品、不清除旧可用包 |
| `settings.ts`（可选与 `core/curseforge/settings.ts` 同构） | 设置与密钥存储；`safeStorage` cipher 注入（`modules/catalog/secure-storage.ts` 模式）；仅主进程可读 key；不返回明文给渲染层（仅 `configured:boolean`、`available`、后端）；写文件原子、权限沿用用户数据目录 |
| handlers/挂载 | `src/main/modules/mods/i18n/handlers.ts`（或扩展 `mods/handlers.ts`）；`mods/index.ts` 创建 I18nService（传入 `roots/log`、`fs`、可选 `cipher`、provider 工厂、launch 状态）并合并 handlers/I18n 事件（`i18nProgress` throttle 100ms、`i18nFinished`）；`shared/mods.ts` 加契约（settings/status/scanReport/start/cancel/cache clear/rollback/apply state）与事件；`backend.ts` 通道/API；注意 `moduleIpc.handle(modsContract, makeHandlers(...))` 要包含所有新方法；旧 mods 方法/事件不变 |

#### 现有文件的最小改动

- `src/shared/mods.ts`：在 `contract.methods/events` 追加 i18n schema/方法（不改变现有方法）；`ModsService` 接口按需加可选声明或新建 `ModsI18nService` 类型。
- `src/main/modules/mods/handlers.ts` / `index.ts`：合并新 handler/服务，**不把 i18n 逻辑塞进现有 `ModsModuleService` 的大文件**（降低回归风险；若必须复用实例解析，抽 public helper 或独立用 `scanInstances`/`gameDirectory`）。
- `src/renderer/app/pages/ModsPanel.tsx`：仅在 `kind === 'mods'` 的工具栏加「自动汉化」按钮/入口（`ModsPanel.tsx:236-257` 附近），点击展开新 `ModsI18nPanel`；搜索/筛选/导入/导出/批量操作保持原样。
- 新 `src/renderer/app/pages/ModsI18nPanel.tsx` + `styles.css`：设置区（CFPA 版本/日期/署名链接、自动检查开关、允许联网翻译开关默认关、Provider 选择 DeepL/Ollama、key 输入/状态、模型/Ollama 地址、一键汉化、取消、进度、缓存条数/清除）、每模组状态表（已有汉化/社区/社区+机翻/机翻/缺少汉化/翻译中/失败原因，社区条数/机翻条数/失败数，机翻徽标）、生成包名/生效提示（需重启游戏或关闭游戏后再应用；实例运行中提示）、报告展开（机翻 key 列表）、撤销/恢复原语言与禁用资源包、CFPA 许可署名；所有文案与错误走 `describeError`。
- `src/main/core/launch/options.ts`：新增最小 `resourcePack` 助手（或放 `mods/i18n/pack.ts` 但复用其行解析/原子写/备份风格）；补单测覆盖 JSON 风格 `resourcePacks:[...]`、已有其他 pack 保留顺序、重复项去重、`lang:` 恢复、无 options.txt 时创建/缺失处理、异常输入回退；不改 `applyGameLanguage`/`applyGameFullscreen` 既有签名/断言。
- `src/main/modules/mods/metadata.ts`：尽量不改；若需从 `metadata` 取多 namespace，`readModMetadata` 只返回 modid/loader/deps，不返回 namespace 列表，所以 i18n 自建 `archive.ts` 扫描 zip，避免改旧函数语义。
- 不新增 npm 依赖（无框架；HTTP 用 `node:https`/`node:http`；校验用已有 zod 在 shared 层、或 provider 返回手动校验）。

#### 汉化验收（对齐 docs/15 §4.2，标出真机条件）

- 单测优先用 `vitest`（新增 `src/main/modules/mods/i18n/__tests__/*.test.ts`，沿用 `src/**/*.test.ts`）：分级策略、`.json/.lang`、多 namespace、CFPA 选择/校验/缓存、key 交集、占位符全类型 + 破坏回退、术语一致性、缓存命中/失败不缓存、无 key/关联网不发请求、DeepL/Ollama 错误映射、options.txt 合并/回滚、pack_format 映射、任务取消/原子替换/不启用半成品、打包/打包版 smoke。
- 真实模组扫描（不联网即可）：`E:\MC\.minecraft\versions\1-2\mods`（339 jars）与 `Immersive Fight 4.2.3\mods`（311 jars）实际跑通 `已有汉化`/`社区汉化`/`缺少汉化` 统计；CFPA 1.20 官方资产实测 MD5 与命中 namespace；结果写入测试证据/报告。
- 真机机翻：仅有 D6 提供 DeepL key 或本机安装 Ollama 并选定模型时才能验证真实翻译与游戏内显示；没有则在最终报告如实写「未验证（缺 DeepL key / 未安装 Ollama）」，只提供 mock provider 单测。
- 真实游戏内验证：用独立测试实例（不要改用户现有实例，除非征得同意；可在测试 mcRoot 复制一个 1.20.1 实例或用实例副本）验证资源包加载、中文显示、占位符、英文 fallback、回滚、重启后 options.txt 保持；需要实际启动游戏（注意 Electron/Java/低完整性等现有环境坑）。
- UI 可用性：打包版/可运行副本（`D:\CubitLauncher` 或 dev/远程调试）实际打开模组页，检查开关/按钮/进度/取消/状态徽标/报告/撤销与许可署名；截图或 CDP 证据随最终报告。

### 4.6 验证与回归计划（实施后每阶段都执行）

1. 每个阶段：`npm.cmd --prefix mc-launcher run typecheck`、`npm.cmd --prefix mc-launcher run test`；最终 `npm.cmd --prefix mc-launcher run check`（含 `guard`）；记录前后数字；新增测试覆盖向后兼容（旧票据/旧 HELLO/WELCOME/旧公告/旧设置）、限流与机翻护栏。
2. 联机真机回归（按 `docs/13`/`docs/15`）：
   - `MCL_REAL_SHORTCODE=1` 跑 `real-shortcode-lan.test.ts`（同机真实 UDP 多播 + TCP 控制面 + 世界端口；LAN 短码回归，必须继续通过）。
   - `MCL_REAL_TUNNEL=1 MCL_EASYTIER_BUNDLE=<路径或 release/win-unpacked/resources/easytier>` 跑 `real-tunnel.test.ts`（真实两个 EasyTier sidecar，长票 WAN 端点 → 控制面 WELCOME；注意本机低完整性/资源路径，必要时用可运行副本的资源路径）。
   - `real-lan.test.ts`（真实 1.20.1 客户端 LAN 世界）：需要 `.e2e/t61-fresh` 资产；若本机无该资产/桌面会话，则标注「未运行（缺资产/桌面）」而不伪造。
   - 大厅实现后：客户端单元/本地 HTTP 集成 + 尽可能两进程/两设备 `MCL_REAL_LOBBY=1`；若没有公网部署/第二设备，标注「仅本地/单机双进程，跨设备真机未验证（缺部署/第二设备）」。
   - 离线 PoC 结果单列证据文档，不把 mock/旧证据当新实测。
3. 自动汉化真机：见 §4.5 验收；缺 Provider/游戏启动条件时逐项写未验证原因。
4. 打包/UI：`npm.cmd --prefix mc-launcher run pack`（先确认无 `mc-launcher` 进程，保持 `release/win-unpacked/data`）；需要从本会话启动打包版时复制到工作区外（Medium IL，参考 D:\CubitLauncher）否则低完整性启动会失败；`MCL_SMOKE=1` 冒烟或 CDP/截图手测 UI；最终汇报每个验收项的实测/未验证与证据。
5. 回归边界：已有 `docs/avoid` 冻结清单 `npm run guard` 必须通过；不改 `src/main/kernel/ipc.ts`/`src/preload` 等冻结文件（新增契约方法走 `defineContract`/现有自动 IPC 桥即可）；不顺手改无关模块。

---

## 5. 待你拍板的决策（未确认前不落地）

| # | 决策 | 建议 | 影响/备注 |
|---|---|---|---|
| D1 | 是否允许新增**独立大厅/会合服务**？部署在哪里（自建 VPS / 你提供域名 / 只做本地演示、默认关闭）？ | 允许；独立 Node 服务（`node:http`/`node:crypto`，无框架），HTTPS 反代后公网可达；`lobbyBaseUrl` 默认空，不配置时行为与现在完全一致 | 没有它，6 位码仍只能同局域网。服务端本身必须遵守 SEC-NET-03（不裸听 `0.0.0.0`/`::`；反代负责公网 TLS） |
| D2 | 大厅范围：只做房间码解析/审批/取票，还是做公开房间列表/大厅浏览？ | **只做房间码解析+审批**，不做公开列表（避免触碰 `docs/01:50,1160` 并省去审核/刷榜/隐私成本） | 若做公开列表，需先修订 docs/01 并增加审核/限流/隐私设计，另算里程碑 |
| D3 | 跨网 6 位码是否默认**房主逐次审批**？是否允许「自动接受」开关及警告？ | 默认逐次审批；允许房主显式开「自动接受」并显示风险提示；同 LAN 6 位码继续免审批 | 审批是 30-bit 短码枚举风险的最便宜补偿；自动接受要明确警告 |
| D4 | **公共中继默认策略（重要更新）**：代码目前默认查询公共发现端点并使用静态公共中继，与 docs/04 §7.4「默认关闭」矛盾。选：(A) 保留默认自动发现（同步改 docs/04/README 并加首次隐私提示），或 (B) 改为显式开启（默认只用用户自填中继，符合现文档，但对称 NAT 用户需手动开启）？是否还需内置「经验证可用的公共中继候选/推荐列表」、是否移除已失效的静态兜底 `public.easytier.top/public2.easytier.cn`？ | 建议 **(B) 显式开启 + 可选预设列表（用户一键同意后启用）**，并修正文档与文案；公共发现/静态兜底不再默认进入 `-p` 参数。若你更看重开箱即用，可选 (A) 但请明确接受公共节点可用性/隐私风险并允许改 docs/04 §7.4 | 这是实际行为与文档的硬冲突；还决定 `relay-discovery.test.ts` 默认断言、UI 开关/隐私提示、以及是否清理失效静态地址 |
| D5 | 离线账户一键直连：是否批准按 §4.2 做 PoC？可接受路线：P0 本机回环转发（若有效）/ P1 启动到 LAN 列表多一次点击 / P2 认证补丁（McLanFix 类）需**书面豁免** docs/02 MC-05~09 与 docs/01「永久不做绕过正版验证」红线才可做；Authlib 账户若 PoC 证明其会话可直接连接，是否允许放宽 `premium` 判定让它们也一键？ | **先只批 PoC（不改产品代码）；优先 P0/P1 合规路线；P2 仅在 PoC 证明无合规路径且你书面确认后才考虑**；Authlib 放宽视 PoC 结果单独确认 | 若 P2 获批，需更新合规文档/显著标注/仅离线房间注入/固定版本+哈希+许可，且绝不能默认；若均不通，则 G5 维持现状并如实记录「未闭环（缺合规路径/正版）」 |
| D6 | 机翻译路线与密钥：是否用 **DeepL API（你自备 key）** 作默认外部机翻？你是否愿意提供 key 测试或本机安装 Ollama（选 Qwen3 模型，约数 GB）用于真机验收？还是只做 mock 单测 + 社区汉化实测？ | 默认 DeepL API + 可选本地 Ollama（Qwen3）；`allowOnlineTranslate` 默认关；如你无 key/不想装 Ollama，机翻真机项将如实标注未验证，社区汉化仍可真机验证 | 本机当前无 Ollama、无已知 key；无法做真实机翻验收时只能 mock；不能伪造 API 结果 |
| D7 | 是否接受 CFPA 数据 **CC BY-NC-SA 4.0** 的运行时下载/转换/署名使用（不打包进 GPL 二进制、不商用、生成物相同方式共享这些译文）？ | 接受：运行时下载官方 Release、校验官方 MD5、缓存于 dataRoot、UI/包内署名+许可链接；不接受则只能读模组内置中文/用户手动导入 | 今天官方 README 复核仍为 CC BY-NC-SA 4.0；若不同意，自动汉化只做「已有中文检测 + 本地资源包」部分 |
| D8 | 自动汉化触发方式：`自动检查` 开启且 `允许联网翻译` 开启时，是只提示仍需手动点「一键汉化」，还是自动执行机翻？ | **手动一键**（默认不自动发外部请求/不产生费用）；`自动检查` 只检查 CFPA 更新与缺中文模组 | 若选自动执行，需要额外防重复扣费/配额/取消设计并明确用户同意 |

---

## 6. 工作量预估（相对 docs/15 的 25–35 人日，按最小改动）

| 块 | 约人日 | 备注 |
|---|---:|---|
| 阶段 1：loaderVersion 贯通 + previewInvite + 路由/DownloadPage 预选 + LinkPage 卡片 | 2–3 | 不改协议 v1；含单测与 UI 手测 |
| 阶段 2：离线 PoC | 1–2 | 依赖真实客户端与桌面/资产；结果不确定，不含 P2 实施 |
| 阶段 3：NAT/中继 + 展示/关房语义 + D4 开关 | 1–2 | 不含 D4 选 A/B 的文档改写 |
| 阶段 4：大厅服务 + 客户端 + 审批 UI + 本地集成/真机（若部署） | 5–8 | 含服务端限流/审批/tombstone 与测试；公网部署/域名另计 |
| 阶段 5：自动汉化（社区优先 + 护栏/缓存 + Provider 接口 + UI + 真实扫描/游戏验证） | 8–12 | 缺 key/Ollama 时真机机翻验收项按未验证记录 |
| 回归/打包/验收/记录 | 2–3 | 含 opt-in 真机测试与最终报告 |

---

## 7. 本轮结论与请求

- **本轮没有修改任何产品源码、配置或 docs/15**；只新增了本核对报告 `docs/15a-multiplayer-i18n-audit.md`（未提交）。
- 请确认 §5 的 **D1–D8**（特别是更新后的 **D4 公共中继默认策略**、**D5 离线 PoC/红线**、**D6 机翻 key/Ollama**、**D7 CFPA 授权**）。确认后我按 §4 的阶段顺序实施，每个阶段先跑 typecheck/test，再按 §4.6 做真机/opt-in 验证，并逐项回报实测证据与未验证项。
