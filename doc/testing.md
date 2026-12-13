# 测试体系

## 命令

| 命令 | 作用 |
|---|---|
| `npm test` | 全量单测（vitest，255 文件量级，本机约 40s；CI 按文件分三片并行） |
| `npm run test:watch` | 监听模式 |
| `npm run test:unkernel` | Linux 后端集成套件（需要 WASM JSPI，见 `doc/shell-unkernel.md`） |
| `npm run check:code` | 仓库级守卫：复杂度、死导出、设计契约、测试预算 |
| `npm run check:design` | 只跑设计契约（源码形状规则） |
| `npm run check:tests` | 只跑测试预算棘轮 |
| `npm run i18n:check` | 语言包 + 手册完整性 |
| `npm run compile` | `tsc --noEmit`（含测试文件） |

## 四类检查，各归其位

判断一段检查写在哪里，只有一个问题：**它需要执行代码吗？**

1. **执行代码才成立的行为** → `tests/*.test.ts(x)`。
2. **仓库文本的属性**（某个文件里不允许出现某个模式）→ `scripts/check-*.mjs`，
   由 CI 的 `gates` job 直接调用（`check:deps` / `check:code`）。测试里只留**便宜**的包装
   （`tests/architecture.test.ts`、`tests/i18n-contract.test.ts`，各约 0.2–0.4s）；
   昂贵的包装已删除（`check:code` 的四个脚本，约 3s）——同一事实每 push 验两次
   是重复门禁，只会把仓库属性检查的成本混进单元测试。
3. **语言包/手册的完整性** → `scripts/i18n/check.mjs`、`docs-check.mjs`，
   由 `npm run i18n:check` 门禁（同样是 CI 的一步）。手册按 **内容版本**（`DocsBundle.version`）
   分组校验：每组只和同一版本的参照包比对，因为一次重写不可能让 55 种语言同一天切换。
   版本落后的语言在手册页顶部显示提示，而不是静默回退英文。
4. **规模与成本** → `scripts/check-tests.mjs` 棘轮，基线在 `scripts/test-budget.json`。

一个用例的保留判据（不满足就不要写）：

- **可失败性**：存在一个"有人真会写出来"的缺陷使它变红。断言 `DEFAULT_X === 'x'`
  不满足——只有同时改两处才红。
- **不可替代性**：同一缺陷不能已被别的用例或脚本捕获。重复实现
  `scripts/*.mjs` 已覆盖的规则属于此类。
- **契约性**：破坏的是用户可见行为或文档化不变量，不是源码文本。
- **成本合理**：装配成本低于它捕获的缺陷价值。

## 测试替身

`tests/helpers/` 是所有替身与夹具的唯一来源，不要在测试文件里重写：

| 模块 | 提供 |
|---|---|
| `helpers/mocks.ts` | `i18nMock({labels, language})`、`storageWatchMock()`、`fakeChromeStorage()`、`installChrome({stored, extra})` |
| `helpers/fixtures.ts` | `loadFixture(html)`、`providerWithModel()`、`providerConfig()`、`modelConfig()`、`conversationRecord()`、`uiSettings()` |
| `helpers/turn-host-harness.ts` | `FakePort`、`installHostChrome()`、`storageData`、`bridgeCalls`、`badgeCounts()` |
| `helpers/dom-setup.ts` | jsdom 缺口的全局补丁（`ResizeObserver`、指针捕获、`scrollTo`） |
| `helpers/mock-mcp-oauth-server.ts` | 内存 OAuth 授权服务器 |
| `helpers/jspi.ts`、`png.ts`、`image-context.ts` | 夹具与编码工具 |

`vi.mock` 的工厂会被提升，无法闭包引用 import，因此统一这样取用：

```ts
vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());
```

需要跨用例变化的值放 `vi.hoisted`，作为参数传进去。

## 分层与保真

同一规则只在**最高保真**的一层断言一次：

- 纯函数/映射 → 单测（便宜、精确）。
- 组件交互、焦点、aria 归属、拖拽几何、时序 → jsdom 组件测试。
- 端到端管线（消息 → handler → 抽取/快照/ref）→ `page-golden` 这类集成测试，
  用固定夹具而不是 `toMatchSnapshot`。
- 真实后端 → `scripts/e2e/*.mjs`。

源码形状规则（"不能出现 `h-screen`"、"聊天面板不能直接 import tooltip"）不在此列，
归 `scripts/check-design.mjs`：它们是仓库属性，不是行为。

## 语言与断言风格

- `t` 回显 key，断言直接针对 key，避免复制文案。
- 只断言 `must-not-break` 的事实，不断言内部调用顺序。
- 需要睡眠的地方写明为什么：固定 `sleep` 是 Suite 里最容易失效的写法，
  能用 `vi.waitFor` / 端口往返就优先用（`check-tests.mjs` 对固定 sleep 计数只减不增）。

## 已知边界

- `vitest.config.ts` 的 `setupFiles` 只在存在 DOM 时打补丁；组件测试用
  `@vitest-environment jsdom` 文档块按文件开启。
- `code-health` 与 `design-contract` 两个 gate 会分别启动子进程跑脚本，
  单次约 2–4s，是套件中最慢的两项（可接受的固定成本）。
- 棘轮基线（`scripts/test-budget.json`、`scripts/code-health-baseline.json`、
  `scripts/dead-exports-baseline.json`）只在削减时下调；上调必须走对应的 `--update`
  并出现在 diff 里。
