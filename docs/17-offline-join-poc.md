# 17 · 离线账户「一键直连」PoC（D5=A：仅 PoC，不落地认证补丁/P0/P1/P2）

> 状态：**静态核对与复现方案完成；真实双客户端矩阵未执行（缺 `.e2e` 1.20.1 资产与可交互桌面）**。本文件不改变任何产品行为，`LinkPage` 仍对离线/Authlib 账户走「启动游戏 + 多人菜单引导」，不发起 `--quickPlayMultiplayer` 直连。

## 1. 目标与红线

- 目标：确认离线账户能否在不修改游戏、不绕过服务端/会话验证的前提下「一键进入房主的 LAN 世界」，并判断值得走哪条路线。
- 红线（`docs/01`、`docs/02` MC-05~09、D5=A）：
  - 不默认采用任何 authlib 补丁 / 伪造会话 / 绕过正版验证。
  - P2（McLanFix 类 JVM Agent）必须另行书面豁免；**本轮不评估引入，不写任何 Agent/注入代码**。
  - 不改用户现有实例；PoC 用独立测试实例与临时 `gameDir`。

## 2. 已有事实（代码与既有真机证据）

| 事实 | 证据 |
|---|---|
| 离线成员用 `--quickPlayMultiplayer` / 直接连接房主 LAN 端点，客户端报「登录失败：无效会话」 | `docs/08-p0-6-lan-e2e.md:50-57`（t64 真机记录） |
| 同一离线成员从原版「多人游戏 → 局域网世界列表」进入成功；房主日志 `Failed to verify username but will let them in anyway!` → `logged in with entity id` | `docs/08-p0-6-lan-e2e.md:22-46` |
| 当前 UI 对非 Microsoft 账户不调用一键直连：`LinkPage.enterWorld()` 中 `if (!premium) void startGuided()`；Authlib 账户同样被 `kind === 'microsoft'` 排除 | `src/renderer/app/pages/LinkPage.tsx`（`enterWorld`） |
| 1.20+ 版本的 `--server/--port` 被翻译为 `--quickPlayMultiplayer host:port`，并设置 `features.is_quick_play_multiplayer=true`；不支持 quickPlay 的版本回退普通启动 | `src/main/core/launch/args.ts:289-292, 362-375, 470-478` |
| `RoomService.enterWorld()` / `joinLanWorld()` 把解析后的 `joinTarget` 作为 `server` 传给启动器；成员的目标地址来自票据/隧道转发 | `src/main/modules/net/room.ts`（`enterWorld`、`resolveJoinTarget`） |
| `docs/08` 结论 | 失败点在原版客户端对离线账户的会话校验，不是 ticket/日志发现/端口问题；原版 LAN 列表路径可用 |

## 3. PoC 矩阵（待真实环境执行）

| # | 场景 | 观察点 | 判定 |
|---|---|---|---|
| 1 | 离线房主 LAN 世界 + 离线成员 `--quickPlayMultiplayer <房主LAN IP>:<端口>` | 成员日志/截图：无效会话；房主日志是否收到登录 | 复现已知 FAIL |
| 2 | 同 #1，成员改连 `127.0.0.1:<本机TCP转发端口>` → 转发到房主 LAN/隧道端点，仍用 `--quickPlayMultiplayer` | 是否绕过客户端会话校验（重点：游戏按 ServerData 类型还是按目标地址决定是否 `joinServer`） | 若 PASS → 合规 P0；若 FAIL → 排除回环转发 |
| 3 | 同 #1 走原版 LAN 列表（已由 `docs/08` 验证 PASS） | 对比 `ServerData.Type.LAN` 与 quickPlay 路径 | 作为对照 |
| 4 | 启动到多人游戏列表 + 启动器本地广播 LAN 条目（Terracotta 式，不改游戏） | 条目是否出现、双击是否进入 | P1：多一次点击，非严格一键 |
| 5 | Authlib（皮肤站）账户 `--quickPlayMultiplayer` | 皮肤站会话是否被原生客户端接受 | 决定 `LinkPage.enterWorld` 是否对 Authlib 放行 |

### 3.1 为什么本轮未执行

- `real-lan.test.ts` 依赖 `.e2e/t61-fresh/mc`（1.20.1-lan 世界存档）、`.e2e/t64/win.ps1`（窗口截图/点击）等验收资产（`src/main/modules/net/__tests__/real-lan.test.ts:23-28`）；当前仓库与本机均不存在 `.e2e` 目录。
- 真实矩阵需要可交互的 Windows 桌面会话打开两个 Minecraft 窗口并操作「对局域网开放」/聊天栏/服务器列表；当前会话无 `.e2e` 世界与 `win.ps1`，不能伪造结果。
- `E:\MC\.minecraft\versions\1.20.1` 是用户现有实例（无 `instance.json`），按红线不直接在上面启动/创建世界。

### 3.2 复现步骤（具备资产后）

1. 准备独立 mcRoot：复制 1.20.1 版本 JSON、客户端 jar、libraries/assets（或引用现有资产目录的只读副本），创建 `versions/1.20.1-lan` 与 `saves/t64lan` 世界；版本 JSON `arguments.game` 追加 `--quickPlaySingleplayer t64lan`（同 `docs/08`）。
2. 房主：`LaunchOrchestrator` 以离线账户 `T64Host` 启动，`Esc → Open to LAN → Start LAN World`；`RoomService` 从 `logs/game/1.20.1-lan/*.log` 解析端口（现有 `startWorldPoll`）。
3. 成员 #1：离线 `T64Member`，通过 `LaunchOrchestrator.start({ server: { host, port } })` 生成 `--quickPlayMultiplayer`，收集成员/房主日志。
4. 成员 #2：在启动器侧（PoC 脚本，非产品代码）用 `net.createServer` 监听 `127.0.0.1:0`，把连接双向转发到房主端点；`server.host=127.0.0.1`、`server.port=<localPort>` 再启动成员，重复采集日志；转发器仅监听回环、随 PoC 结束关闭。
5. 成员 #3：不传 `--server`，正常启动到多人菜单，走 LAN 列表进入（对照组）。
6. 记录：成员 `latest.log` 是否出现 `无效会话`/`joined`；房主日志是否出现 `logged in with entity id`；窗口截图。结果回填本文件与 `docs/evidence/`（如有）。

## 4. 代码路径分析（为结果预设判断）

- **启动参数**：`quickPlayMultiplayer` 的值是 `host:port` 字符串（`args.ts:291`）；`supportsQuickPlay()` 根据版本 JSON 的 `--quickPlay*` 参数或 MC 版本 ≥1.20 决定是否启用；`features.is_quick_play_multiplayer` 会参与版本 JSON 的 rules 过滤。成员要改变目标地址，只需在 `RoomService` 的 `joinTarget` 上做文章，无需改 `args.ts`。
- **「无效会话」位置**：现有真机证据表明它出现在原版客户端登录多人服务器的会话校验阶段（离线账户没有 Mojang 会话票据）；房主端 LAN 集成服务器对离线客户端是宽松放行（`Failed to verify username but will let them in anyway!` 仍能 `logged in`）。
- **回环转发的关键未知**：原版客户端对 `--quickPlayMultiplayer`（无论目标是公网 IP 还是 `127.0.0.1`）是否与 LAN 列表条目走同一会话校验分支。若客户端按「用户主动直连的服务器」统一校验会话，则 P0 回环转发无效；若客户端仅对 `ServerData.Type.LAN` 跳过、对 quickPlay 目标仍校验，则任何回环地址都救不了，P0 被否决。这正是矩阵 #2 要回答的问题，**本轮未验证，不能下结论**。
- **P1（LAN 列表 + 本地广播）**：不改游戏、不伪造会话，只是把「启动到多人菜单 + 启动器广播房间条目」做成受支持模式（Terracotta 公开行为）；成员需要多点击一次 LAN 列表条目，不是严格一键。需要 main 侧新增启动模式与广播实现，超出本轮 PoC。
- **P2（McLanFix 类 Agent）**：关闭 `joinServer/hasJoinedServer` 会话校验，属于绕过验证红线；且要房主与访客都装、可能影响同实例访问公开服务器。按 D5=A 本轮不做，未来若坚持需用户书面豁免并单独安全评审。
- **Authlib 账户**：`LinkPage` 目前按 `kind === 'microsoft'` 判断 `premium`；若矩阵 #5 证明皮肤站会话能通过原生 multiplay 校验，可在 PoC 之后单独评估把 `enterWorld` 对 Authlib 放行（不在本轮改动）。

## 5. 结论与建议（待矩阵 #2/#5 后定稿）

1. 在矩阵 #2 有结果前，**不实施 P0 回环转发产品代码**，也不改 `LinkPage.enterWorld` 对 Authlib 的判断；离线/Authlib 继续使用已有的「启动游戏 + 多人菜单/LAN 列表」引导（合规且已验证可用）。
2. 若 #2 PASS：按 `docs/15 §2.5` P0 方案在 `RoomService` 内实现仅回环、房间存活期的 TCP 转发，并补单测/回归（不改游戏文件、不伪造会话）。
3. 若 #2 FAIL：离线「严格一键」不可在合规前提下实现，只能维持 P1 引导（多一次 LAN 列表点击），或要求 Microsoft 正版/Authlib 有效会话；P2 需书面豁免后再议。
4. 未验证项（明确）：矩阵 #1–#5 全部**未验证（缺 `.e2e` 1.20.1-lan 资产、`win.ps1` 与可交互桌面）**；Authlib 真机会话**未验证（缺可用的 Authlib 皮肤站账户与测试服务器）**。
