# Lumo × Turn Host：侧边栏关闭后继续推理（实施计划）

> 目标：把「回合执行」从侧边栏文档里搬到一个**常驻、无 UI、不受面板显隐影响**的宿主，
> 面板降级为「视图 + 输入」。关闭侧边栏 / 收窄导致分栏减少，都不中断推理与工具执行。
>
> 用户可选项：`设置 → 执行 → 关闭侧边栏时` = `后台继续（默认）` / `中断回合`（旧行为）。
>
> 状态：**已实施，并通过单测 / 集成 / 真实浏览器 E2E**（2026-12-05）。

## 1. 已定的决策

| 决策 | 选择 | 依据 |
| --- | --- | --- |
| 宿主 | 扩展级 **offscreen document**（与 Linux VM 共用同一个文档） | 实测 ≥16 分钟常驻、不被节流；无 SW 的 30s/6min 生命周期 |
| 特权代理 | **service worker**（`runtime.sendMessage` 短调用，按需唤醒） | SW 拥有全部 chrome.* API；短调用不受 6 分钟限制 |
| 面板 ↔ 宿主 | `chrome.runtime.connect` Port（`lumo:turn`） | 实测 SW 已死时 Port 仍可用；仓库已有 `lumo:vm` 先例 |
| 宿主 ↔ 代理 | `runtime.sendMessage`（无状态请求/响应） | SW 可被回收，长连接会在回收时断；sendMessage 自动唤醒 |
| 工具执行 | **保持单一事实来源**：真实 MCP server 注册在 SW，宿主按「目录 + 调用」代理 | 不复制工具实现、不逐个代理 chrome API |
| storage | 窄桥接（`lib/runtime-storage.ts`），不做全局 polyfill | `chrome.storage` 在 offscreen 中不存在；桥接点只有 2 个读写 helper + session-store |
| 面板状态 | 宿主广播**快照**（带 `seq`），面板不再跑 reducer 的 turn 生命周期 | 重开面板必须能收敛到同一状态 |
| 回退 | 无 offscreen（Firefox / 旧内核）自动使用**内联引擎**（今天的实现） | 行为零变化，测试可继续在 jsdom 跑 |

### 为什么不用另外两条路

- **SW 当宿主**：实测单个消息处理器最长 ~6 分钟即被终止；只能用 ≤30s 心跳续命，而 Chrome 文档明确劝阻
  keepalive 滥用，且 SW 被回收会让 `chrome.debugger` 会话（网络/控制台采集）一并丢失。
- **隐藏标签页当宿主**：能力完整，但会在标签栏/任务栏留下一个可见页面，产品上不可接受。

## 2. 实测证据（Chrome 156，`/tmp/lumo-probe`）

| 项 | 结果 |
| --- | --- |
| SW 空闲 | 29s 后 target 消失 |
| 空闲 Port 保活 | 无效（30s 仍终止） |
| 长处理器保活 | 400s 流在 357s 被切断（≈6 分钟硬顶） |
| 20s 心跳保活 | 424s 存活，停发后 30s 终止（可行但不采用） |
| offscreen 存活 | ≥16 分钟，5s 心跳零漂移，`visibilityState: visible` |
| offscreen API | 只有 `chrome.runtime`（storage/tabs/scripting/debugger/identity/notifications 全无） |
| offscreen 能力 | DOM、IndexedDB、WebAssembly、Worker、OPFS、`fetch` 长流均可用 |
| 面板→offscreen Port | SW 已死时仍可用 |
| offscreen→其它扩展 | `sendMessage`/`connect` 可用（extension provider 直接可用） |
| offscreen 的 `chrome.runtime` | 不是完整面：有 `id`/`getURL`/`sendMessage`/`connect`/事件，**没有 `getManifest()`**；读版本号必须走 `lib/extension-version.ts` |

## 3. 架构

```
侧边栏（可关闭 / 可收窄 / 可多开）
  ChatPanel ── useChatStream（视图 + 命令）── TurnHostClient
        │  Port: lumo:turn（快照 / 命令 / 通知）
        ▼
offscreen document（Turn Host，常驻，与 VM 同文档）
  TurnHost ─ TurnSlot(每 window:panel 一槽) ─ TurnRunner（原样复用）
         ├ lib/ai/ 流循环、压缩、重试、OCR
         ├ MCP registry：外部 MCP / extension provider 原生；内置工具=B craft 代理
         └ lib/runtime-storage（本地 or 桥接）
        │  runtime.sendMessage（短调用）
        ▼
service worker（特权代理）
   storage local/session + onChanged 广播
   内置 MCP server 真实实现（tabs/scripting/debugger/cookies/downloads/history/bookmarks/tabGroups）
   identity.launchWebAuthFlow / notifications.create
   既有 collectors（webRequest、debugger）
```

### 端口协议（`lumo:turn`）

面板 → 宿主（全部带可选 `requestId`，需要返回值的回 `reply`）：

- `attach {windowId, panelId, conversationId, closeBehavior}` → 回 `snapshot`
- `detach {interrupt}`（页面卸载时按 `closePanelBehavior` 决定是否继续；文档关闭时以 Port 断开为准）
- `release` → 回 `queued`（面板离开屏幕：关分栏、或**窗口收窄导致该栏放不下**。停回合 + 销毁宿主槽，会话指针保留）
- `select {conversationId}`（同 id = no-op，保留在跑回合）
- `send {content, provider, model, selectedProviderId, selectedModelId, busySend}`
- `stop` / `abandon` → 回 `queued`
- `retry {provider, model}` / `compact {provider, model}`
- `enqueue {content}` / `dequeue {id}` → 回 `item`
- `regenerate {messageId, provider, model}`
- `forget {conversationId}`（会话被删除/清空）

宿主 → 面板：

- `snapshot {seq, conversationId, isStreaming, isCompacting, isRetrying, retryAttempt, turn, parts, liveUsage, liveMetrics, error, queued}`
- `notice {notice}`（压缩提示，面板侧 `useCompactionNotice` 展示）
- `settled {conversationId}`（面板重读会话）
- `reply {requestId, ok, value}`

### 宿主 ↔ 代理协议（`runtime.sendMessage`，`lumoBridge` 标记）

- `storage:get|set|remove {area, keys|values}`
- `tools:catalog` → `[{info, status, tools}]`
- `tools:invoke {id, serverId, toolName, params, context}` / `tools:cancel {id}`
- `notify:turn-complete {mode, options}`
- `identity:web-auth-flow {url, interactive}`
- SW → 全部上下文广播：`storage:changed {area, changes}`、`tools:changed`

## 4. 改动清单

### 新增

| 文件 | 职责 |
| --- | --- |
| `lib/close-panel.ts` | 关闭策略类型 + 归一化（`'continue' \| 'stop'`） |
| `lib/runtime-storage.ts` | storage 访问唯一入口：原生 `chrome.storage` 或宿主桥接 |
| `lib/turn-host/protocol.ts` | 端口协议、快照类型 |
| `lib/turn-host/slot.ts` | **与上下文无关**的单槽回合生命周期（队列、busy-send、重试、压缩、regenerate） |
| `lib/turn-host/host.ts` | offscreen 侧：Port 服务、槽表、快照合并广播、detach 策略 |
| `lib/turn-host/client.ts` | 面板侧：连接、重连、`seq` 丢弃、命令请求 |
| `lib/turn-host/bridge.ts` | 宿主 → SW 的 RPC 客户端 + 宿主 storage 适配器 |
| `lib/mcp/brokered-server.ts` | `IMcpServer` 代理实现（目录 → AI SDK tool，execute → RPC） |
| `lib/turn-host/service.ts` | SW 侧处理器（storage/tools/identity/notify + 变更广播） |
| `lib/turn-host/ensure.ts` | 幂等创建 offscreen 文档（面板与 VM 共用） |
| `lib/shell/unkernel/local.ts` | VM 在本进程内的执行入口（宿主即 VM 宿主时走这条） |

### 修改

| 文件 | 改动 |
| --- | --- |
| `store/storage.ts` | `readKey/writeKey/bumpConversationsRevision` 走 `runtime-storage` |
| `lib/mcp/session-store.ts` | `sessionArea()` → `runtime-storage`（含 `onChanged`） |
| `lib/mcp/webmcp-server.ts` | session 读取与 `onChanged` → 同一入口 |
| `lib/mcp/oauth/flow.ts` | 无 `chrome.identity` 时经代理 |
| `lib/turn-notifier.ts` | 无 `chrome.notifications` 时经代理（后台创建，关闭面板也能收到） |
| `lib/mcp/index.ts` | 代理模式注册 `BrokeredMcpServer`；`setupMcpStorageSync` 用统一 onChanged |
| `store/useChatStream.ts` | 拆为「会话列表 + 引擎客户端」；返回接口不变（`handleStop` 等改为 async） |
| `components/chat/ChatPanel.tsx` | `handleStop()/handleNewChat()/...` 改 await；无其他 UI 改动 |
| `store/storage-schema.ts`、`types` | `uiSettings.closePanelBehavior` + 默认值 + 归一化 |
| `entrypoints/options/ExecutionSettings.tsx` | 新增「关闭侧边栏时」下拉 |
| `i18n/locales/*.json` | 新增 3 个 key（55 个 locale） |
| `entrypoints/background.ts` | 注册 `service.ts` 处理器 |
| `entrypoints/offscreen/main.ts` | `startTurnHost()` |
| `lib/shell/runtime/unkernel-client.ts` | 复用 `ensureOffscreen`；宿主内调用走 `local.ts` |
| `lib/shell/unkernel/host.ts` | 拆出 `ExecSink`，支持进程内执行 |

## 5. 关键语义

1. **关闭面板**：Port 断开 → 宿主按 `closeBehavior` 处理（`continue` 保留，`stop` 中断）。
   加 300ms 宽限，避免 React StrictMode 二次挂载误杀。
2. **收窄侧边栏**：只是 React 子树卸载（同文档）→ 面板主动 `detach`，按同一策略处理。
   注意：分栏被收窄销毁的槽位同样按 `closeBehavior` 处理（延续今天「收窄即停」的语义可选项）。
3. **重开面板**：`attach` 回放当前快照；`select` 相同 id 不中断；已落库的部分消息与在跑回合同 id 去重。
4. **多窗口/多分栏**：槽 key = `windowId:panelId`，各槽独立回合，语义与今天一致。
5. **会话由宿主读取**：`send/retry/compact/regenerate` 都在宿主侧从 IndexedDB 重新读取会话，
   避免面板与宿主副本不一致。
6. **通知**：回合结束由宿主经代理创建通知；点击仍由 background 聚焦窗口。
7. **工具上下文**：`{active:true, currentWindow:true}` 改为按槽 `windowId` 解析；
   工具调用携带 `conversationId`。
8. **webmcp 工具变化**：SW 广播 `tools:changed` → 宿主重取目录并重注册。

## 6. 验证（已执行）

- 单元：`close-panel` 归一化、`runtime-storage`（原生/桥接）、协议编解码、`TurnSlot`
  的 send/queue/stop/regenerate/retry/compact、快照 `seq` 丢包、去重。
- 集成（jsdom，假 Port 对）：attach→send→close→继续→重开收敛；detach 两种策略；多槽并发。
- 浏览器 E2E（`scripts/e2e/turn-host.mjs`，沿用 `Extensions.loadUnpacked` + `fake-model.mjs`）：
  1. 发送后关闭 sidepanel target，回合继续并最终落库；
  2. 关闭期间执行一次内置工具（`browser_tabs`）与 `sh`；
  3. 重开面板看到完整回复；
  4. 完成通知已创建；
  5. `closePanelBehavior=stop` 时关闭即中断；
  6. 10 分钟长回合无断点。
- 回归：`npm run compile`、`npm test`、`npm run i18n:check`、`npm run test:unkernel`。

## 7. 工具栏徽标（后台任务计数）

**设置项**：`设置 → 执行 → 工具栏徽标`（`uiSettings.runningBadge`）

| 值 | 行为 |
| --- | --- |
| `background`（默认） | 只统计**用户看不到**的回合（面板已关闭 / 不可见）；面板可见时不显示 |
| `always` | 统计所有运行中的回合 |
| `never` | 不显示 |

**计数规则**：`(isStreaming || isCompacting) && (mode==='always' || !panelVisible)`，跨窗口求和（徽标全局唯一），`>9` 显示 `9+`。

**数据流**：`TurnSlot.publish → TurnHost.syncBadge() → 桥 badge:set → SW applyBadge()`。
`chrome.action` 只存在于 SW（offscreen 无），宿主只负责算数；宿主的徽标策略缓存在内存，`uiSettings` 变更经桥的 `storage:changed` 刷新。

**视觉/文案**：背景 `#2563eb`（主题主色）、文字白色（`setBadgeTextColor`，缺失时浏览器自选）；有任务时 tooltip 用 manifest 文案 `actionRunningTitle`（`chrome.i18n` 同步可用），清零恢复 `actionTitle`。

**失效兜底**：`runtime.onStartup` / `onInstalled` 与宿主 `pagehide` 都会清零（徽标在 SW 被回收后仍持久，已实测）。

## 8. 工具调用卡死的排查与修复

### 现场结论（真实浏览器分层实测）

| 层次 | 测量 | 结论 |
| --- | --- | --- |
| 宿主 → SW 桥（storage/catalog/invoke，含并发） | 1–13 ms | **协议与并发没问题** |
| 一个工具卡住时，另一个工具 | 2 ms 返回 | **SW 不会被单个工具阻塞**（"多窗口"不是协议级死锁） |
| `page_evaluate` 执行永不 resolve 的 Promise | 一直 `执行中`；Stop 后 2.4s 结束 | 真凶是**工具本身没有上限**，Stop 现在能立即解除 |
| `sh` 的锁 | `withKeyLock('sh:<conversationId>')` | 同一会话的脚本串行：**一个卡住，后续「继续」全部排队**，看起来像死锁 |

### 根因

1. **工具调用没有可靠上限**：`chrome.debugger.sendCommand`、页面类工具（`page_evaluate` 的 `awaitPromise`）、WebMCP 页面工具都可能永不返回；工具不读 `abortSignal` 就谁也停不下来。宿主原先把超时设成 10 分钟，等于"永远卡住"。
2. **取消可能丢失**：`tools:cancel` 若在 `initMcpRegistry()` 之前到达，调用还未登记，取消被静默丢弃。
3. **串行放大器**：`sh` 按会话加锁（保护 VFS 的读改写），卡住的脚本会让同一会话的后续调用全部排队。
4. **桥接层每次调用泄漏一个 60s 定时器**（超时后未清理），长会话里持续堆积。

### 修复

| 位置 | 修复 |
| --- | --- |
| SW `invokeTool` | 端到端**截止时间 120s**（工具自己声明了更长 budget 则尊重，如 WebMCP ≤10min）；`Promise.race` 让 `tools:cancel` 对**不读 signal 的工具**也立即生效；取消句柄在**任何 await 之前**登记 |
| 宿主 `invokeBrokeredTool` | 等待 = 工具 budget + 20s 宽限；失败/超时时**补发 cancel**（去重）；记录 `start/done/fail` 轨迹 |
| 宿主 `send()` | 超时定时器在 `finally` 清除，不再泄漏 |
| 可观测 | `__lumoTurnHost.debugBrokerTrace()`：最近 40 条工具调用（含耗时与失败原因），offscreen 里的卡住可被直接读出 |
| 取消链路 | 实测 `page_evaluate(new Promise(()=>{}))` → Stop → `fail ... aborted`（2.4s）→ 会话锁释放，回合标记 interrupted |

### 验证

- 新增 `tests/turn-host-service.test.ts`（截止时间 / 取消 / 尊重工具自带 budget / 快工具不受影响）与 `tests/turn-host-bridge.test.ts`（worker 失联时宿主放弃并补发 cancel / 取消立刻生效 / 不留定时器）。
- `npm test` 2382 passed；`npm run build` 通过。
- 真机复测：桥接 1–13ms；并发工具 2ms；卡死工具 Stop 后 2.4s 解除。

## 9. 实施结果

### 与原计划的差异（更小的改动面）

| 原计划 | 实际 | 原因 |
| --- | --- | --- |
| 拆 `host.ts` 的 `ExecSink` 支持进程内执行 | `lib/shell/unkernel/local.ts` 用**回环 Port**驱动现有 `handleMessage` | 零复制：队列、输出溢出、附件、abort 全部沿用；只替换传输 |
| `lib/turn-host/engine.ts` 两个引擎各写一套 | `TurnSlot` 一个类 + 两个薄封装（host / inline） | busy-send、队列、重试逻辑只写一次 |
| 宿主通过工具目录注册代理 | 同左，且补充 `aiName`（WebMCP 扁平名） | 保持模型可见工具名与历史记录不变 |
| 面板 `attach` 直接可用 | `useConversations.isReady` 后才 attach | 未恢复会话时 attach `null` 会被当成「切到新会话」而中止回合 |
| 会话创建后再广播 | **先落库、后广播** | 面板收到 id 会回读记录，早于写入会读不到 |
| 快照跟随 | 只跟随**非空** `conversationId` | `null` 会让视图清空并与下一次 attach 形成回环 |

### 关键实现细节

- **快照合并**：32ms 尾沿刷新，`seq` 单调；客户端只应用更新的快照，重连即收敛。
- **detach 宽限**：Port 断开后 300ms 才判定「面板关闭」，避免 StrictMode / 快速重开误杀。
- **卸载不 dispose**：`useChatStream` 卸载只 `detach`，不销毁客户端（否则 StrictMode 二次挂载后再也连不上宿主）。
- **通知可见性**：宿主自己永远 `visible`，因此 `'away'` 模式改由面板上报的可见性决定。
- **工具上下文**：三处 `currentWindow` 改为 `lastFocusedWindow`（SW 无窗口概念）。
- **诊断**：`__lumoTurnHost.debugState() / debugLog()`（offscreen 无 UI，只能显式暴露）。

### 验证记录

- `npm run compile`、`npm test`（2347 passed）、`npm run i18n:check`、`npm run build` 全绿。
- 新增单测：`tests/turn-slot.test.ts`、`tests/turn-host.test.ts`（真实 Port 协议 + 双面板 + 关闭/重开/中断）、`tests/close-panel-behavior.test.ts`。
- 改造：`tests/interrupted-reply.test.tsx` 按新策略一分为二（continue 不中断 / stop 中断）。
- 徽标单测：`tests/turn-badge.test.ts`（策略/格式化/绘制 + 缺失 API 兜底）；宿主集成断言 `badge:set` 只在"有后台回合"时推送。
- 浏览器 E2E `scripts/e2e/turn-host.mjs`（4 个场景，全部通过）：
  1. 内置工具 `browser_tabs` 经 SW 代理执行并回填模型；
  2. 关闭面板后回合继续，重开面板回放同一流；
  3. 后台完成后写入完整回复并创建完成通知；
  4. `closePanelBehavior: 'stop'` 关闭即中断且落库为 interrupted；
  5. `sh`（just-bash）在 offscreen 宿主内执行成功；
  6. 关闭面板后徽标为 `1`、tooltip 正确替换；重开面板徽标清空；`stop` 策略下徽标保持为空；设置页渲染出 "Background Only" 默认值。
- 既有 E2E `scripts/e2e/unkernel-turn.mjs` 仍通过：unkernel 走进程内路径、just-bash 回退、共享文件库一致。

## 10. 插话（steer）后消息缺失/错序/状态跳变的根因与修复

真机复现（假模型每步 4s、两次工具调用）：发送第一条 → 流式中插话 → 旧实现下
t+0..4s 只看到助手气泡在变，插话消息**始终没有出现**；t+5s（回合落库）才突然插入
"关闭的分段 + 插话消息"，并且原本在底部的流式气泡被挪到它们之后。三处根因：

1. **边界只做了持久化，没有通知视图。** `steerSegment` 用 `saveDraft` 写，
   不 bump revision、不发 `conversation-saved`；随后的 `open(closed)` 因会话 id
   未变而走 `adoptConversation` 的静默分支。视图要等到下一次**权威写入**（settle）
   才能从存储里读回这些消息 —— 这就是"插话不回显"。
2. **用一次异步读回去替代边界结果，必然和段落重置竞速。** `turn/steer` 同步清空
   `parts`，而视图里的 `persisted` 仍是边界前的**中间检查点**（同 id、`interrupted`）。
   于是读者先看到旧检查点，再被换成关闭副本：内容、`interrupted` 状态双双跳变，
   视觉上就是"执行过程变了"。
3. **顺序由两个来源拼接。** 流式气泡按"追加在末尾"渲染，存储副本按"记录顺序"渲染；
   边界后两者错位，助手内容就跑到用户消息上方。

修复（数据随状态转移，不在视图里猜测）：

- `closeSteeredSegment` 返回 `{ conversation, tail }`，`tail` = 关闭的分段 + 用户消息；
  分段带上该步的 `usage`（关闭消息不该丢掉 token 计数）。
- `TurnRunner.dispatch({ type: 'turn/steer', turn, tail })`；`TurnSlot` 把 `tail`
  累积进 `snapshot.appended`（按 id 幂等，切会话/新回合清空）。
- 视图侧 `mergeTranscript(persisted, streaming, appended)` 是唯一合并点：
  `appended` 先按 id 就地替换（仅替换 `interrupted` 的旧检查点，已投影的存档副本优先），
  再渲染流式分段。排队中的消息**不**参与合并——它属于队列条（见 §12）。
- 真机验证：边界落地时关闭分段**就地**替换流式分段，续写追加在最后；无重复、无跳动。

> 注：本文记录的是当时的一次迭代；"排队消息是否进聊天记录"的最终结论见 §12。

## 11. 插话时界面闪动的根因与修复

**现象**：插话发送后，用户消息出现，随后界面上原有的内容消失、片刻后又重新出现。

三处独立的"视图先清空、数据后到"竞态，全部按"同一份数据只在一个地方决定"修掉：

1. **顺序错位（跳跃式闪动）**：`mergeTranscript` 把"排队消息"排在**流式气泡之前**。
   但队列是在循环越过当前分段时才投递的，线序是 `…, assistant(seg), user(delivered), …`。
   于是边界落地瞬间，助手气泡"跳过"用户消息 → 看起来像内容重排/闪动。
   修复：排队消息一律排在流式气泡**之后**，边界后不再有任何位移。
2. **发送回显依赖异步读回**：消息的可见性原本只看 `queued`（边界即清空）和存储副本
   （写后异步读）。二者之间有空窗，慢盘/大记录下肉眼可见。
   修复：面板自己持有 `sentMessages`（发送即显示，记录里出现同 id 才退休），队列清空
   不再影响它；撤回、停止（回到输入框）、切会话/新对话都会同步收尾。
3. **回合结束的交接空窗**：`turn/settled` 同步清空 `parts`，而存档要等一次 IndexedDB
   读回，期间气泡消失再出现。修复：`holdUnpersistedReply` 继续渲染最后一条实时消息，
   直到记录里出现同 id；并用槽的 `conversationId` 作护栏，`+`/切会话绝不继承上一条回复。

顺带修掉一个被该工作放大的问题：**`release` 之后又被 attach 复活槽位**。关闭分栏时
`release` 已在宿主删除 binding，但关闭动作本身会更新面板状态、重跑 attach effect
（`currentConversation.id` 变化），于是同一 slot id 上又建了一个空槽 —— E2E
"closing a column left its slot in the host" 因此失败。修复：两个引擎都加 `released`
闩锁，`attach`/`detach`/`setVisible` 在释放后全部短路。

验证：16ms 采样的 DOM 时间线（边界/drain 两种模型）显示用户消息位置全程不变、无空帧；
`npm test` 2407 passed；`scripts/e2e/turn-host.mjs` 全场景 ok；`scripts/e2e/unkernel-turn.mjs` ok。

## 12. 排队消息的展示位置（两次返工后的最终形态）

真正的语义只有一条：**没被投递的消息属于输入框，投递之后才属于聊天记录。**

1. **排队中 = 输入框上方的队列条。** 只有 `queuedInputs` 一处显示。此前我把它渲染进
   聊天记录（为了回显），结果同一条消息两处可见（"又显示到界面上了"），而且让"排队中"
   看起来像"已发送"（"怎么直接发送出去了"）。
2. **投递 = 一次快照内完成交接。** `pullQueuedInputs` 改为**窥视**：循环构建 prompt 时
   条目不消失；真正的出队与聊天行插入由 `turn/steer` 一次发布完成
   （动作携带 `tail` 与 `delivered: id`，`TurnSlot.apply` 同时写 `appended` 和裁剪队列）。
   之前先 `takeQueue()` 再注入，中间隔着一次 IndexedDB 写入，消息会短暂"两边都没有"。
3. **已发送 = 立即成为聊天行，且与状态重置同一次发布。** `turn/start` 动作自带
   `appended: [outgoing]` 与 `delivered: id`：`TurnSlot.apply` 清空上一回合的追加行、
   写入这条消息、并从队列裁掉它，然后**只 publish 一次**。存档副本随后按 id 覆盖；
   drain（回合先结束、排队消息单独成轮）因此也没有空窗；`abandon()` 清空 `appended`，
   所以 `+`/切会话不会继承旧行。
4. **撤回仍在队列条上**（点行即撤回并回到草稿），聊天记录里不再有"未投递的行"，
   `handleDeleteMessage` 的排队分支随之删除。

**真机验证（每条 16/50ms 采样）**
- 边界路径：排队中 `strip=1 && 聊天行=0`；t+3.9s 同一帧 `strip=0 && 聊天行=1`，
  顺序为 `[first, 关闭分段, QUEUED-MARKER, FINAL-DONE]`，无空帧、无重复。
- drain 路径：排队中 `strip=1 && 聊天行=0`；t+2.5s 同一帧交换；随后新回合回复追加在下方。
- `scripts/e2e/turn-host.mjs` 全场景 ok（含 `+` 空白不继承旧行）。

## 13. 结构梳理（2026-12-06）

在功能修复完成后做了一次全树审计，按"一个模块一个职责"落地了四处结构性改动：

| 改动 | 之前 | 之后 |
|---|---|---|
| 宿主存储外置 | `store/turn/host.ts` 614 行，含写入规则（权威/仅持久化、revision、窗口指针） | `host-storage.ts`（`save`/`saveDraft`/`load`/`remember`）+ `host.ts` 605 行只做端口/槽表/命令 |
| VM 宿主拆分 | `lib/shell/unkernel/host.ts` 538 行（协议+执行+网关+会话+空闲） | `host` 100 / `exec` 264 / `session` 212 / `surface-gateway` 115 / `log` 10 |
| 输入框拆分 | `components/chat/ChatInput.tsx` 1033 行 | 850 行 + `QueuedMessages`（队列条）、`AttachmentPreviews`（草稿附件）、`ComposerFooter`（发送/停止/上下文环） |
| Slot 效果类型化 | 动作上散落 `appended`/`delivered`，含义只在注释里 | `SlotEffects` / `SlotTransition`：明确"reducer 忽略、slot 消费"的边界 |

同一轮清掉的其它问题：

- 命名漂移：`steered` → `appended`（快照字段/动作/合并参数/组件 prop），因为它同时承载外发消息与投递消息。
- 一次转移两次 publish：`sendTurn` 的 `turn/start` 现在自带 `appended`/`delivered`，一次快照完成"重置 + 追加行 + 出队"。
- 分层反向依赖：`lib/use-suggestion-menu.ts` 曾从 `components/ui/suggestion-popup` 取类型；`SuggestionItem` 下沉到 lib，组件改为 re-export。现在 `lib/` 不再 import `components/`。
- 死代码/过期注释：5 处未用局部、指向已删除 prop 的 JSDoc、`conversation-saved` 的旧描述、README 模块表缺项。

刻意保留（并说明原因）：

- `SlotPorts` 的两处装配没有抽公共工厂：两者的 `publish`/`save` 语义（合并快照 vs 直发、是否回写投影副本）本就不同，抽工厂只会多一层间接。
- `compare` 类的 UI 容器（`SplitView`、`ChatPanel`）仍偏大，但它们的膨胀来自布局组合而非职责混杂，拆组件会引入跨组件状态传递。


## 14. 多栏折叠的最终形态（2026-12-06）

曾做过一版"宽度不够时把多出的栏折叠成 tab"，并在 `ChatHeader` 的模型选择器左侧放了
消息图标分段控件。方案落地后仍不满意，最终**整体回退**，并明确了一条产品规则：

> 只有"关闭整个侧边栏"允许回合在后台继续（`closePanelBehavior`）。
> 关闭分栏、切换会话、**窗口收窄导致某栏放不下**，一律中断。

实现要点：

| 关注点 | 做法 | 理由 |
|---|---|---|
| 布局 | 放不下的栏直接 `unmount`，不留 tab | 没有 tab 就没有"隐藏但仍在跑"的容器，规则不可能被违反 |
| 中断时机 | `useChatStream` 的**卸载清理**里 `engine.release()` | 子组件的 cleanup 先于父组件 effect 执行，父层再调 handle 已经晚了（ref 已被置空、Port 已 detach） |
| 与"关闭侧边栏"区分 | `pagehide`/`beforeunload` 置 `unloading` 标记；有标记时按 `closePanelBehavior` detach，无标记视为"离开布局"直接 release | 只有真正的文档卸载才应该尊重用户策略 |
| 会话恢复 | `release` 不删槽的会话指针 | 窗口变宽后面板重新挂载即回到原会话，未完成的回复存为 `interrupted` |
| 排队消息 | 卸载时 `useComposerDraft.append()` 把队列合并进该槽草稿并立即 flush | 队列属于用户；面板消失时队列没有别的去处，不能静默丢 |
| Split 按钮 | `allowedPanels > order.length` 才显示 | 新栏若放不下会被立刻中断，"点了没反应"比隐藏按钮更糟；也符合"视口不足即隐藏"的设计法则 |
| 徽标语义 | `panelVisible` 只等于文档可见性 | 不再存在"挂着但不可见"的面板，`isActiveTab` 链路随之删除 |

删除的代码：`components/chat/PanelTabs.tsx`、`lib/chat-tabs.ts`、`store/useConversationTitles.ts`、
`sidebar.tabs`（55 个 locale）、`ChatPanel.isActiveTab` / `useChatStream({isActive})`。

回归覆盖：`tests/turn-teardown.test.tsx`（卸载即停、pagehide 按策略）、
`tests/interrupted-reply.test.tsx`（两条路径的持久化结果）、
`tests/composer-draft-hook.test.tsx`（队列并入草稿）、
`tests/split-view-layout.test.tsx`（收窄卸载、变宽恢复）、`scripts/e2e/turn-host.mjs` 场景 5。

## 15. 「离开时」通知的范围（2026-12-06）

`turnNotification: 'away'` 原来的唯一判据是面板文档的 `document.visibilityState`：窗口失焦、
最小化、文档被遮挡。回合搬进 offscreen 宿主之后这条判据不成立了——宿主文档永远可见，而真正
被用户看见的那份文档**可能已经关闭**。

结论：**关闭侧边栏 = 离开**。理由不是"顺手合并"：一个在面板关闭后才结束的回合，正是用户
唯一无法看见结果的情形，`away` 存在的意义就是它。

实现上本来就成立（`TurnHost.releaseSlot` 会把槽标成不可见，`isPanelVisible()` 随之返回
`false`），但有一条窄缝：Port 断开后要等 `DISCONNECT_GRACE_MS = 300` 才走 `releaseSlot`，
在这 300ms 内结束的回合会被判成"仍在看"而漏掉通知。修法是**把"可见性"和"破坏性决定"拆开**：

| 事件 | 立即发生 | 延后发生 |
|---|---|---|
| Port 断开 | `slot.setPanelVisible(false)`（用户从此刻起确实看不见了） | 300ms 后按 `closePanelBehavior` 决定 stop / continue |

StrictMode 的重挂载会把标记重新置回 `true`，所以延后决定照旧安全。

配套：
- `lib/turn-notification.ts` 的 `'away'` 文档改为"面板不在屏幕上（含已关闭）"，并说明 offscreen
  宿主为什么必须读槽上的 `panelVisible` 而不能读自己的可见性。
- 设置项描述（en/en-GB/AU/US、zh-CN、zh-TW）补一句「"离开时"包含侧边栏已关闭、任务仍在后台
  完成的回复」——选项名保持不变，避免 `w-40` 的选择器换行。
- 顺带清掉 6 个 locale 的 `closePanelDesc` 里残留的"与旧版本一致"措辞（de/es/fr/ja/ko/ru）。

回归覆盖：`tests/turn-host.test.ts`「reports a disconnected panel as invisible before the grace
window ends」（去掉修复即失败），`scripts/e2e/turn-host.mjs` 场景 1b（`away` + 关闭面板 →
必须收到通知）。
