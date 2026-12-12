---
name: test-design
description: 本仓库测试设计与断言的唯一规范：什么算有效测试、哪些断言是无效的（Change Detector / Overspecified / Fragile / Tautology / Vacuous / Duplicate Gate / Testing the Framework）、允许的例外白名单、以及新增或修改 tests/ 下任何测试文件前必须通过的自查清单。Triggers on "写测试", "加测试", "改测试", "测试文件", "tests/", "断言", "vitest", "这个测试有必要吗", "冗余测试", "无效测试", "test smell", "coverage", "check:tests".
---

# 测试设计规范（Test Design）

> 适用仓库：本仓库 `lumo`。适用于 `tests/**/*.test.ts(x)` 的**新增、修改、review、删除**，以及 §7 里被 `scripts/check-tests.mjs` 计数的写法。

## 0. 一句话判据

**一条测试只有在「改动行为」时才会失败、且它的期望值不来自被测代码自身，才是有效测试。**

先在纸上回答这句话，再决定要不要写这个文件。回答不了，就不要写。

## 1. 只有两类测试是合法的

### T1 — 逻辑契约（Logic / Contract）

判定逻辑的分支与参数空间，不关心实现怎么达到。

- 等价类与边界值：`undefined | null | '' | 非数字 | 越界 | 哨兵值`
- 分支对偶：`on → 有` 与 `off → 无` 必须在**同一处**构成对照
- 状态迁移：`idle → streaming → interrupted → done` 的非法迁移被拒
- 数据结构不变量：唯一性、有序性、往返（round-trip）
- 解析/归一化：畸形输入的降级路径

### T2 — 边界防御（Boundary / Robustness）

系统与**外部**的接缝：输入来自用户、页面、模型、浏览器 API、其他扩展、网络。

- 不可信输入：坏 YAML、缺字段、非 http URL、超长/超限、注入
- 依赖失败注入：fetch 抛错、storage 抛错、语言包 404、OCR 设置读失败
- 环境降级：无 `navigator.storage`、无 `chrome.storage.session`、jsdom 无布局
- 错误传播：抛出的错误类型、错误消息里的字段名、错误不会吞掉邻居
- 超时 / 重试 / 中断

**不属于 T1、也不属于 T2 的测试，一律按 §3 处理。**

## 2. 有效性的三个理论判据

| 判据 | 含义 | 用法 |
|---|---|---|
| **Oracle Independence**（Weyuker 1982；Davis & Weyuker 1981） | 期望值不能由被测代码推导 | 抄字面量、镜像输入、调用同一个函数算期望 → 不是预言，是自我确认 |
| **Mutation Adequacy**（DeMillo, Lipton & Sayward 1978） | 存在只改实现、不改行为的变异体杀不死 → 该断言无价值 | 把 `combobox` 改成 `Switch`、把 `pt-1` 改成 `pt-0` 后测试仍绿 ⇒ 这个断言该删 |
| **Vacuity**（Beer et al., CAV'97 / STTT 2001） | 断言恒真 = 前提不可满足 | `expect(getByX()).toBeTruthy()` 永远为真，是空真 |

## 3. 禁止清单（Test Smells）

每一行都对应本仓库已删除的真实写法。**默认禁止，除非命中 §4 白名单。**

| 专名 | 症状 | 本项目实例（已删） | 处方 |
|---|---|---|---|
| **Change Detector Test**（Feathers） | 代码一改就红、行为没变也红 | 有人在「分组测试」里加一条：该行是 combobox 不是 Switch，防止改回 Switch | 删。形态由代码与 review 决定，不由测试锁定 |
| **Overspecified / Fragile Test**（Meszaros；Fowler；Freeman & Pryce） | 断言 Tailwind 类名、`style.*`、DOM 父子结构、`tagName` | `expect(className).toContain('touch-none')`、`toContain('bg-destructive')`、`toContain('md:inline')`、`paddingInlineStart === '16px'` | 删。样式是代码事实；要护行为就断言行为 |
| **Testing the Framework** | 测 Radix / lucide / i18next / 浏览器自身 | 「closes on Escape」被写了两遍、「tooltip 立即交棒」、「dialog 有 dialog 语义」 | 删。只测本项目写的代码 |
| **Source-text Assertion**（Obscure Test） | `readFileSync` 读 `entrypoints/**` 或 `lib/**` 比对函数名/调用顺序 | 断言 `main.tsx` 含 `bootstrapPage()`、`runner.ts` 含 `startMcpRuntime()` | 删。见 §4.3 的唯一例外 |
| **Tautology / Transcription** | 断言字面量来源就是被测常量 | `expect(DEFAULT_BUSY_SEND).toBe('steer')`、`expect(DEFAULT_MAX_STEPS).toBe(STEPS_NEVER)` | 删。`normalize*(undefined) === DEFAULT` 已覆盖默认值语义 |
| **Data Mirror** | 期望值 = 输入数据（列表渲染自己的列表） | 遍历 `QUICK_ACTIONS` 断言「每个都有标题」，而 `scripts/i18n/check.mjs` 已校验 | 期望从**独立来源**推导（`Derived Value`）或删 |
| **Duplicate Gate** | 重复已有脚本/CI 闸门 | 三条 `it.each(LOCALES)` 复述 `i18n:check`；`typeof lookup(bundle,key)==='string'` 复述类型系统 | 删。除非脚本看不见该路径（运行时拼 key 的场景可留） |
| **Vacuous Assertion** | 在**会抛错**的查询外包一层真值断言 | `expect(screen.getByText(x)).toBeTruthy()`（140 处已清理） | 直接写 `screen.getByText(x);`；`waitFor` 内写 `waitFor(() => screen.getByText(x))` |
| **Overspecified Interaction** | 对回调断言**整对象**或内部调用序列 | `toHaveBeenCalledWith({ ...DEFAULT_SETTINGS, flag: false })` | `expect.objectContaining({...})`，只锁本次改动的字段 |
| **Duplicate Test** | 同一事实两个粒度都测，且一方是另一方超集 | 「两次快照 ref 稳定」同时出现在单元与管线测试 | 保留更接近用户路径的那条 |
| **Coverage-only Test** | 有 `it`、无有效断言，只为行覆盖 | 渲染后只断言「出现了」 | 改造成 T1/T2，或删 |

### 3.1 不允许的辅助手法

- `readFileSync` 读源码（`check-tests.mjs` 已计数）
- 手写 `react-i18next` / `chrome` stub（用 `tests/helpers/mocks.ts`、`tests/helpers/` 现有夹具）
- `await new Promise(r => setTimeout(r, 500))` 固定睡眠（用 `waitFor` / `findBy*`）
- 用样式类名当选择器（`querySelector('.bg-primary')`、`className.includes('border-input')`）——需要语义就补 `role` / `aria-*` 到组件里，**这是产品改进，不是测试技巧**

## 4. 白名单：看起来像禁用项，其实有效

### 4.1 条件渲染的对照断言
「开启 → 存在；关闭 → 不存在」是 T1 的分支对偶，不是形态断言。必须成对出现在同一条用例里。

### 4.2 a11y 契约
`role`、`aria-label`、`aria-expanded`、`<time datetime>` 是**对外契约**（辅助技术是消费者），归 T1。

### 4.3 构建产物的文本断言
只有这三种「文件即产品、且无类型系统保护」的输入才允许正则/字符串断言：

1. `public/theme-preload.js`（逐字拷贝到构建，不参与类型检查）
2. `assets/globals.css`（防 FOUC 的主题回退）
3. `i18n/locales/*.json`、`entrypoints/options/docs/locales/*.json`（内容即产品）

且断言对象必须是**跨文件一致性不变量**（如 `MIRROR_KEY` 必须与 preload 里的键同名、每个暗色调色板必须覆盖全部 token），不是「这个文件里有这一行」。

### 4.4 数据表不变量
`id` 唯一、父菜单 id 不冲突、按尺寸降序、`autoSend` 必须有 prompt —— 这是业务不变量，改数据会红、改实现不会红，属 T1。

### 4.5 安全与安全策略
「转换工具集必须没有 `execute`」这类断言即使读的是代码形状，也保留：它是安全契约，不是风格。

## 5. 本仓库写法规范

```ts
// ✅ 存在性：查询本身就是断言
screen.getByText('options.ui.sendKey');

// ✅ 等待：抛错即重试
await waitFor(() => screen.getByRole('dialog'));

// ✅ 条件分支：一条用例覆盖 on/off 两侧
render(<Page />);
await screen.findByRole('combobox', { name: 'x' });
cleanup();
settings.flag = false;
render(<Page />);
expect(screen.queryByRole('combobox', { name: 'x' })).toBeNull();

// ✅ 期望从独立来源推导
for (const article of getDocsBundle('en').articles) { /* … */ }

// ✅ 只锁本次改动的字段
expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: 'Docs' }));

// ✅ 断言带上下文
expect(missing, `${name} is missing tokens`).toEqual([]);
```

- 一条用例一个契约；多组数据用 `it.each` 表驱动，不要复制粘贴
- 文件命名 `<模块或行为>.test.ts(x)`；新文件 ≤ 260 行（`NEW_FILE_CEILING`）
- 四段式：准备夹具 / 触发 / 断言 / 清理（`afterEach(cleanup)`）
- 不 mock 内部模块来断言调用顺序；只 mock 真正的外部接缝（`fetch`、`chrome.*`、文件系统）

## 6. 写测试前的自查（缺一不可）

1. 这条断言在**哪个行为**改变时会失败？说出具体行为。
2. 期望值从哪里来？是被测代码自己算的吗？（是 → 停）
3. 如果我改一个 Tailwind 类 / 调换 DOM 结构 / 改内部函数名，它会红吗？（会 → 停）
4. 它测的是本项目的代码，还是 Radix / i18next / 浏览器？（后者 → 停）
5. 同样的事实是否已有别的用例覆盖？谁更接近用户路径？
6. 它覆盖的是 T1 的某个分支/边界，还是 T2 的某个外部失效？都不是 → 停。
7. 属 §4 白名单吗？属哪一条？

## 7. 门禁与度量

- `npm run check:tests`：总量棘轮（行数 / 用例数 / 文件数只降不升），并统计手写 i18n mock、手写 chrome stub、读源码、固定睡眠
- `npm run check:code`：上述 + 复杂度 / 无用导出 / 设计契约
- 可选、按需：`npx stryker run --mutate "lib/**/*.ts"`。**变异分数 ≈ 0 的用例就是可删清单**，这是判据 §2 的工程化形态

## 8. 参考

- A. van Deursen, L. Moonen, A. van den Bergh, G. Kok. *Refactoring Test Code.* XP/Agile Universe, 2001.（test smell 的学术起点）
- G. Meszaros. *xUnit Test Patterns: Refactoring Test Code.* Addison-Wesley, 2007.（Fragile / Obscure / Eager / Assertion Roulette 等编目与处方）
- E. J. Weyuker. *On Testing Non-Testable Programs.* The Computer Journal, 1982.；M. Davis & E. J. Weyuker. *Pseudo-oracles for Non-Testable Programs.* ACM CSC, 1981.（oracle problem）
- R. A. DeMillo, R. J. Lipton, F. G. Sayward. *Hints on Test Data Selection.* IEEE Computer, 1978.（变异充分性）
- M. Fowler. *Mocks Aren't Stubs.* 2007.；S. Freeman & N. Pryce. *Growing Object-Oriented Software, Guided by Tests.* 2009.（overspecified）
- L. Inozemtseva, R. Holmes. *Coverage Is Not Strongly Correlated with Test Suite Effectiveness.* ICSE, 2014.
- K. Claessen, J. Hughes. *QuickCheck.* ICFP, 2000.（不变量优于样例）
- M. J. Harrold, R. Gupta, M. L. Soffa. *A Methodology for Controlling the Size of a Test Suite.* TOSEM, 1993.（冗余测试与套件约简）
- I. Beer, S. Ben-David, C. Eisner, Y. Rodeh. *Efficient Detection of Vacuity in Temporal Model Checking.* CAV'97 / STTT 2001.
