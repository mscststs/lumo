---
name: plain-language
description: 识别并改写“AI 味”文案的完整方法：为什么模型会写成那样（语域混合、名词化、元话语、翻译腔）、五层识别模式表、可执行的审计流程、句子级改写操作、语域分档与防回潮清单。适用于用户手册、README、设置项说明、营销文案与多语言翻译的中文/英文改写。Triggers on "AI 味", "AI味", "文案", "改写", "翻译腔", "黑话", "精简", "缩句", "用户手册文案", "README 文案", "营销腔", "机器翻译痕迹", "LLM 文风", "humanize", "plain language", "写得太官方".
---

# 平实语言规范（Plain Language）

> 适用对象：面向用户或开发者的**说明性文本**——`README.md`、`doc/**`、`entrypoints/options/docs/locales/*.json`（应用内手册）、设置项标题与描述、商店描述、发布说明。
> 不适用于：代码注释（可以更技术化）、提交信息（有独立惯例）、API 参考（以精确为先）。

## 0. 一句话判据

**一句话里如果删掉半句、剩下的信息没有变化，那半句就是 AI 味。**

判据不是“像不像人写的”，而是：**读者读完能不能立刻做出动作或形成判断**。像人只是结果，不是目标。

目标语域是**平实陈述句**，不是口语段子：

- 对：`工具的使用完全依赖服务端的描述。`
- 错（模型腔）：`工具怎么用，全看服务器给的描述。描述写得好，模型才调得对。`
- 也错（江湖腔）：`工具好不好使，全看服务端那张说明书。`

两个极端都是同一个问题：**信息密度与读者需求错配**。

## 1. 为什么会写成这样（机制解释）

这不是“模型故意营销”，而是几个可解释的生成倾向叠加：

| 机制 | 表现 | 学术出处 |
|---|---|---|
| 高频套语优先（lexical bundles） | “值得注意的是”“不仅……而且”“在当今……” | Biber et al., *Longman Grammar of Spoken and Written English*, 1999 |
| 语域混合（register mixing） | 一段里同时出现规格书、广告、聊天三种语气 | Biber & Conrad, *Register, Genre, and Style*, 2009 |
| 语法隐喻与名词化 | “对……进行调用”“实现能力的复用”，施事消失、句子变长 | Halliday & Matthiessen, *Halliday's Introduction to Functional Grammar*, 2014 |
| 显化与规范化（explicitation / standardization） | 把隐含逻辑全写出来，句子整齐到失真；翻译文本尤其明显 | Frawley 1984（translationese）；Baker 1993（third code）；Toury 1995（translation laws） |
| 元话语与模糊限制（metadiscourse / hedging） | “需要指出的是”“可以说”“在一定程度上” | Hyland, *Metadiscourse*, 2005；Hyland, *Hedging in Scientific Research Articles*, 1998 |
| 礼貌与面子（politeness） | 过度安抚与免责：“不用担心”“无需配置”“完全安全” | Brown & Levinson, *Politeness*, 1987 |
| 认知负荷 | 长定语、嵌套从句把工作记忆占满 | Sweller, *Cognitive Load During Problem Solving*, 1988 |
| 违反方式准则 | 歧义、冗余、无序 | Grice, “Logic and Conversation”, 1975 |

**工程视角的补充**：文本检测不可靠，不要试图用“AI 检测器”判定，也不要因为一段文字被模型写过就全盘重写。已有评测显示检测工具在真实文本上误报与漏报都很高（Sadasivan et al. 2023；Weber-Wulff et al. 2023）。我们做的是**编辑判断**，不是取证。

## 2. 识别：五个层面

### 2.1 词层

| 类别 | 中文信号 | 英文信号 | 处理 |
|---|---|---|---|
| 万能形容词 | 高效、强大、便捷、丝滑、优雅、显著、极大、全面 | powerful, seamless, robust, comprehensive, cutting-edge | 删，或换成可验证的事实 |
| 抽象名词 | 能力、场景、体验、方案、生态、闭环、抓手 | capability, solution, experience, landscape, realm | 换成具体动作或对象 |
| 虚义动词 | 进行、实现、完成、开展、加以 + 名词 | perform, facilitate, utilize, leverage | 直接用作谓语动词 |
| 元话语 | 值得注意的是、不难发现、总的来说、事实上 | it's worth noting, notably, essentially | 删 |
| 安抚/免责 | 不用担心、无需配置、完全本地、安全可靠 | don't worry, no setup required, fully secure | 只保留能改变读者行为的约束 |
| 同义反复 | 最终结果、主要重点、彻底根治 | final outcome, main focus | 删一半 |
| 翻译腔标记 | 一个、其、该、被、的的不休 | the fact that, in order to, it is ... that | 按目标语言重写，不做词对词替换 |

### 2.2 句层

- **对照句式**：`不是 A，而是 B` / `not only A but also B` / `既……又……`。中文说明文里十次有九次可以直接改成一句陈述。
- **因果套壳**：`通过……实现……`、`借助……来……`。删掉壳，留下动作。
- **名词化链条**：`对请求头的修改能力的支持` → `可以修改请求头`。
- **超长定语**：`一个能够在多个标签页之间自动同步并保持状态的侧边栏` → 拆成两句。
- **三连排比**：`更快、更稳、更安全`。三项里通常只有一项有信息。
- **句尾总结**：`这就是……的原因`、`从而……`。前面已经说完就删。
- **无主语**：找不到“谁做什么”，通常是被动或名词化造成的。

### 2.3 篇层

- 每段同构：结论 → 解释 → 回扣。读三行就知道下一行。
- 列表项长度整齐、句式相同（“支持……”“提供……”“实现……”）。
- 每个小节都以一句“意义”收尾。
- 标题动词化、口号化：`让每一次操作都更高效`。
- 结尾免责声明段（“请注意，……”“本文不构成……”），与正文无信息关系。

### 2.4 语用层

问三个问题：

1. **谁对谁说？** 用户手册是产品对用户，不是工程师对集成方，也不是销售对买家。
2. **读者读完要做什么？** 不能改变行为的信息是装饰。
3. **这句话是在陈述事实，还是在争取好感？** “密钥留在对方那边”属于后者——它是卖点，不是操作所需。

### 2.5 跨语言层（翻译文本）

- **回译测试**：把译文回译成英文，若与原文措辞高度一致 → 翻译腔。
- **界面路径必须本地化**：手册里的“设置 → 模型”要使用目标语言包里真实的界面文案，不能直译英文路径。
- **惯用语替换**：`/fy` 展开为“翻译成中文”在阿拉伯语版应改为“翻译成阿拉伯语”，这不是不忠实，是本地化。
- **人称与语域对齐**：界面用无人称祈使，正文就不要突然出现“你可以……”。

## 3. 审计流程（可执行）

### Step 1 定读者与动作

写下：读者是谁、在什么界面、读完要做什么。写不出来就先别改。

### Step 2 机器初筛

只用来**定位**，不用来定罪：

```bash
# 中文高频信号
grep -nE "值得注意|不难发现|不仅|而且|既.*又|通过.*(实现|进行)|进行[^。]{0,8}(调用|处理|操作)|无需|不用担心|高效|强大|丝滑|显著|一站式|闭环|赋能" <文件>

# 英文高频信号
grep -niE "\b(delve|leverage|seamless|robust|comprehensive|pivotal|crucial|underscore|facilitate|utilize|streamline|unlock|elevate)\b|not only .* but also|it'?s worth noting|in today'?s" <文件>

# 句子长度（中文按标点切）
python3 - <<'PY'
import re,sys
text=open(sys.argv[1]).read()
for s in re.split(r'[。！？]', text):
    if len(s) > 60: print(len(s), s[:80])
PY
```

### Step 3 人工三读

| 测试 | 做法 | 命中含义 |
|---|---|---|
| 读出声 | 一口气读不完 | 句子太长或从句嵌套 |
| 删半句 | 删掉修饰/总结/免责，看信息是否减少 | 没减少 = 冗余 |
| 反事实读者 | “读者会用这句做什么？” | 答不出 = 装饰 |
| 施事测试 | 找主语和谓语 | 找不到 = 名词化/被动 |
| 回译 | 译文回译原文语言 | 高度重合 = 翻译腔 |

### Step 4 记账

按 §2 的五层给每处问题打标签，统计出现最多的三类。改的时候先改这三类，不要逐句润色——**模式不改，句子改了也会长回来**。

### Step 5 改写（见 §4）

### Step 6 复核

- 信息量不减：删掉的每一句都要能说出“它原本提供什么、为什么不需要”。
- 术语一致：同一个东西全文一个叫法。
- 语域一致：全文同一档（见 §5）。
- 长度：改写后通常应更短；变长就要解释为什么。

## 4. 句子级改写操作

按顺序套用，能停就停：

1. **缩句**：一个主谓宾。连接词（并且、同时、从而、以便）出现即考虑断句。
2. **去名词化**：`对 X 进行 Y` → `Y X`；`实现 X 的 Y` → `Y X`。
3. **还原施事**：补出“谁”。补不出来，说明这句在描述机制而不是动作，考虑删。
4. **删元话语与免责**：只留能改变读者行为的约束（例：`涉及付款、删除和提交的操作，请在执行时确认。`）。
5. **拆三连**：保留信息量最大的一项，其余删除或落到列表。
6. **具体化**：抽象名词 → 数字、界面元素、动作。`更快` → `减少一次模型往返`。
7. **语序**：结果在前，条件在后；操作在前，解释在后。
8. **统一符号**：界面路径用 `「A → B」`，代码用反引号，产品名保持原样。

### 改写前后（本仓库真实案例）

| 之前 | 之后 | 命中的模式 |
|---|---|---|
| 工具怎么用，全看服务器给的描述。描述写得好，模型才调得对。 | 工具的使用完全依赖服务端的描述。 | 口语化拟人；因果重复 |
| 别的插件能把本事借给它。浏览器里装着的扩展，通过 MCP 把工具交给 Lumo。不用填 API Key，密钥和审批留在对方那边。 | 通过扩展服务连接其他扩展。基于 MCP 协议，提供方可以将自身功能交给 Lumo 调用。 | 比喻；碎片三连；防御性卖点 |
| 关掉侧边栏，活还在干。跑完发通知，任务栏图标上还显示着剩几个。 | 侧边栏关闭后任务继续执行。完成后发送通知，工具栏图标显示运行中的任务数量。 | 拟人；口语指代 |
| 它读的是页面的可访问性快照……不是截图里的像素。这就是同一个按钮还能被认出来的原因。 | Lumo 读取页面的可访问性快照，包括按钮名称、输入框标签和链接地址。 | 对照句式；元话语 |
| 一轮能调几次工具，在「执行」里设。心里没底就设小点。 | 单轮可执行的工具步数在「执行」中设置。 | 安抚句；口语 |
| 付款、删除、提交这类按下去收不回来的按钮，自己在旁边看着。 | 涉及付款、删除和提交的操作，请在执行时确认。 | 口语隐喻；指令不明确 |

## 5. 语域分档

同一份产品里可以有三档，但**一篇文章只能占一档**：

| 档位 | 读者 | 允许 | 禁止 |
|---|---|---|---|
| 用户向（手册正文、设置项描述） | 使用者 | 动作、结果、界面路径、必要的技术名词（首次出现解释一次） | 协议常量、内部函数名、实现权衡、“为什么这样设计”超过两句 |
| 开发者向（集成文档、`doc/**`） | 集成方 | 常量、错误码、时序、代码示例、边界条件 | 营销形容词、安慰性承诺 |
| 协议/参考（API 表、自检清单） | 实现者 | 表格、缩写、术语原样 | 叙事段落、比喻 |

**防止过度纠正**：技术精确性不是 AI 味。“2000 ms 超时”“`sender.id` 是唯一可信身份”这类句子必须保留原样；要改的是包裹它们的套话，不是事实。

## 6. 防止回潮

### 6.1 写作模板

- 段落第一句 = 结论或动作；第二句起才是条件与例外。
- 列表项以动词或名词开头，长度允许不齐。
- 每节最多一个“为什么这样设计”段落，两句话以内。
- 结尾不加总结段；要收尾就写“下一步去哪”。

### 6.2 评审清单（逐条勾）

1. 每句都有明确主语和动作？
2. 删掉任意一句，读者会损失信息吗？
3. 有没有“不是 A 而是 B”“不仅……而且”？
4. 有没有安抚、免责、卖点混进操作说明？
5. 抽象名词是否都能落到界面元素或数字？
6. 界面路径是否来自目标语言包，而不是直译？
7. 全文是否只有一档语域？

### 6.3 能自动化与不能自动化的

| 可自动化 | 不可自动化 |
|---|---|
| 词表命中（§3 Step 2） | 信息是否必要 |
| 句长、段长、列表项长度方差 | 语域是否统一 |
| 同一术语的多种拼写 | 读者能不能据此行动 |
| 译文与原文的回译重合度（需人工判读） | 事实是否被改写 |

自动化只能当**提醒**：词表会误伤（“能力”“支持”在技术语境里是正常词），所以永远人工确认。

## 7. 应用方式（给 agent 的操作约定）

1. 先读全文，抽出读者、场景、动作三件事，写在回复开头。
2. 输出一张**问题表**：原句 / 命中模式 / 建议改法。不要直接改完整篇。
3. 按 §4 的顺序改写，保留所有事实、数字、代码、链接、界面路径。
4. 改完自查 §6.2 七条，并报告：改了多少句、删了多少字、有没有信息被删（应为 0）。
5. 多语言版本：翻译后必须用目标语言重写界面路径与示例；不得保留源语言的语序。

## 8. 参考

**学术**

- Biber, D., & Conrad, S. (2009). *Register, Genre, and Style*. Cambridge University Press.
- Biber, D., Johansson, S., Leech, G., Conrad, S., & Finegan, E. (1999). *Longman Grammar of Spoken and Written English*.
- Halliday, M. A. K., & Matthiessen, C. (2014). *Halliday's Introduction to Functional Grammar* (4th ed.).
- Hyland, K. (2005). *Metadiscourse: Exploring Interaction in Writing*. Continuum.
- Hyland, K. (1998). *Hedging in Scientific Research Articles*. John Benjamins.
- Grice, H. P. (1975). Logic and conversation. In *Syntax and Semantics 3*.
- Brown, P., & Levinson, S. (1987). *Politeness: Some Universals in Language Usage*.
- Sweller, J. (1988). Cognitive load during problem solving. *Cognitive Science*, 12(2).
- Frawley, W. (1984). Prose text cohesion and translation. In *Translation: Literary, Linguistic, and Philosophical Perspectives*.
- Baker, M. (1993). Corpus linguistics and translation studies. In *Text and Technology*.
- Toury, G. (1995). *Descriptive Translation Studies and Beyond*. John Benjamins.
- Sadasivan, V. S., Kumar, A., Balasubramanian, S., Wang, W., & Feizi, S. (2023). Can AI-generated text be reliably detected? *arXiv:2303.11156*.
- Weber-Wulff, D., et al. (2023). Testing of detection tools for AI-generated text. *International Journal for Educational Integrity*, 19.

**标准与工程**

- ISO 24495-1:2023 *Plain language — Part 1: Governing principles and guidelines*.
- US Plain Writing Act (2010) 与 plainlanguage.gov 的写作指南。
- European Commission (2023). *How to write clearly*.
- 本仓库：`.agents/skills/test-design/SKILL.md`（同类“判据 + 禁止清单”写法，可对照阅读）。
