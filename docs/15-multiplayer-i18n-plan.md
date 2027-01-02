# 15 · 联机增强 + 自动汉化：调研与实施方案（待确认）

> 日期：2027-01-01
> 状态：**方案评审稿；未改代码**。确认后再按本文实施。
> 依据：`docs/10-handoff.md`、`docs/04-multiplayer-design.md`、`docs/08-p0-6-lan-e2e.md`、`docs/13-link-real-e2e.md`、`docs/14-multiplayer-comparison.md`、`docs/01-requirements.md`、`docs/02-compliance-security.md`、现有 `src/main/modules/{net,mods,sdk}` 与 `LinkPage` / `ModsPanel` / `DownloadPage` 代码，以及公开网络资料（文末列出来源）。
> Clean-room：EPCL 只参考 `https://epcl.top` 公开可观察的功能描述，不下载、不反编译、不复制其或其基于 PCL 的代码；Terracotta / i18nUpdateMod / McLanFix 只读公开文档与许可条款，不复制其源码。

---

## 0. 结论与待确认决策

### 0.1 结论

1. **联机保持现有协议边界**：继续用 EasyTier 2.7.0（no-TUN）+ 现有 `MCL1` 房间控制协议/票据，不自造第二套数据面协议。新增一个**轻量大厅/会合服务（lobby）**，只做「6 位房间码 ↔ 房间摘要 / 审批 / 一次性票据发放」，不转发游戏流量。
2. **6 位房间码跨网必须配大厅服务**：`MCL1` 的网络密钥是 256-bit 随机数，6 位码只有 30 bit，不可能把凭据编进短码；没有中心会合点，跨网无法由 6 位码找到房主。EPCL 的 6 位码 + 限流大厅、以及社区同类方案（如星云文档里的大厅→Terracotta 码）都采用「大厅负责谁和谁在一个房间、核心负责数据怎么过」的分层。
3. **不复刻 EPCL 的 Terracotta 集成**：Terracotta 原生房间码是 `U/XXXX-XXXX-XXXX-XXXX`（不是 6 位字母数字），且会引入 Scaffolding 并行协议与 AGPL 例外合规工作。若坚持与 HMCL/PCL-CE/FCL 互通，才另走「未修改 Terracotta 二进制 + HTTP API + 署名」路线（见 §2.4 备选）。
4. **离线账户一键直连**：先做一次小规模真机 PoC 隔离根因（建议 1–2 天），优先尝试**不修改游戏、不绕过验证**的合规方案（本地回环转发 / 原版 LAN 列表路径）。若必须「一按即进」且 PoC 证明只有认证补丁可行，再请你决定是否接受 `McLanFix`（MIT，JVM agent）这类关闭集成服务器会话验证的方案——它与 `docs/02`「不做任何伪造会话/绕过验证」和 `docs/01`「永久不做绕过正版验证」直接冲突，**未经你确认不会采用**。
5. **自动汉化**：先查模组 jar 是否自带 `zh_cn`（有则跳过）；再从 **CFPA 官方简体中文资源包**按 `modid/namespace` 取现成翻译；仍缺的部分才走机翻（默认外部 API、用户自备 key；本地 Ollama 可选），不修改原 mod jar，最终生成并启用一个独立资源包。
6. **CFPA 数据不是 GPL 代码**：`CFPAOrg/Minecraft-Mod-Language-Package` 采用 **CC BY-NC-SA 4.0**（署名-非商业-相同方式共享），不能直接打包进 GPL 二进制或用于商业收费；方案是**运行时从官方 Release 下载到用户数据目录、原样/转换使用并显著署名**，生成物标注来源与许可。是否接受该许可与「非商业」边界请确认。

### 0.2 需要你确认的决策（未确认前不动代码）

| # | 决策 | 建议 | 影响 |
|---|---|---|---|
| D1 | 是否允许新增一个**独立大厅/会合服务**？部署在哪里（自建 VPS / 你提供域名 / 只做本地演示）？ | 允许；新写独立 Node 服务（无新框架依赖），TLS 反代后公网可达；端点在大厅设置里可改 | 没有它，6 位码只能同局域网，无法达到 EPCL 体验 |
| D2 | 联机大厅范围：只做**房间码解析 + 房间状态**，还是做公开房间列表/大厅浏览？ | 先做房间码注册/解析与房主审批，不做公开房间列表（避免内容审核/刷榜/隐私成本） | 公开列表会触碰 `docs/01`「不做社交/大厅匹配」红线，需改需求文档 |
| D3 | 跨网 6 位码是否要求**房主逐次同意**？ | 默认要（房主看到「xxx 请求加入 1.20.1/Forge 47.2.0」后点同意）；同局域网 6 位码保持免审批；另给「自动接受」开关并警告风险 | 30 bit 短码若无审批，理论上可被分布式枚举猜中；审批是最便宜的安全补偿 |
| D4 | 默认是否启用**公共中继节点**以做到开箱即用？ | 增加内置「经验证可用的社区中继列表」需你确认；当前文档 MP-05 是默认不连公共节点、只用户自填。折中：默认列出并由用户一键启用/同意隐私提示 | 不启用时对称 NAT / CGNAT 用户只能看到明确失败与手动指引，无法开箱即用 |
| D5 | 离线账户一键直连若必须采用认证补丁（McLanFix 类，MIT），是否允许修改/豁免 `docs/02` 的红线（仅离线房间、双方显式开关、显著标注）？ | 先 PoC 合规方案；只有合规方案失败才启用该选项，且需要你明确书面确认并更新合规文档 | 决定 P0-6 是否能从 FAIL 变 PASS；不能默认夹带 |
| D6 | 机翻服务商与密钥：你是否接受 **DeepL API（自备 key，按量计费/免费额度以官网为准）** 作为默认外部机翻？你本机是否愿意安装/已有 Ollama 作为离线选项？ | 默认外部 DeepL + 可选本地 Ollama(Qwen3)；不允许联网/无 key 时只走社区汉化并明确提示 | 决定真机验收能否实际调用机翻；没有 key/本地模型时只能用 mock 单测与社区汉化实测 |
| D7 | 接受 CFPA **CC BY-NC-SA 4.0** 数据在免费 GPL-3.0 启动器里运行时下载、转换、署名使用吗？ | 接受：不打包、不商用、UI/生成资源包内署名+许可链接；如不接受，只能读取模组内置中文或用户手动导入已有资源包 | 决定社区汉化是否能默认联网更新 |

---

## 1. 联机：现状与差距分析

### 1.1 已经具备（以代码与实测为准）

| 能力 | 现状证据 |
|---|---|
| EasyTier 2.7.0 固定版本、SHA-256 校验、随包 `resources/easytier`、no-TUN、专用 loopback alias 映射 | `net/easytier.ts`、`net/args.ts`、`net/README.md`；`docs/13` 实测两进程经隧道/中继连通 |
| 房主/成员房间生命周期、MCL1 Ed25519 ticket、HMAC 控制面、5s 心跳/15s 超时、成员表/延迟、房主关闭通知 | `net/room.ts`、`net/control.ts`、`net/ticket.ts`；16 个 net 测试文件 |
| 同局域网 6 位 Crockford 码（`MCL-XXXXXX`）通过 UDP 多播 `224.0.2.60:4446` + LAN 控制面加入，世界端口来自 `WELCOME` | `joinByCode()`；`real-shortcode-lan.test.ts` 实测通过（`docs/13` §6） |
| 跨网完整 `MCL1.` 邀请码（约 700–1071 B）经 WAN/LAN/每个 relay 端点逐一尝试；世界端口转发；成员端口转发后控制面握手重试 | `tunnelPeers()` 修复已提交；`docs/13` §7 两台设备经社区中继成功（非 MC 客户端，TCP 替身）；`real-tunnel.test.ts` 通过 |
| 房主日志发现 LAN 世界端口（`Started serving on` / `Local game hosted on`）；`shareServer`；房主可开 LAN 或分享独立服 | `net/discovery.ts`、`room.ts`、`docs/08` |
| 错误码与中文文案（`INVITE_*`、`VERSION_MISMATCH`、`LOADER_MISMATCH`、`ROOM_FULL`、`NETWORK_UNREACHABLE`、`TUNNEL_*` 等）、手动映射指南、诊断脱敏、SDK sidecar 清单 | `shared/net.ts`、`net/room.ts`、`net/manualGuide`、`modules/sdk` |
| LinkPage：房主/成员切换、实例选择、短码/完整邀请码分开复制、隧道徽标、LAN 世界面板、手动指引、诊断、设置页（公网地址/中继/探测） | `src/renderer/app/pages/LinkPage.tsx`（785 行）、`LinkSettingsPanel.tsx` |
| 版本/加载器类型不一致在加入前/连接时拦截（`VERSION_MISMATCH` / `LOADER_MISMATCH`） | `room.ts:1658` `assertMcCompatible`；HELLO 校验 `control.ts:313` |

### 1.2 缺失 / 不达标（对照目标与验收）

| # | 目标/验收 | 现状 | 差距/冲突 |
|---|---|---|---|
| G1 | 房主创建房间生成 **6 位字母数字房间码**，好友输入即可跨网直连 | 6 位码只在同一局域网多播有效；跨网必须复制一整段 `MCL1.`（1KB）票据，且要求先选匹配实例 | 缺**跨网会合/房间码解析**；缺大厅服务；`RoomInfo.invite` 是 `MCL-XXXXXX` 但实际跨网用不了，UI 已诚实拆成两按钮 |
| G2 | Terracotta 式 P2P 打洞，无需端口映射/公网 IP | EasyTier 具备 P2P+中继能力；但 `docs/13` 两台设备实测仅经**手动配置的社区中继**成功，WAN 直连/P2P 打洞在对称 NAT 下未通；默认发现的中继 `183.66.27.22:39409` 从测试网络不可达，公共静态节点已失效 | 缺**可用默认中继列表/健康探测与自动降级**；缺 NAT 类型/连接质量展示；缺强制中继开关；P2P 成功率不能承诺 |
| G3 | 联机大厅请求限流与防刷 | 只有 `HostControl` 对失败 HELLO 按 IP 锁定（5 次/60s→锁 60s）；LAN 多播无鉴权；没有大厅服务端、没有请求配额、没有 `/ack` 退避 | 缺**服务端 token bucket/并发上限/请求体上限/失败码退避**；冲突：`docs/04` §7.5 明写「不做公网大厅/匹配；不做启动器 HTTP API（SEC-NET-06）」、`docs/01` 永久不做「社交/好友大厅、大厅匹配」。需更新文档（D1/D2） |
| G4 | 缺少房主端版本时跳下载页并自动选中 MC 版本 + 加载器（含版本号） | 仅在已选实例时比对 `mcVersion` + `loader.type`；`loader.version` 根本没进 ticket/WELCOME/RoomInfo；不匹配只弹错误；`LinkPage` 不会跳转；`DownloadPage` 无路由参数预选 | 需扩展 `mc` 元数据含 `loaderVersion`（向后兼容旧票据/WELCOME）；新增按房间摘要/票据预检；扩展 router 查询参数 + DownloadPage 预选（含加载器版本匹配） |
| G5 | 离线账户邀请码一键直连 | `LinkPage.enterWorld()` 对非 Microsoft 账户强制走 `startGuided()`（只启动游戏+步骤卡）；`docs/08` 实测 `--quickPlayMultiplayer` 对离线账户报「登录失败：无效会话」；原版 LAN 浏览器可进入（走 LAN 列表，不经过 quickPlay 的会话校验路径）；`docs/07` 仍把此项列为唯一 P0 阻断（FAIL） | 缺**离线可用的进世界路径**；且存在许可/合规冲突（见 §2.5） |
| G6 | 明确的失败提示（无效房间码、房主关房、NAT 受限） | 已有 `ROOM_NOT_FOUND`/`NETWORK_UNREACHABLE`/`INVITE_*` 等；但旧邀请码加入已关房间返回 `NETWORK_UNREACHABLE` 而非 `ROOM_CLOSED`；无大厅 429/过期/审批拒绝等新错误；NAT 受限只给泛化失败 | 新增 `ROOM_CLOSED` 语义（大厅 tombstone）、`LOBBY_RATE_LIMITED`、`LOBBY_UNAVAILABLE`、`JOIN_PENDING/REJECTED/EXPIRED`、`RELAY_UNAVAILABLE` 等；短码错误与房主关房区分 |
| G7 | 大厅/房间列表稳定防刷（EPCL 公开特性） | 无大厅 | 同 G3 |
| G8 | 兼容旧 `MCL1` 票据 / 已有测试 | 现有 16 个 net 测试、`real-shortcode-lan`、`real-tunnel` | 新字段必须可选（`mc.loaderVersion?`）或按版本兼容；6 位 LAN 流程保留，新增「大厅跨网」路径 |

### 1.3 对目标体验的逐条解读

- **6 位字母数字**：沿用 6 位 Crockford Base32（`0-9 A-Z` 去掉 `I/L/O/U`，避免误读）；EPCL 官网 FAQ 提到区分大小写，我们用大写规范化（输入自动转大写）更好用。
- **联机大厅**：EPCL 官网公开描述为「联机大厅内置请求限流与防刷策略，恶意请求无法挤占资源，房间列表始终稳定流畅」「动态公告实时拉取自 EPCL 官方服务器」「刷新过频会提示请求过于频繁，等 1–2 分钟」。我们只借鉴这组公开可观察行为，不照搬其服务端实现。
- **房间码无效/房主关房/NAT 受限**：EPCL FAQ 提示「房间码区分字母大小写；可能是房主已关闭房间，或双方网络环境存在严重限制（如对称型 NAT），建议房主更换节点重试」。我们应给出**分类明确**的中文错误和下一步按钮（重试 / 换中继 / 手动指引 / 安装房主版本）。

---

## 2. 联机方案（推荐 A：MCL1 + EasyTier + 轻量大厅）

### 2.1 总体结构

```
房主                                                         成员
┌──────────────┐   HTTPS(JSON) 注册/心跳/审批   ┌─────────────────────┐   HTTPS(JSON) 解析/申请/轮询
│ Cubit net     │ ─────────────────────────────► │  Lobby 服务（新增）   │ ◄─────────────────────────────┐
│ RoomService   │ ◄── 审批通知/状态 ───────────── │ 只存房间摘要+短期票据  │ ── 返回摘要/审批通过后的票据 ──► │
└──────┬───────┘                                 └─────────────────────┘                                │
       │ EasyTier 2.7.0 no-TUN 隧道 / 中继 / LAN（现有 MCL1 协议与数据面）                                 │
       └──────────────────────────── 成员 RoomService ──► 启动游戏 ──► 进世界                              │
```

- **数据面/控制面不变**：仍是现有 `RoomService`、`MCL1` 票据、`HostControl`/`MemberControl`、EasyTier sidecar、端口发现、手动指南。大厅不是中继，不经手 MC 流量。
- **大厅只做会合**：房间码注册与解析、房主审批队列、一次性票据发放、状态查询、限流与反刷。票据在服务端仅短期保存（房间关闭/过期即删），不写日志，传输入口强制 HTTPS。

### 2.2 大厅协议（新，独立于 MCL1 控制面；只做会合，不并发协议）

> 放在独立目录 `services/lobby/`（Node 22+，仅用内置 `node:http`/`node:crypto`，与主仓库共享 zod 类型可复制少量 schema；不引入框架）。可自托管；主程序里配置 `lobbyBaseUrl`（默认留空，留空时退回同 LAN 短码模式）。

**Host 侧**

| 步骤 | 调用 | 说明 |
|---|---|---|
| 建房 | `POST /v1/rooms` body `{code, registrationSecretHash, ticket, hostName, mc:{version, loader:{type, version}}, maxMembers, expiresAt, autoApprove}` | 客户端生成 6 位 Crockford 码；冲突返回 `409 CODE_TAKEN`，客户端重生成并对旧身份重签；`registrationSecret` 仅客户端保存，用于后续心跳/审批，服务端只存 hash |
| 心跳/更新 | `POST /v1/rooms/{code}/heartbeat`（Bearer secret）body `{ticket?, mc?, expiresAt?}` | 每 25s；MCL1 票据默认 10min 过期，房主在过期前重签并通过心跳刷新；2 次心跳丢失（~60s）房间过期 |
| 审批队列 | `GET /v1/rooms/{code}/requests?wait=25`（长轮询，Bearer） | 返回待审批请求（脱敏：请求方显示名/目标版本/时间）；房主 UI 弹「请求加入」卡片，点同意/拒绝 |
| 审批决定 | `POST /v1/rooms/{code}/requests/{id}` body `{approve: true|false}` | 同意后该请求可被成员一次性取走票据；拒绝返回明确原因 |
| 关房 | `DELETE /v1/rooms/{code}`（Bearer） | 立即失效；服务端保留短时 tombstone（如 15 分钟）让旧码/在途请求得到 `ROOM_CLOSED` 而非「不存在」 |

**Member 侧**

1. `POST /v1/rooms/resolve` body `{code}` → 返回公开摘要 `{code, hostName, mcVersion, loaderType, loaderVersion, state, requiresApproval, online?}`（**不含票据/密钥/端点**）。未知码 → `ROOM_NOT_FOUND`；tombstone → `ROOM_CLOSED`；限流 → `429 + Retry-After`。
2. 客户端在本地实例列表找匹配项：`mcVersion` 相等，`loader.type` 相等，有 `loaderVersion` 时也相等（vanilla 忽略加载器版本）。无匹配 → 显示房主版本与「去下载房主版本」按钮，跳 `/download?mc=<version>&loader=<type>&loaderVersion=<version>` 并自动预选（§2.6）。
3. `POST /v1/rooms/{code}/join` body `{requestId?, memberName, mcVersion, loaderType, loaderVersion, instanceId}`：
   - 版本/加载器不匹配 → `409 VERSION_MISMATCH/LOADER_MISMATCH` + `details.host = {mcVersion, loaderType, loaderVersion}` → 前端同样提供去下载按钮；
   - 需要审批 → `202 {state:'pending', requestId}` → 客户端用 `GET /v1/rooms/{code}/join/{requestId}?wait=25` 长轮询等待；房主拒绝/超时/关房返回明确错误；
   - 自动接受或审批通过 → `200 {ticket}`（一次性；过期自动清理）。
4. 拿到 ticket 后**完全复用现有 `RoomService.join({ticket, instanceId})`**：LAN → WAN → 每个 relay → manual 降级链不变；房主关闭后既有 `CLOSE` 帧 + 成员重连一次失败后报 `ROOM_CLOSED`/`HOST_LEFT`（在 `handleMemberClosed` 中把 `HOST_LEFT` 映射到 `ROOM_CLOSED` 文案，修掉旧票据报 `NETWORK_UNREACHABLE` 的歧义）。
5. 成员的 `enterWorld` 仍调用现有 launch 通道；版本/账号处理见 §2.5。

### 2.3 限流与防刷设计（服务端为主 + 客户端退避）

**服务端**（建议参数，压测后可调）：

| 限制 | 值（示例） | 说明 |
|---|---|---|
| 全局并发处理上限 | 200 在途 / 实例 | 超出返回 503 + `Retry-After`，快速失败不排队雪崩 |
| 每 IP token bucket | resolve 20/min（burst 8）；join 10/min（burst 5）；register 5/min（burst 3）；heartbeat 4/min；其他 30/min | 通过反向代理可信 IP（只信本机反代转发头）；进程内 Map + 定期清理 |
| 失败码枚举惩罚 | 每 IP 10 次 `ROOM_NOT_FOUND` / 5min → 锁 60s，指数递增（上限 15min） | 与现有 `HostControl` 的 5 次/60s 锁一致；响应统一延迟，不泄露码是否存在 |
| 每房间加入限制 | 待审批队列 ≤ 10；每码每分钟 ≤ 20 次 join；超过 429 | 防止单个房间被刷爆 |
| 码空间与 TTL | 6 位 Crockford（30 bit）；房间 TTL ≤ 12h；ticket 10min；房主可选每 10min 轮换码/ticket；同码不可同时两房 | `CODE_TAKEN` 冲突处理；tombstone 15min |
| 报文限制 | body ≤ 8KB；字段长度上限；JSON 深度；请求超时 5s；长轮询 25s | 防大包/慢速攻击 |
| 注册配额 | 每 IP 同时活跃房间 ≤ 3；全局活跃房间上限（部署配置） | 防刷房间占资源 |
| 房主审批 | 默认开启；自动接受需房主主动打开并在 UI 显示警告；每请求只能取一次票据；请求 120s 过期待审批失效 | 抵消 30 bit 短码被枚举的风险 |
| 其它 | 不开账号/无 Cookie；CORS 不允许浏览器直接调用（启动器主进程调用）；日志仅记录 code 哈希/状态/计数，不记录 ticket/secret；HTTPS 强制 | 隐私与合规 |

**客户端**：按钮防抖/加载态；对 429/5xx 指数退避（尊重 `Retry-After`，最多 3 次，不再自动疯狂重试）；错误分类提示（`LOBBY_RATE_LIMITED`「操作太频繁，请 N 秒后重试」、`LOBBY_UNAVAILABLE`「大厅服务不可用，可改用完整邀请码/局域网」）；大厅不可用时自动退回同 LAN 6 位码 + 完整票据模式，不影响现有功能。

### 2.4 与「引入 Terracotta」方案的比较（备选 B）

| 维度 | A：MCL1 + EasyTier + 自建轻量大厅（推荐） | B：集成未修改 Terracotta（HTTP API） |
|---|---|---|
| 6 位房间码 | 大厅映射；任意生成 | Terracotta 原生 `U/XXXX-XXXX-XXXX-XXXX`，仍不满足 6 位；要 6 位仍需再加一层大厅 |
| 协议 | 沿用现有 MCL1 + EasyTier，符合「不另造并行协议」 | 引入 Scaffolding 协议，与 MCL1 并行（或废弃 MCL1 全部重写） |
| 打洞/中继 | EasyTier 已具备；需补默认可达中继与质量展示（D4） | Terracotta 自带公共节点/中继与难度评估，P2P 体验经过社区验证，但公共节点归属/可用性由第三方决定 |
| 离线一键/大厅体验 | 需自己实现本地进世界与大厅 | Terracotta 自带「本地广播 LAN 大厅，双击进入，忽略正版验证」以及 HMCL 集成先例 |
| 许可 | 全部自有 GPL-3.0 | AGPL-3.0-or-later + 例外：打包未修改二进制（不链接）或通过 HTTP IPC 交互且 UI 显著标注版权，则不被 AGPL 覆盖；需 NOTICE/关于页署名、随包许可、源码链接、发版审查 |
| 依赖/体积/运维 | 新写服务端（D1）+ 客户端逻辑 | 新增未修改二进制（版本固定+哈希），仍需自建大厅做 6 位映射与限流 |
| 结论 | **推荐**：改动可控、协议统一、无 AGPL 额外义务 | 若你更看重与 PCL-CE/HMCL/FCL 互通或想直接用现成打洞生态，再选 B（或 A+B 双栈） |

> 说明：Terracotta 的公开文档确实说明「加入成功后会在本地广播多人游戏服务器到局域网加入列表，加入方可直接加入。从此处加入时游戏会忽略正版验证」。这是其体验亮点，也提示我们可以在 A 方案里用「本地 LAN 列表入口」作为离线路径的候选之一（见 §2.5）。

### 2.5 重点：离线账户「一键直连」FAIL 的根因与解决路线

**已知事实**
- `docs/08` 实测：离线房主 `T64Host` 开 1.20.1 LAN 世界，离线成员 `T64Member` 用 `--quickPlayMultiplayer`/直接连接提示「登录失败：无效会话」；但通过原版「多人游戏 → 局域网世界列表」进入成功（房主日志 `Failed to verify username but will let them in anyway!` → `logged in with entity id`）。
- `LinkPage.enterWorld()` 当前对非 Microsoft 账户直接走 `startGuided()`（不调用 `link.enterWorld`），所以离线账户永远不是一键。
- 直接连接失败不是 ticket/日志发现/端口问题；`docs/08` 将其归因于原版 1.20.1 会话校验。社区经验（PrismLauncher #5654、OfflineLAN 等）表明原版 LAN 世界默认在线验证；而 Terracotta/HMCL 的 LAN 列表入口之所以能进，是走游戏自身的 LAN 入口路径。
- `docs/02` MC-05~09：离线账户不得伪造会话/绕过验证；`docs/01` 永久不做的第一条就是「盗版与绕过正版验证」。因此**不能**默认采用任何 authlib 打补丁。

**先做 PoC（确认后第一步，不直接改产品）**：用现有 `.e2e` 1.20.1 资产，在双进程环境跑矩阵：
1. 离线房主 + 离线成员，`quickPlayMultiplayer` 直连 → 复现；抓成员/房主两侧日志，确定「无效会话」是客户端 authlib 失败还是集成服务器拒绝；
2. 同场景改连本机 `127.0.0.1` TCP 转发（launcher 内 `net.createServer` 转发到房主 LAN/隧道端点）再走 `quickPlayMultiplayer` → 看是否绕过客户端对非回环地址的会话校验；
3. 原版 LAN 列表路径复现；观察 `ServerData.Type.LAN` 路径与 quickPlay 的差异（是否仅 LAN 条目跳过 joinServer）；
4. 若 (2) 不通，再验证「启动到多人游戏列表 + 本地 LAN 广播条目」的 Terracotta 式路径（不修改游戏）。

**按 PoC 结果选择**（优先级从高到低）：

- **P0（合规首选）回环转发**：若 `quickPlayMultiplayer 127.0.0.1:<local>` 对离线账户可用，`RoomService` 为成员在 `127.0.0.1:0` 起一个仅本机、房间存活期的 TCP 转发器（`net` 内实现，复用现有 `target.ts` 私有地址校验），把 `joinTarget` 设为 `127.0.0.1:<port>`；离线成员即可一键进世界。不改游戏、不改账户参数、不绕过服务端验证（在线模式服务器仍拒绝离线账户——这是正确行为）。若该路径只对 LAN/隧道任一有效，则只在有效路径启用。
- **P1（合规次选）原版 LAN 列表模式**：启动成员到多人游戏界面，由启动器广播「联机大厅」LAN 条目（Terracotta 公开行为），成员双击进入（多一次点击，非严格一键）。UI 清楚说明「离线账户请从局域网列表进入」。不伪造会话、不改实例。
- **P2（需你书面确认 + 合规豁免，才可选）认证补丁**：`McLanFix`（MIT，`ymkdr/McLanFix`）是一个 JVM Agent jar，通过 `-javaagent:` 在运行时替换 authlib 的 `joinServer(...)` 与 `hasJoinedServer(...)` 为直接成功，使离线账号进入 LAN 世界（**房主和访客都要装**，支持 1.7–1.21.x、原版/Forge/Fabric/NeoForge；仅改 JVM、不改 mod 文件）。替代品：`OfflineLAN`（GPL-3.0-or-later，但按加载器/版本分发且需装在房主端）。风险/合规：
  - 它本质上关闭会话验证，属于 `docs/02` 禁止的「绕过验证」；若房主同时把该实例用于联机公开服务器，该进程的验证也被关闭（服务端在线模式仍会拒，但客户端不再先做会话校验）。必须仅对「离线联机房间」的启动注入、显式二次确认、UI 标「离线联机模式（已关闭会话验证）」，绝不给正版账户或普通启动用。
  - 许可：McLanFix MIT，与 GPL-3.0 兼容；固定版本 + SHA-256 + 源码链接/许可声明；引入前需验证发布哈希与源码一致性。
  - 若不接受，则离线「一键」只能做到 P1（多一次 LAN 列表点击），或引导使用正版/第三方 Authlib 皮肤站账户登录后一键直连。

> 另：`LinkPage.enterWorld()` 的 `premium` 判断只看 `kind === 'microsoft'`；Authlib 账户也可能有可用会话（由皮肤站）——PoC 一并测 Authlib 账户，决定 `enterWorld` 是否放行并回退。

### 2.6 缺版本跳转与预选（G4）

1. **元数据扩展（向后兼容）**
   - `TicketPayload.mc` 增加可选 `loaderVersion?: string`（加载器类型仍 `loader`；例如 `{version:"1.20.1", loader:"forge", loaderVersion:"47.2.0"}`）。旧票据无该字段按 `null` 处理；`validatePayloadShape` 接受可选字段；新票据由 `RoomService.create({instanceId})` 从 `InstanceSummary.loader.version` 填入。
   - 控制面 `HELLO`/`WELCOME` 与 `RoomInfo.host` 增加 `loaderVersion`（可选）；`RoomService.lookupInstance` 返回 `loaderVersion`；`assertMcCompatible` 增加加载器版本比对（只有当双方都有版本时才比，加载器类型不一致已先报 `LOADER_MISMATCH`）。
   - 新增 net 契约方法（不改旧方法）：`previewInvite({ticket:string})` 或由大厅 resolve 返回摘要；`RoomInfo` 可带 `host` 元数据供 UI 在失败时跳转。错误 `LinkError.details` 带 `host:{mcVersion,loaderType,loaderVersion}`，IPC 错误透传 details（确认现有 `describeError`/IPC 会保留 details 供页面读取）。
2. **路由与下载页预选**
   - `router.ts` 的 `Route` 增加可选 `query: URLSearchParams`（`parseHash` 对 `#/download?mc=1.20.1&loader=forge&loaderVersion=47.2.0` 解析，不影响现有无 query 路由）。
   - `DownloadPage` 在 manifest 加载完成后：
     - 设置 `type` 为 `loader`（`vanilla`/`fabric`/`forge`/`neoforge`/`quilt`，加载器不支持时给提示）；
     - 设置 `versionId = mc`（若清单中不存在该版本，保留提示「版本清单中没有 1.20.1」不假装已选）；
     - 等 `loader.list(type, mc)` 完成后设置 `loaderVersion` 为其一（找不到则选最接近并标黄提示；不静默选错）；
     - 顶部显示「来自联机房间：房主使用 Minecraft 1.20.1 · Forge 47.2.0」横幅；
     - 保留正常安装按钮，装完后用户回到联机页重新输入房间码/重试（房间码仍在有效期内）。
   - LinkPage 加入流程：
     - 大厅 resolve → 若本地无匹配实例 → 显示「缺少房主端版本」卡片（房主版本/加载器/版本号）+「下载该版本」按钮 → `navigate('/download?...')`；
     - 粘贴完整 `MCL1.` ticket → 本地解码验签后同样先预览 `mc` 元数据再决定是否允许 join；不匹配时显示相同卡片（无需先连隧道）。
     - 如果成员用已有实例但版本不符：在调用 `backend.link.join` 前拦截并展示卡片，不发起无谓的隧道/连接。
3. **验收**：单测覆盖 ticket/WELCOME 兼容旧 v1（无 loaderVersion）、`assertMcCompatible` 版本/加载器/加载器版本三档；路由解析单测；DownloadPage 预选手工验证（1.20.1 + Forge 47.2.0）；LinkPage 缺版本跳转截图。

### 2.7 打洞/中继体验补强（G2/D4）

- 暴露 `easytier-cli node` 的 `UDP Stun Type` 到 `RoomInfo`/UI：显示「直连（P2P）/ 中继 / 局域网」、NAT 类型和难度文案；不承诺一定打洞成功。
- 新增 `forceRelay` 设置 → 成员/房主启动 EasyTier 时加 `--disable-p2p`（只走中继），给对称 NAT 的稳定退路。
- 中继可用性：保留「用户自填 relayPeers」，新增「内置候选列表（经你确认后再加）」+ 启动房间时异步 TCP 探测/延迟排序，邀请码包含所有可达 relay；失败时 `RELAY_UNAVAILABLE`/`RELAY_REQUIRED` 并给「换节点/手动映射」按钮，不再只报泛化 `NETWORK_UNREACHABLE`。
- 房主关闭：成员 `handleMemberClosed` 将 `HOST_LEFT` 等映射成 `ROOM_CLOSED`；大厅 `DELETE` 的 tombstone 同样返回 `ROOM_CLOSED`。

### 2.8 改动范围（联机，实施时）

| 文件/目录 | 改动 |
|---|---|
| `services/lobby/`（新） | 独立 Node 服务：房间注册/解析/审批/心跳/限流/tombstone；单测与 Docker/systemd 部署说明 |
| `src/shared/net.ts` | `mc.loaderVersion?`、`RoomInfo.host.loaderVersion?`、新错误码、大厅相关新方法/设置（`lobbyBaseUrl`、`autoApprove` 等）与事件 |
| `src/main/modules/net/` | `ticket.ts`（可选字段+校验）、`room.ts`（loaderVersion、lobby client 调用、审批、loopback 转发/LAN 入口、错误细节）、`control.ts`（HELLO 传 loaderVersion）、`config.ts`、`handlers.ts`；新增 `lobby.ts`（HTTP 客户端+退避）、`local-proxy.ts`（若 PoC 通过） |
| `src/renderer/app/pages/LinkPage.tsx` | 6 位码跨网输入/审批等待/去下载按钮、NAT/直连中继信息、短码 vs 完整票据文案、错误卡片 |
| `src/renderer/app/pages/DownloadPage.tsx` + `router.ts` | query 预选 MC 版本/加载器/加载器版本 + 来源横幅 |
| `src/main/modules/net/__tests__/` | 大厅 client/限流（lobby 服务单测）、loaderVersion 兼容、mismatch details、loopback/LAN 路径、关闭语义；真机 opt-in 用例 |
| `docs/01/02/04` | 按 D1–D5 决策更新「不做大厅」条款、离线补丁红线（若选 P2）与验收口径 |

---

## 3. 自动汉化：调研与方案

### 3.1 数据源与匹配方式

| 来源 | 内容/规模 | 匹配维度 | 许可 | 结论/用法 |
|---|---|---|---|---|
| 模组 jar 内置 `assets/<ns>/lang/zh_cn.json`（1.13+）或 `.lang`（≤1.12.2） | 各模组自带 | namespace + 本地文件 | 模组自身许可（只读本地文件） | **第一优先**：存在即标「已有汉化」并跳过，不覆盖 |
| **CFPAOrg/Minecraft-Mod-Language-Package** 官方 Release（`autobuild` 标签） | 1.20 包实测 2,155,904 B、1,025 条目、**595 个 `assets/<ns>/lang/zh_cn.json`**；资产按 MC 大版本/加载器分：`Minecraft-Mod-Language-Modpack-1-20.zip`、`-1-20-Fabric.zip`、`-1-21.zip`、`-1-18.zip`、`-1-12-2` 等（另有 `.md5` 校验文件，官方 `1.20.md5` 实测与包 MD5 `1e506b024c468b0541f313daed6168c7` 一致） | 按 **namespace/modid**（`assets/<ns>/lang/zh_cn.json`）；按实例 MC 版本 + 加载器选对应资源包；无逐模组版本元数据，取本地 `en_us` 与 CFPA `zh_cn` 的 **key 交集**，忽略过期/多余 key | **CC BY-NC-SA 4.0**（非 GPL 兼容的数据许可；不得打包进 GPL 二进制、不得商用；须署名+许可链接+相同方式共享） | **第二优先**：运行时下载（或用户配置镜像）到 `dataRoot` 缓存；校验 MD5/大小；不随包分发；生成物内注明 CFPA 来源与 CC BY-NC-SA；仅用于免费启动器 |
| CFPA 非官方镜像（`TranslationPackMirror`、`CFPA-AutoMerge` 等） | 与官方同名资源包 | 同上 | 镜像仓库自身许可 + 上游 CC BY-NC-SA | 只作为可选下载镜像（可配置），必须校验官方 `.md5`；不默认信任第三方内容 |
| CurseForge/Modrinth 上的独立汉化资源包 | 零散、质量/许可各异 | 不统一 | 各异（不少未声明） | 不默认抓取；可后续支持「用户手动导入资源包」，让用户自行负责许可 |
| `i18nUpdateMod3` / `I18nAutoUpdateMod` | 自动下载/合并/转换 CFPA 资源包的模组 | — | 分别 AGPL-3.0-or-later（只读公开 README 了解行为，**不复制代码**） | 只作行为参考；启动器不打包、不依赖；若用户装了该模组，检测到时可提示「已有自动汉化模组」避免重复 |
| 原版 MC `zh_cn` | 原版术语 | — | Mojang 资产，不随启动器分发 | 仅作为术语表参考（可由 CFPA 对齐对/自建少量通用词生成，不打包 Mojang 资产） |

**分级策略（每个启用的模组）**

1. 读取 jar：元数据 `modid` + 枚举所有 `assets/<ns>/lang/` 中的 `en_us.json` / `.lang` 与 `zh_cn.json` / `.lang`（限制 zip 读取大小，复用 `core/zip/reader.ts` 边界）。
2. 若存在 `zh_cn`（>=1 个有效条目）→ 状态 **已有汉化**，跳过（不机翻、不覆盖）。
3. 否则按实例 MC 版本/加载器取 CFPA 包中的 `assets/<ns>/lang/zh_cn.*`：
   - 取与本地 `en_us` **key 的交集**作为社区译文；
   - 覆盖全部 key → **社区汉化**；
   - 部分覆盖（建议阈值：覆盖率 ≥ 50% 或至少 1 条时视为可用）→ 社区译文为底，剩余 key 进入机翻；状态 **社区汉化 + 机翻补全**（UI 标出哪些是机翻）；
   - 无交集/无该 namespace → 全部 key 进入机翻（若联网机翻开启），否则状态 **缺少汉化（未开启联网翻译）**。
4. 禁用（`.disabled`）模组跳过并说明；解析失败的 jar 记录原因，不阻塞其它模组。
5. 命中但版本漂移（CFPA 译文来自旧模组版本）：key 存在但源文案可能变化，用 key 对齐 + 本地 `en_us` 校验（可选：若译文值含未匹配占位符则丢弃该条并机翻/回退）；无法自动验证语义，UI 标注「社区译文（按 key 匹配，非版本锁定）」。

**注入方式（不修改原 mod 文件）**

- 生成每个实例一个独立资源包：`<instance gameDir>/resourcepacks/CubitAutoZhCn.zip`（ASCII 文件名，避免 options.txt 编码问题；内容用现有 `createStoredZip` 生成，无需新库）或目录形式；打包：
  - `pack.mcmeta`：`pack_format` 按 MC 版本映射（1.12.2→3、1.13–1.14.4→4、1.15–1.16.1→5、1.16.2–1.16.5→6、1.17→8、1.18→9、1.19–1.19.3→12、1.19.4→13、1.20–1.20.1→15、1.20.2→18、1.20.3–1.20.4→22、1.20.5–1.20.6→32、1.21–1.21.1→34…；1.20.2+ 同时写 `supported_formats` 范围；保持映射表在单文件可单测）；description 标注「含社区汉化与机翻」；
  - `assets/<ns>/lang/zh_cn.json`（≥1.13）或 `zh_cn.lang`（≤1.12.2）——仅输出有实际译文的 key（未译/失败 key **不写**，自动回退游戏内英文原文）；
  - `cubit-i18n-report.json`：每个模组状态、社区/机翻 key 数、机翻 key 列表、失败原因、CFPA 资源包版本/MD5/许可署名；
  - `LICENSE-CFPA.txt`：当包含任何 CFPA 译文时附上 CC BY-NC-SA 4.0 说明与来源链接（生成物整体按相同方式共享这些译文部分）。
- 启用：在 `gameDir/options.txt` 中将 `"file/CubitAutoZhCn.zip"` 追加到 `resourcePacks:[...]` 最末（最高优先级，覆盖 mods 自带 `en_us`），并把 `lang:` 设为 `zh_cn`（记录原值，首次启用弹确认提示）；写前备份/原子写；**实例运行中不写 options.txt**（游戏退出会覆盖）——返回明确提示「请先关闭游戏，重新应用后生效」，或提供下次启动前应用钩子。
- 不改 jar、不替换语言文件；不处理资源包/光影包目录（只针对 `mods/*.jar`）。
- 多 namespace 模组：按 jar 内实际 `assets/<ns>/lang` 分别处理，报告里注明。

### 3.2 机翻路线比较

| 路线 | 代表 | 成本 | 离线能力 | 隐私 | GPL-3.0 兼容 | 质量/风险 |
|---|---|---|---|---|---|---|
| 外部商业 API | **DeepL API**（自备 key）、Google Cloud Translation Basic（约 $20/百万字符，官方价为准）、国内百度/腾讯/有道 | 按字符；DeepL 有免费/试用额度（以官网为准）；100 个 20k 字符模组 ≈ 2M 字符，Google Basic 约 $40 | 无 | 模组 en_us 文本发往第三方；不得发送账户/路径等无关数据 | 仅 HTTP 客户端（自有 GPL 代码）；API 服务条款另算；不引入第三方代码 | 质量好、接入快；国内网络可达性/延迟（DeepL/Google 可能受阻）；需用户自备 key、密钥要 `safeStorage` 保存；成本敏感需缓存与社区优先 |
| 本地模型 | **Ollama（MIT）+ Qwen3 4B/8B（Apache-2.0）** 经 `127.0.0.1:11434`；llama.cpp 等 | 软件/模型免费；需数 GB 内存/显存与下载（4B 约 2–3GB 量化）；耗电/时间 | **完全离线** | 文本不出本机 | Ollama MIT、Qwen3 Apache-2.0，与 GPL-3.0 兼容；独立进程调用，不链接；须在关于页署名 | 质量/稳定性依赖模型与提示词；小模型术语/格式偶发错误，需要占位符校验与回退；硬件门槛 |
| 本地传统 NMT | Argos Translate（MIT）+ OPUS-MT 模型；LibreTranslate（AGPL-3.0，自托管 HTTP） | 免费/轻量；模型几百 MB | 可离线 | 本机 | Argos MIT 可兼容；OPUS-MT 各模型许可需逐一核对（CC-BY 等）；LibreTranslate AGPL：仅独立自托管服务经 HTTP 调用，不打包，需法务确认 | 质量低于 LLM/商业 API；LibreTranslate 公共实例限流/不稳定；NLLB 等 CC-BY-NC 模型与 GPL 生态不兼容，排除 |
| 不机翻 | 仅社区 CFPA + 内置中文 | 0 | 下载缓存后可离线 | 无外发 | 合规 | 未覆盖的模组保持英文（明确状态），不产生幻觉 |

**推荐选择**

- **主路线：外部翻译 API（默认 DeepL，用户自备 key；Provider 接口可扩展 Google/国内厂商）**。理由：社区 CFPA 已覆盖主流 1.20 模组（实测 595 个 namespace），机翻只用于少数未覆盖/新版本 key；外部 API 质量最好、无需用户先下载数 GB 模型；`allowOnlineTranslate` 默认关、无 key 不机翻，避免默认产生费用与隐私外发。
- **可选路线：本机 Ollama + Qwen3（检测到 `localhost:11434` 时可一键切换使用，不内置模型）**。给离线/隐私敏感用户；在设置里标明模型名、显存/速度与质量风险。
- **不作为默认**：把任何 AGPL 服务（LibreTranslate）或 CC-BY-NC 模型（NLLB）打入安装包；公共免费 API（限流/不可靠/隐私不明）。
- **已知风险**：DeepL 在国内可达性与计费变化；密钥安全（用现有 `safeStorage` 加密，仅主进程可用）；第三方服务数据条款；本地模型输出不稳定；机器翻译永不保证 100% 准确，UI 明确标「机翻」并支持仅用社区译文。

### 3.3 机翻护栏（逐条验收对应）

1. **占位符保护**
   - 保护对象：printf（`%s`、`%1$s`、`%d`、`%.2f`、`%%`）、花括号（`{0}`、`{name}`、`{0:...}` 类简单占位）、格式化码（`§a`、`§l`、`§x§R…`、`\n`/`\\` 转义序列）、URL 与颜色标签（如 `<red>` 等短标签）以及词汇表命中词。
   - 实现：用唯一不可译哨兵（如 `\uE0000\uE001`）替换保护片段 → 分批发送 → 校验返回中每个哨兵恰好出现一次且无新增/缺失 → 还原；还原后再做结构断言（占位符序列与原文一致）。
   - 任一校验失败：该条自动回退英文原文（不写入该 key），记录失败原因；可对同条重试一次，仍失败即计入失败数。
2. **术语表一致性**
   - 从每个已处理的「本地 jar en_us ↔ CFPA zh_cn」同 key 对齐对中抽取高频术语（item/block/entity 等 key 优先；同一英文词在社区译文中出现 ≥2 次且译法稳定才入表），与内置基础 Minecraft 术语表合并，存 `dataRoot/modules/mods/i18n/glossary.json`（带版本号）。
   - 翻译前用术语表把英文词替换为同一哨兵（词边界、大小写敏感策略），还原时填入固定中文；缓存键包含 glossary 版本；这样不同模组、不同批次、不同 provider 对同一物品/方块名给出一致中文；未命中词条依赖逐条缓存（相同源文本必得相同译文）。
3. **失败回退**
   - 单条失败/校验不过：省略该 key → 游戏显示原英文（不写半截/空串），该条计入报告 `machineFailures` 并标注；模组状态显示「机翻（x/y，失败 z）」。
   - 整体失败（网络不可达/鉴权失败/额度不足/服务 5xx）：任务以明确 AppError 结束（`MODS.I18N_PROVIDER_UNAVAILABLE / I18N_AUTH_FAILED / I18N_RATE_LIMITED` 等），不切换旧资源包、不把半成品启用；若已有旧资源包保持原样；UI 显示原因与重试。
   - 离线/未允许联网：只输出社区汉化；缺译文模组显示「缺少汉化（未开启联网翻译）」，不是静默失败。
4. **缓存**
   - 键：`sha256(provider|model|srcLang|targetLang|glossaryVersion|promptVersion|sourceText)`；值：校验通过的译文；不缓存失败/被拒绝条目。
   - 存储：`dataRoot/modules/mods/i18n/cache/<provider>.json`（原子写；加载到内存 Map）；跨实例共享；UI 显示缓存条数/命中数与「清除缓存」；相同文本（同一物品在多个模组）直接复用，减少 API 费用与重复翻译。
   - CFPA 资源包缓存：按资产名 + MD5 存 `dataRoot/modules/mods/i18n/cfpa/<asset>.zip`，自动检查开关下最多每 24h 检查一次 MD5（或手动检查更新）；下载失败/离线保留上一次可用包并说明。

### 3.4 交互（模组管理页入口）

- 位置：实例详情 →「模组」页（`ModsPanel kind="mods"`），工具栏新增 **「自动汉化」** 按钮/卡片（资源包/光影页不显示）；点击展开 `ModsI18nPanel`：
  - 顶部：社区汉化包状态（版本/日期/来源链接 CFPA 署名）、开关 **自动检查**（默认开/可关，开时进入页面/启动后检查 CFPA 更新与本实例缺汉化模组）、开关 **允许联网翻译**（默认关；无 Provider key 时置灰并提示配置）、Provider 选择（DeepL / Ollama）、「一键汉化」按钮、任务进度与「取消」；
  - 每模组状态行：名称 + modid + 状态徽标（**已有汉化** / **社区汉化** / **社区+机翻** / **机翻** / **缺少汉化** / **翻译中 x%** / **失败：原因**），显示社区条数/机翻条数/失败条数与是否含机翻；排序/筛选可复用现有搜索筛选或简单过滤；
  - 完成后：显示生成资源包名、「已启用（需重启游戏生效）」或「实例运行中：关闭游戏后再应用」；报告可展开查看机翻 key 列表；提供「恢复原语言/禁用资源包」入口（恢复 options.txt 的 `lang` 与 pack 条目）——避免无法撤销；
  - 取消：`i18nCancel(jobId)` 复用 JobContext abort，已缓存成功条目保留、已生成资源包原子替换/不落半成品；取消后状态恢复，明确显示「已取消」。
- 默认行为定义：
  - **自动检查** 开：打开模组页/启动时检查 CFPA 更新与哪些模组缺中文；只做检查与提示，**不自动发外部翻译请求**（因为 `allowOnlineTranslate` 默认关）。
  - **允许联网翻译** 开：仅允许机翻路线可用；仍需用户点「一键汉化」或显式「一键汉化（含机翻）」。若希望「自动检查 + 允许联网」时自动跑，需要你确认（建议先手动一键，避免意外费用）。

### 3.5 改动范围（汉化，实施时）

| 文件/目录 | 改动 |
|---|---|
| `src/shared/mods.ts` | 新增 `i18nStatus/i18nStart/i18nCancel/i18nSettings/i18nUpdateSettings/i18nClearCache`（方法名可调）与事件 `i18nProgress`（throttle 100ms）、`i18nFinished`；状态/报告/进度/错误 schema |
| `src/main/modules/mods/i18n/`（新） | `lang.ts`（JSON/.lang 读写）、`archive.ts`（jar 内语言与元数据枚举）、`cfpa.ts`（资源包下载/MD5/缓存/namespace 索引）、`guard.ts`（占位符/术语哨兵/校验）、`glossary.ts`、`providers/`（`deepL.ts`、`ollama.ts`、测试用 mock）、`cache.ts`、`pack.ts`（mcmeta/资源包生成/options.txt 原子更新）、`service.ts`（JobRegistry 编排） |
| `src/main/modules/mods/service.ts` / `handlers.ts` / `index.ts` | 挂载 I18n 服务、审批/回调、设置存储、事件转发；更新 `ModsServiceOptions`（测试注入 provider/HTTP/fs） |
| `src/main/modules/download` 之外的密钥存储 | 复用 `safeStorage` 加密保存翻译 Provider key（或放 `modules/mods/i18n/settings`，仅主进程可读） |
| `src/renderer/app/data/backend.ts` | 类型与 IPC 调用 |
| `src/renderer/app/pages/ModsPanel.tsx` + 新 `ModsI18nPanel.tsx` + `styles.css` | 模组页入口、开关、进度/取消、每模组状态、报告/来源署名 |
| `src/main/modules/mods/__tests__/` | 新增 i18n 测试（见 §4） |
| 文档 `docs/07` / README / 第三方许可 | 更新 P0-6 状态（若解决）、数据源署名与许可（CFPA CC BY-NC-SA、Ollama/Qwen Apache/MIT 等） |

---

## 4. 实施顺序与验收计划（确认后）

### 4.1 联机

1. **PoC（离线一键根因，1–2 天）**：按 §2.5 矩阵跑 1.20.1 真机；产出 `docs/16-offline-join-poc.md`（结论 + 日志）；决定 P0/P1/P2。
2. **大厅服务（3–5 天）**：`services/lobby/` + 单测（限流/枚举惩罚/审批/关房 tombstone/过期/并发上限/负载）；本地跑起并压测（autocannon 或自写并发脚本，验证 429 与 `Retry-After`、不 OOM）。
3. **客户端接入（3–4 天）**：`net/lobby.ts` + `shared/net.ts` 方法/错误 + LinkPage 6 位码跨网流程（resolve → 版本预检 → 审批等待 → ticket → 现有 join）；超时/取消/重试；大厅不可用回退 LAN 短码/完整票据。
4. **版本元数据与下载页预选（2 天）**：loaderVersion 扩展（票据/WELCOME/RoomInfo/HELLO）、ticket 兼容旧版单测；router query；DownloadPage 预选与来源横幅；LinkPage 缺版本卡片与跳转。
5. **离线进世界（视 PoC，2–4 天）**：loopback 转发或 LAN 列表入口；若是 P2 认证补丁，先更新 `docs/02` 并加开关/显眼提示/仅离线房间注入/许可声明。
6. **NAT/中继体验（2 天）**：NAT 类型展示、forceRelay、内置候选列表（按 D4）、`ROOM_CLOSED` 语义修正。
7. **E2E 与验收（2 天）**：见 §4.3。

**联机验收命令/口径**
- `npm.cmd run typecheck`、`npm.cmd run test`（net 现有 16 文件 + 新增 lobby/版本/离线测试全过；冻结守护通过）。
- `MCL_REAL_SHORTCODE=1` 真实 LAN 短码回归（现有）。
- `MCL_REAL_TUNNEL=1` 真实 EasyTier 隧道回归（现有）。
- 新增 `MCL_REAL_LOBBY=1`（本地/公网大厅 + 两进程/两设备）：离线账户建房 → 6 位码加入 → 审批 → 进入 LAN 世界；无效码 → `ROOM_NOT_FOUND`；房主关房 → `ROOM_CLOSED`；重复刷新/高频请求 → 429 与提示；缺版本 → 跳下载页预选 1.20.1 + Forge 47.2.0（或实际房主版本）。
- 若需实体第二设备/跨网：沿用 `docs/13` §7 的 GitHub Actions windows runner 或本地双进程 + 手机热点；对称 NAT 场景记录真实结果，未通就明说并验证中继/手动降级。

### 4.2 自动汉化

1. 解析与资源包生成（2–3 天）：JSON/.lang、jar 枚举、CFPA 拉取校验缓存、pack.mcmeta/options.txt 原子写、每模组报告；先不接机翻，完成社区汉化可用产品。
2. 护栏与缓存（2 天）：占位符保护、术语表抽取、校验/回退、逐条缓存单测。
3. Provider（2 天）：DeepL（key 经 `safeStorage`）、Ollama（检测/配置/模型提示）；mock provider；费用/配额/网络错误映射；任务取消。
4. 契约与 UI（2–3 天）：shared schema、IPC、事件、ModsPanel 入口与状态面板、撤销/恢复。
5. 真机验收（2 天）：见下。

**汉化验收命令/口径**
- 单测（新增）：分级策略（内置 zh_cn → 跳过；CFPA 全量→社区；无社区/部分→机翻或标记；离线/无 key 不发请求）、`.lang`/`.json` 读写、占位符全类型（含 `%1$s`、`{0}`、`§a`、`\n`）与模型破坏占位符时的回退、术语表一致性、缓存命中不重复调用/失败不缓存、Provider 失败不启用半成品且给出明确错误、options.txt 合并/回滚（现有其他资源包保留）、pack.mcmeta 映射、任务取消与原子替换。
- 真实模组：在 `E:\MC\.minecraft\versions\1-2\mods`（339 jars，约 160 带 zh_cn）与 `Immersive Fight 4.2.3`（311 jars）上实际扫描；用 CFPA 1-20 包实测社区命中与「已有汉化」跳过；挑一个无 zh_cn 的真实模组用用户提供的 Provider key 或本机 Ollama 实际机翻并启动 1.20.1 验证游戏内文本、占位符（如 `%s`）与回退；若验收时没有可用 key/Ollama，则机翻真机项标注「未验证（缺 Provider）」，只交付 mock 单测与社区汉化实测。
- 真实游戏验证：用真实 1.20.1 实例启动（`E:\MC` 或新建测试实例），确认资源包在游戏里生效、中文文本出现、英文 fallback 不崩、`options.txt` 可恢复；重启/关闭游戏后 options.txt 不被覆盖丢失。
- `npm.cmd run typecheck`、`npm.cmd run test` 全过；`npm.cmd run pack` 后打包版手测。

### 4.3 预估工作量

| 块 | 人日（约） |
|---|---:|
| 联机：离线 PoC + 大厅服务 + 客户端 + 版本预选 + 离线进世界 + NAT/中继 + E2E | 15–22 |
| 汉化：解析/CFPA/资源包 + 护栏/缓存 + Provider + UI + 真机 | 10–13 |
| 合计 | 25–35（不含公网服务器部署/域名费用与法务复核） |

---

## 5. 参考来源（公开资料，2027-01-01 调研时访问）

- EPCL 官网（公开功能页）：<https://epcl.top>（跳转 `http://39.107.39.237/`，页面原文：基于 PCL 深度定制、陶瓦 P2P、6 位房间码、联机大厅请求限流与防刷、房间码无效/对称 NAT FAQ）。
- CFPA 汉化资源包仓库与 Release：<https://github.com/CFPAOrg/Minecraft-Mod-Language-Package>；`autobuild` Release 资产（`Minecraft-Mod-Language-Modpack-1-20.zip` 2,155,904 B；`1.20.md5` 校验一致）；README 授权原文「知识共享署名-非商业性使用-相同方式共享 4.0 国际许可协议（CC BY-NC-SA 4.0）」。
- CFPA I18nUpdateMod3 README（仅行为参考，AGPL-3.0-or-later）：<https://github.com/CFPAOrg/I18nUpdateMod3>。
- Terracotta 公开文档（HTTP API / 许可）：<https://burningtnt.github.io/Terracotta/>、<https://burningtnt.github.io/Terracotta/http-api/>（房间码 `U/XXXX-XXXX-XXXX-XXXX`、加入成功本地 LAN 列表入口、AGPL-3.0-or-later 例外条款）。
- McLanFix（MIT，JVM Agent；仅作为备选，未采用）：<https://github.com/ymkdr/McLanFix>。
- OfflineLAN（GPL-3.0-or-later，Fabric，备选参考）：<https://modrinth.com/mod/offlinelan>。
- PrismLauncher #5654「Invalid Session login when using PrismLauncher via LAN…」：<https://github.com/PrismLauncher/PrismLauncher/issues/5654>。
- DeepL API 计划/计费（以官网为准）：<https://support.deepl.com/hc/en-us/articles/360021200939-DeepL-API-plans>；Google Cloud Translation 价格：<https://cloud.google.com/translate/pricing>。
- Qwen3 开源许可说明：<https://qwenlm.github.io/blog/qwen3/>（Qwen3 系列 Apache-2.0）；Ollama：<https://github.com/ollama/ollama>（MIT）。
- Minecraft Wiki 资源包 `pack_format` 表：<https://minecraft.wiki/w/Pack_format>。

## 6. 附：本次调研中已核对的本机事实

- 当前基线：`d024c99` 之后工作区干净；`npm.cmd run typecheck` exit 0；`npm test` 最近一次 90 passed / 15 skipped 文件、736 passed / 29 skipped 测试（不含后续新改动）。
- CFPA 1.20 包实测：2,155,904 B；MD5 `1e506b024c468b0541f313daed6168c7` = 官方 `1.20.md5`；1,025 个条目，597 个 `assets/<ns>/lang/zh_cn.json`（脚本去重后 595 个 namespace）。
- 本机真实模组规模抽样：`1-2` 339 jars（含 `en_us` 242、疑似内置 `zh_cn` 160）；`Immersive Fight 4.2.3` 311 jars（202 / 118）；`落幕曲` 296、`史前世界 2` 358、`方可梦：炽白真形` 278、`modpack` 233、`远梦之棺` 199、`Duelcraft-Nightwatch` 18（粗略按 jar 尾部 256KB 检索 `lang/zh_cn`，仅用于评估验收样本，不是最终统计）。
- 当前 `net` 仅 `mc.loader` 类型字符串，无 `loaderVersion`；`LinkPage` 对非 Microsoft 账户走 `startGuided()`；`DownloadPage` 无路由 query 预选；`options.txt` 资源包处理逻辑当前只在导出整合包时读取，没有写入/启用资源包的现成实现（需新增）。
- 本机未安装 Ollama（`Get-Command ollama` 无结果），即离线本地模型验收需要先安装或改用外部 API key。

---

**下一步**：请回复确认 §0.2 的 D1–D7（尤其是 D1 大厅部署、D3 审批默认、D4 公共中继、D5 离线补丁红线、D6 机翻译 key）。确认后我按 §4 顺序先做联机 PoC/大厅与自动汉化分级骨架，并在实施中逐项回报实测证据。
