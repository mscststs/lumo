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
| 发行版 | **Debian 13（GNU userland + bash）**，构建时下载、校验并裁剪（77.8MB → 43.0MB） |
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
- [x] `scripts/vendor-unkernel.mjs` + pins：wasm、web 产物（`_chunks`→`chunks`）、Debian 镜像、jq/rg、许可证；`--trim` 裁剪镜像
- [x] `scripts/trim-unkernel-image.mjs`：解包、依赖感知删包、zstd 重打包（`kwroot`）
- [x] `UNKERNEL-COMMAND-POLICY.md`：just-bash 81 命令逐项覆盖、Debian 命令分类、移除清单与残余风险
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
| 差分语料 | 48 条中仅 `uniq`/`wc` 的列宽差异（已 allowlist），其余逐字节一致；`subshell` 的绝对路径按设计不同 |
| 构建 | 裁剪后 `public/unkernel` 约 65 MB；扩展包约 92 MB；含 `offscreen.html`、`unkernel/*`、权限正确 |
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
- 镜像已从 77.8MB 裁剪到 43.0MB（根文件系统 216→119MB）；`iproute2`、`passwd` 等进一步候选见 `UNKERNEL-COMMAND-POLICY.md`。
