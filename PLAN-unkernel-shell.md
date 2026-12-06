# Lumo × unkernel：实验性 Linux shell 实施计划

> 目标：在**不删除、不改变 just-bash 默认行为**的前提下，新增一个平行的 `unkernel` 后端，
> 由 `设置 → 执行 → 实验性 → 内核实现` 的下拉切换（默认 `just-bash`）。两条后端共享同一个 `sh` 工具名、schema 与返回结构。
>
> 状态：**已实施并通过集成/差分/浏览器冒烟测试**（2026-12-04）。

## 已定的决策

| 决策 | 选择 |
| --- | --- |
| VM 宿主 | 扩展级唯一 **offscreen document**，内核跑在其内部 worker（`transport: messages`） |
| 共享 | 所有窗口/侧边栏/多开 chat panel 共享同一个 Linux 实例 |
| 网络 | guest **完全不启用网络**；`curl`/`wget`/`node`/`mcp` 走宿主 `fetch` / 现有 JS 实现；包管理器与直连客户端在 PATH 和绝对路径均被拦截 |
| 发行版 | **Alpine 3.24 + GNU 叠加**：以 unkernel 的 4 MB `alpine.erofs` 为基底，`apk --root` 交叉安装 bash/coreutils/grep/sed/findutils/diffutils/gawk/jq/ripgrep（43.0MB → **9.5MB**，见 §「换到 Alpine」） |
| 文件系统 | 现有 IndexedDB 文件库挂载到 `/home/lumo`；`/tmp` bind 到库的 `tmp/` |
| 命令 | 镜像原生 + host command（mcp/node/yq/zip/curl/wget/file/column/tree/html-to-markdown）+ `/opt/tools/jq` 静态二进制 |
| 并发 | v1 **全局串行 exec**（归属/缓存/会话标签确定）；并发留到 v2 |
| 回退 | 选择 just-bash / 平台不支持（无 offscreen 或 JSPI）时，完全走 just-bash |

## 里程碑

### M1 骨架与下拉 ✅
- [x] `lib/shell/engine.ts`：`ShellEngine`、能力检测（`chrome.offscreen` + JSPI）、设置解析
- [x] `UISettings.shellEngine`（默认 `'just-bash'`；迁移旧 `unkernelShell: true`）+ 归一化 + 类型
- [x] 透传：`store/turn/runner.ts` → `lib/ai.ts` → `lib/shell/tool.ts`
- [x] `descriptor.ts` / `prompt.ts` 两套文案；fingerprint 区分引擎（`shell1:<engine>`）
- [x] 设置页实验组下拉（`just-bash` / `unkernel`；仅编程式工具开启且平台支持时显示）
- [x] i18n：55 个 locale 补 key，`i18n:check` 通过

### M2 资源与启动 ✅
- [x] `scripts/vendor-unkernel.mjs` + pins：wasm、web 产物（`_chunks`→`chunks`）、基础镜像、许可证
- [x] `scripts/vendor/unkernel-image.mjs`：`apk --root` 交叉安装 + 裁剪 + zstd 重打包（`kwroot`）；`scripts/vendor/asset-io.mjs` 共用下载/校验/erofs 调用
- [x] `UNKERNEL-COMMAND-POLICY.md`：just-bash 81 命令逐项覆盖、包清单与理由、镜像组装方法、残余风险
- [x] `public/unkernel/`（gitignore；`vendor:unkernel:check` 校验 SHA-256）
- [x] `entrypoints/offscreen/`（WXT 页面）+ manifest `offscreen`/`unlimitedStorage`
- [x] `boot.ts`：OPFS 镜像 → `blob:` URL → worker → 挂载 → `/tmp` bind → `BASH_ENV`
- [x] `vfs-adapter.ts`：`LumoFileSystem` ↔ unkernel `Fs`（含虚拟节点隐藏、空目录 rename、目录 st_size）

### M3 执行 ✅
- [x] `protocol.ts` + `host.ts`：端口协议、全局串行、脚本落盘、`setsid` 进程组、超时/中止、清理、输出截断/溢出
- [x] 缓存一致性：`files:changed` 标脏 + 宿主命令写后 `drop_caches=3` + 每次执行前按需失效
- [x] `unkernel-client.ts`：side panel RPC、offscreen 创建/重连、owner 工具回调、冻结的 tool surface
- [x] 失败/生命周期：启动失败信息、offscreen 被关闭后重建、空闲 10 分钟回收、健康检查（ping）

### M4 能力对齐 ✅
- [x] `context-bridge.ts`：`HostCommandContext` → `ResolvedCommandContext`（复用现有命令）
- [x] 复用 `createNodeCommand` / `runMcpCli` / `createYqCommand` / zip；`defineCommand` 改为无 just-bash 运行时依赖
- [x] 新写 `curl`、`wget`、`file`、`column`、`tree`、`html-to-markdown`、`strings`；`rg`/`jq` 走 `/opt/tools` 静态二进制；包管理器/网络客户端拦截（PATH host command + 绝对路径 stub + `dpkg` 仅查询）
- [x] `/opt/tools`：jq 静态二进制；PATH 顺序 `/opt/tools:/run/kw/bin:...`
- [x] unkernel 下不注册 just-bash 兼容 shim；Node 的 `process.arch`/`os.homedir()` 反映 guest（arm64 / `/home/lumo`）

### M5 产品化 ✅
- [x] README / PRIVACY / 许可证随包（`public/unkernel/LICENSE*`、`THIRD-PARTY.md`）
- [x] 设置页描述（手册页留待后续，避免 55 份 docs locale 的机械改动）
- [ ] ChatDebug 面板展示引擎/启动耗时（可选，未做）

### M6 测试与验收 ✅（一项为平台级冒烟）
- [x] 适配器单测（无 VM）：`tests/unkernel-vfs-adapter.test.ts`
- [x] host command 单测（fake HostCommandContext）：`tests/unkernel-commands.test.ts`
- [x] 集成测试（Node 24 + 真实 unkernel + 真实 LumoFileSystem）：`tests/shell-unkernel.test.ts`
- [x] 差分测试（just-bash vs unkernel，格式差异 allowlist；含 just-bash 已知 bug 修复断言）
- [x] 设置页测试更新；`npx tsc --noEmit`、`npm test`、`npm run i18n:check`、`npm run build`
- [x] 真实 Chrome 冒烟：加载构建产物 → `offscreen.html?selftest=1` → `ok:selftest aarch64 jq-1.7.1`
- [x] 产品端口 E2E：`npm run e2e:unkernel` → `port-ok / aarch64 / jq-1.7.1`，第二次 exec 读 `/proc/uptime`
- [x] 平台级 E2E（独立探针）：offscreen 单例、两个页面共享同一 instance、关窗后继续、空闲存活、fetch/OPFS
- [x] 产品级端口 E2E：`scripts/e2e/unkernel-host.mjs`（真实扩展页 → 真实 offscreen → 真实 `lumo:vm` 端口 → 两次 exec）
- [x] **真实 AI turn E2E**：`scripts/e2e/unkernel-turn.mjs` + `fake-model.mjs`（下拉 unkernel / just-bash / unkernel、Linux turn 的 `aarch64`/`jq-1.7.1`、just-bash turn 的 `x86_64`/`jq-1.7.1-lumo`、共享库文件、客户端 `executeUnkernel` 全链路）
- [x] 多窗口共享：两个扩展页并发端口 exec，guest uptime 连续（41.84 → 42.25），均成功
- [x] 网络/安装策略：`apt-get`（PATH 与 `/usr/bin/apt-get`）、`npm`、`ssh`、`dpkg -i` 均立即失败；`dpkg -l` 可用；`/usr/bin/curl` 走宿主封装

## 验证结果（本机）

| 项 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过 |
| `npm test`（Node 22） | 209 文件通过；unkernel 集成套件按设计 skip |
| `LUMO_UNKERNEL_TEST=1` + Node 24 | 11 个集成/差分用例通过 |
| 差分语料 | 47 条中仅 `uniq`/`wc` 的列宽差异（已 allowlist），其余逐字节一致；`subshell` 的绝对路径按设计不同 |
| 构建 | `public/unkernel` 约 27 MB（镜像 9.5 MB）；扩展包约 52 MB；含 `offscreen.html`、`unkernel/*`、权限正确 |
| 真实 Chrome 自检 | `ok:selftest aarch64 jq-1.7.1 data.txt`（生产 boot/OPFS/worker/mount/tools 路径） |
| 产品端口 E2E | `port-ok / aarch64 / jq-1.7.1`；同一 offscreen host 连续两次 exec |
| 真实 AI turn E2E | 下拉 unkernel / just-bash / unkernel 持久化；Linux turn `aarch64 / jq-1.7.1`；fallback turn `x86_64 / jq-1.7.1-lumo`；`from-turn.txt` 在共享库中 |
| 多窗口 | 两个扩展页并发 exec，guest uptime 连续，串行 872ms |
| 网络/安装策略 | `apt-get`/`npm`/`ssh`/`dpkg -i` 立即失败（PATH + 绝对路径）；`dpkg -l` 与 `/usr/bin/curl` 正常 |
| 启动/执行 | 集成环境 boot ~0.1–0.3s；exec 往返 ~3ms；256 MiB guest |
| 进程治理 | 脚本结束/中止后 `sleep` 残留 0；超时返回 124 |

## 已知限制（按设计）
- guest 无网络、无包管理器；`python3`/`sqlite3`/`xan` 与 just-bash 现状一致地不提供。
- 文件库不支持符号链接/硬链接；`/` 不是文件库（`$HOME` 是）。
- v1 全局串行；一个窗口的长脚本会让另一个窗口排队。
- 依赖 JSPI：Chrome/Edge 137+；Firefox/Safari 未达标时下拉隐藏并继续使用 just-bash。
- 下拉仅在编程式工具开启时出现（`sh` 本身只存在于该模式）；关闭编程式工具不会重置已选引擎。
- 镜像 9.5 MB（根文件系统约 20 MB）；Alpine 的 musl 与 glibc 在 locale/错误文本上的差异未完全覆盖，见 `UNKERNEL-COMMAND-POLICY.md`。

## 回归修复（2026-12-05）：切换到 just-bash 后刷新又变回 unkernel

**现象**：`设置 → 执行 → 内核实现` 选 `just-bash`，当下生效，刷新设置页后选择器又显示 `unkernel`。

**根因**：迁移旧布尔位时写成了

```ts
shellEngine: raw.shellEngine === 'unkernel' || raw.unkernelShell === true ? 'unkernel' : 'just-bash'
```

而 `uiSettings.normalize` 是 `{ ...raw, ... }`，所以遗留的 `unkernelShell: true` **不会消失**：每次保存都把它写回去，读取时它又是 OR 的第一分支，显式选择的 `just-bash` 永远输。任何曾经开过实验的安装都会永久卡在 unkernel。

**修复**（`store/storage-schema.ts`）：

- 显式 `shellEngine`（`'unkernel' | 'just-bash'`）**优先**；旧布尔位只在字段缺失时作为迁移兜底；
- normalize 时把 `unkernelShell` 解构掉，不再写回存储（第一次保存即清理）。

**验证**：`tests/shell-engine.test.ts` 覆盖"显式值 + 遗留位"、遗留位迁移、字段剔除，以及"写入后重读（模拟刷新）仍为 just-bash"；真机复现同样场景后刷新保持 `just-bash`，且 `sh` 输出 `x86_64 / jq-1.7.1-lumo`（just-bash 而非 VM）。

## 回归修复（2026-12-06）：VM 内 `mcp call` 永久挂起

**现象**：`sh` 走 unkernel 时，`mcp list` 正常（~1s），但任何 `mcp call <server>.<tool>`
（builtin / WebMCP / HTTP 都一样）卡在 `Running`，只能 Stop；同一命令在 just-bash 下毫秒返回。

**根因**：宿主化后，回合跑在 offscreen 文档里，`sh` 与 VM 同进程，于是走
`executeUnkernelLocally` 的**内存 loopback Port**。真实 Port 由 `startVmHost` 注册
`port.onMessage → handleMessage`，而 loopback 只把 `exec` 直接交给 `handleMessage`，
**没有建立 client → host 方向的分发**。于是：

- `tool-call` 能发出（host → client 方向正常）；
- 客户端 `answerToolCall` 里 `gateway.invoke` **成功**并 `port.deliver(tool-result)`；
- 但 `tool-result` 没有任何监听者，`pending` 永远不 settle → 工具调用永久等待。

`mcp list` 只读执行开始时冻结的 surface，从不过端口，所以"看起来健康"——这也是它长期
被误判为 WebMCP 专属问题的原因。Stop 看似有效，是因为 `local.ts` 在外层自己 settle 了
shell Promise，而内层 `pending` 条目被泄漏。

**修复**（`lib/shell/unkernel/local.ts` / `host.ts`）：

- loopback 注册与真实 Port 相同的 `port.onMessage → handleMessage`，并且 `exec` 也改为
  `port.deliver(...)` 投递（不再特例直调），client→host 四个消息（`exec`/`abort`/`ping`/
  `tool-result`）走同一条路径；
- `callOwner` 收敛为单次结算：settle 时同时清 `pending` 与 abort 监听，避免泄漏与二次结算；
- 新增 `tests/unkernel-local-port.test.ts`：断言 `tool-result`（成功与失败两种）确实回到
  host；去掉修复后该测试超时失败（已验证红→绿）。

**真机验证**（unkernel，同一页面注册 `echo_page`）：

| 命令 | 修复前 | 修复后 |
|---|---|---|
| `mcp list` | 1.0s ✔ | 1.0s ✔ |
| `mcp call browser.browser_tabs '{}'` | 永久 Running | 1.0s，exit 0 |
| `mcp call webmcp:tab….echo_page '{"text":"hi"}'` | 永久 Running | `PAGE-ECHO:{"text":"hi"}`，exit 0 |

## 模块划分（2026-12-06 重构后）

`lib/shell/unkernel/host.ts` 曾是一个 538 行的"什么都做"的模块（端口协议 + 执行生命周期 +
工具网关 + 内核会话 + 空闲回收）。按职责拆成五个单责模块，行为逐字保留：

| 模块 | 职责 |
|---|---|
| `host.ts`（100 行） | `lumo:vm` 端口、客户端消息分发（exec/abort/ping/tool-result）、空闲检查；`handleMessage` 对内存端口（`local.ts`）复用 |
| `exec.ts`（264 行） | 一次执行：看门狗/中止闩锁、boot 预算、输出截断与 `tmp/` 落盘、错误码与 VM 重置 |
| `session.ts`（212 行） | 唯一的 VM 会话：内核/挂载/当前执行/串行队列、boot/重置/空闲停、端口登记、命令快照 |
| `surface-gateway.ts`（115 行） | 工具调用过端口：`callOwner`、`SurfaceGateway`、`tool-result` 结算 |
| `log.ts`（10 行） | 统一的 `[lumo:vm]` 输出 |

依赖方向：`host → exec → session`、`exec → surface-gateway`，无环；`local.ts` 只依赖 `host`
的两个登记函数与 `handleMessage`（保持原导出名）。验证：`unkernel-turn` E2E（aarch64 / 共享
文件库 / just-bash 回退）通过，`unkernel-local-port` 单测通过。


## 换到 Alpine（2026-12-06）：从「裁剪 Debian」改为「组装 Alpine」

**动机**：Debian 镜像裁到 41 MB 之后，剩下的都是启动与 coreutils 的硬依赖（`libcrypto`
4.5 MB、`iproute2`、PAM/login），边际收益极低；而 unkernel 自己的默认发行版是 Alpine，
其官方镜像 3.9 MB 且已带 `kw-init`/`user`/`kwroot` 布局。

**做法**：以 `alpine.erofs` 为基底，`apk --root` 交叉安装 bash、GNU coreutils、grep、sed、
findutils、diffutils、gawk、jq、ripgrep（`--no-scripts`，签名用 pin 的 `alpine-keys`），
删除 bash 的 loadable builtins/文档/openssl 模块，`mkfs.erofs` 重打包。DEB 裁剪脚本
删除，`vendor-unkernel.mjs` 改为调用 `vendor/unkernel-image.mjs`；jq/rg 不再 vendored，
也不再挂 `/opt/tools`（`PATH` 回到发行版默认）。见 `UNKERNEL-COMMAND-POLICY.md`。

**实测**（真实内核启动 + 47 条差分语料 + 29 条 GNU 选项探针）：

| | 旧 Debian | Alpine 纯 busybox | **Alpine + GNU** |
| --- | ---: | ---: | ---: |
| 镜像 | 42.97 MB | 4.89 MB | **9.53 MB** |
| 差分 | 0 | 0 | 0 |
| GNU 探针 | 29/29 | 22/29 | 29/29 |

纯 busybox 版本的 7 条差距里，`split --numeric-suffixes` 是**静默**失败，这类问题在模型
写的脚本里最难定位，所以没有选它。

**踩到的两个坑**：

1. **busybox `setsid` 没有 `-w`**：`runner.ts` 原来用 `setsid -w bash <script>`（util-linux
   语义）拿退出码，在 Alpine 上每条脚本都返回 1，集成测试 13 条全红。带 `-w` 的
   util-linux 版本在 6.2 MB 的 `util-linux-misc` 里，不值得；改为
   `setsid bash <script> & wait $!`（busybox `setsid` 是 exec 不是 fork，`$!` 即脚本 pid）。
2. **集成测试在 CI 里一直是 skip**：`WebAssembly.Suspending` 需要
   `--experimental-wasm-jspi`，而 vitest 的 fork 子进程不继承父进程的 CLI 参数，所以
   `test:unkernel` 在 CI 上永远是 13 skipped。新增 `vitest.unkernel.config.ts` 给 fork
   传该参数，CI 的这一步现在会真正启动内核。

**验证**：`tests/shell-unkernel.test.ts` 13/13（含差分语料、包策略、进程组与超时），
`npm test` 2405 通过，`vitest.unkernel.config.ts` 下真实内核启动 ~0.1 s。
