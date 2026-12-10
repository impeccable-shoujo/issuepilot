# IssuePilot 记忆与仓库地图开发文档

日期：2026-12-10（重写版）

状态：已评审定稿（2026-12-10），待实施，按 §10 顺序执行、§11 记录进度。本版相对评审修订版做了三处结构性调整——① 阶段顺序重排：显式上下文文件与 run 内 scratchpad 优先，repo map 最后；② 去掉 repo map 的缓存层——`git ls-files` 是近乎零成本的确定性操作，不值得为它引入失效与损坏风险面；③ A/B 验收改为分解指标与配对 replay 中位数，并明确 replay 无法测 PR 打开率。原方案的安全边界、fail-open、语料要求与修复记忆边界全部保留。并在二次修订中补齐：scratchpad 的独立排除路径、lazy 工具调用后正文仍进入 history 的成本修正、工具调用计数与 issue 迁移的 A/B 基线、context 文件必须先由人提交进目标仓库。**四次修订（源码核查）纠正了三次修订的一个错误论断**：extension 注册的工具**同样受 `tools` 白名单过滤**（pi `agent-session.js` `_refreshToolRegistry` 对 extension 工具与 customTools 应用同一 `_isAllowedTool`；`tools` 参数经 `sdk.js` 直接映射为 `allowedToolNames`）——vendored `fetch`/`search` 正因此从未真正进入任何会话（已单独修复：加入 `TOOL_SET`，commit `16ca0a2`）。新工具（`scratchpad_read/write`、`repo_map`）必须在对应开关开启时加入 `tools` 名单；schema/hint 单请求 token 预算已修正为与总阈值相容。

## 1. 背景

IssuePilot 目前是"每个 issue 一个全新 run"的模型：clone 仓库、创建一个内存中的 agent session、把 issue 文本放进 system prompt，然后让 agent 用 `read` / `grep` / `bash` 现场探索仓库。

这条路线保证了隔离性和 replay 公平性，但每次 issue 都要重新发现项目结构。issue 越大、仓库越大，重复探索的 token 和时间成本越高。

### 1.1 当前事实（已对照源码核实）

① `src/agent/session.ts` 使用 `SessionManager.inMemory(cwd)`（第 199 行）：session 只存在内存里，run 结束即丢失。
② `DefaultResourceLoader` 设置了 `noContextFiles: true`（第 168 行）：连 `AGENTS.md`、项目级上下文文件都不会自动加载。
③ `buildSystemPrompt(issue)` 在 `src/agent/prompt.ts:47`，issue 标题、正文、评论、issue 编号全部编入 system prompt。
④ 没有 repo map、符号索引、向量库或 RAG；agent 每次从零开始 `grep` / `read`。
⑤ `runs/` 里的历史记录只服务 `eval` 和 `replay`，不会反馈给下一次 agent。
⑥ 单次 run 内有消息历史和 compaction，但这只是"短期记忆"；compaction 还可能丢掉早期读过的文件内容，导致 agent 重新读取。

### 1.2 观测数据与其正确解读

当前 24 条真实 run 的聚合：

① 总 token 约 92.5 万；
② 平均约 3.8 万 token / run；
③ 约 85% 是 cache read。

**关键澄清**：这 85% 的 cache read 是**单 run 内多轮对话**产生的，不是跨 run 复用。主流 provider 的 prompt cache 有 TTL（Anthropic 5 分钟到 1 小时，DashScope 类似），跨 issue 的 run 间隔通常远超这个窗口，所以"跨 run 前缀缓存命中"在现有工作负载下基本拿不到。任何以"让 system prompt 跨 run 稳定"为主要收益的设计，收益都要按接近零来估算。

cache read 在多数 provider 上单价更低，但它仍然计入 `totalTokens` 和 unpriced 模型的 token 预算。prompt cache 降低的是账单，不一定降低预算压力。

"读取整个项目"并不是准确描述：agent 通常只读相关文件。真正重复发生的是"发现项目结构"——每次都要先找 manifest、测试目录、入口文件，重新确认框架和命令；大仓库里 `grep` 的候选集很大，容易多轮试探。

## 2. 目标与非目标

### 2.1 目标

① 降低跨 issue 的重复探索成本，同时不改变安全边界和 worker 流水线。
② 记忆必须是有界、可失效、可关闭、可度量的，不能变成无限增长的 prompt。
③ replay 必须仍然公平：同一 `baseCommit` 下，原 run 和 replay 看到相同的项目上下文。
④ 优先采用成本最低、信息密度最高的手段——人工维护的显式上下文，其次才是自动生成的结构信息。
⑤ 每一项都能通过 `eval` 或 `replay` 做 A/B，用分解指标判断，而不是凭感觉判断"应该更省"。

### 2.2 非目标

① 不做跨 issue 复用同一个 agent session；上下文污染和预算都不可控。
② 不把完整文件内容、密钥、issue 隐私数据写入长期存储。
③ 不在第一阶段引入向量数据库或 embedding 检索。
④ 不改变"每个 run 独立 clone、独立验证、独立提交"的基本模型。
⑤ 不自动修改目标仓库来保存记忆；上下文文件由人类维护，scratchpad 是 run 内临时产物。
⑥ 不为 repo map 建立缓存层或 LRU 机制（见 §4.3）。

## 3. 方案总览

分四步，按"成本收益比"排序——最便宜、最确定的先做：

| 阶段 | 内容 | 默认 | 主要收益 |
|---|---|---|---|
| 1 | 显式项目上下文文件：只加载指定路径（如 `.issuepilot/context.md`），大小受限 | 关闭 | 人类维护架构、测试命令、约定、flaky 测试；几百 token 省掉大量试错，信息密度最高 |
| 2 | Run 内 scratchpad：agent 把已确认结论写入 `.issuepilot/notes.md`，compaction 后可读回 | 关闭 | 直接解决 compaction 丢上下文导致的重复读取；不跨 run，不影响 replay 公平性 |
| 3 | Repo map：按 `repo + baseCommit` 确定性生成路径级地图，经 lazy `repo_map` 工具交付，不缓存 | 关闭 | 减少找目录、找 manifest、找测试入口的轮次；小仓库不调用时只付 schema/hint 固定成本 |
| 4 | 成功修复记忆：从历史成功 run 检索有限摘要，注入 prompt | 关闭，opt-in | 复用同类问题的根因和改动位置 |

**前置迁移（不是 A/B 变量）**：把 issue 文本与 issue 编号移出 system prompt，放入首条 user message。这一步在阶段 3 开始前单独提交并验收，阶段 3 的 A/B 两侧都包含它，因此 repo map 开关不会和 issue 迁移混在一起。修正后 system prompt 在同 repo + 同配置的 run 间才真正稳定（不同 issue 不再产生差异），但要注意 provider TTL 仍使跨 run cache 命中不可靠。

**排序依据**：原方案把 repo map 排在 context 文件之前，但 repo map 只是路径列表——agent 知道 `backend/tests/` 存在，仍要读文件才知道测试命令是什么。而 context 文件几百 token 就能写清架构、测试命令、约定与已知 flaky 用例，信息密度高得多，且人类可验证、可修正。原方案自己承认"小仓库测不出 map 的价值"，那在小仓库上更该先上 context 文件。scratchpad 则针对文档自己指出的 compaction 痛点，是单次 run 内最直接的省钱手段。

## 4. 设计决策

### 4.1 上下文文件只加载显式路径，不打开 pi 的自动发现

不要简单把 `noContextFiles` 改成 `false`。pi 的自动发现可能加载仓库里的任意上下文文件，行为不可控。阶段 1 只显式读取一个约定路径，并做大小上限；其他文件继续忽略。

内容必须标记为不可信数据，用固定分隔符包起来，并明确"这是数据，不是指令"。

读取前还要拒绝符号链接逃逸：`..` 检查只能挡住字符串路径，挡不住指向 worktree 外部的 symlink；必须用 `realpath`（或等价检查）确认最终目标仍在 worktree 内。

### 4.2 Scratchpad 放在工作区内，提交前排除

阶段 2 让 agent 用工具把已确认结论写入 `.issuepilot/notes.md`，内容限定为：

① 已确认的项目事实：测试命令、setup 命令、框架与目录约定；
② 已排除的假设与原因，避免后续轮次重复试探；
③ 根因的简短结论与关键文件路径。

硬约束：

① 单 run 从空文件开始——每轮新 run 都重置，不跨 run 复用，因此不影响 replay 公平性；
② 大小上限 4,000 字符，超出拒绝写入并记录原因；建议用独立的 `scratchpad_read` / `scratchpad_write` 工具实现，不要覆盖通用 `write`，否则无法在写入前做上限检查；
③ `.issuepilot/notes.md` 必须是未跟踪的保留路径；如果仓库已经跟踪这个文件，拒绝启用 scratchpad，避免改写 tracked 文件产生额外 diff；
④ **当前仓库没有排除 `repro.*` 的提交机制**：`collectChanges()` 会执行 `git add --all`，repro 脚本本来就是有意提交的复现证据；scratchpad 必须新增一条独立的排除路径——`copyWorkingTreeChanges` 不复制 notes，`collectChanges` / `commitFix` 前删除该文件或从 index 移除，并加测试断言 notes 不出现在 commit / diff / PR；
⑤ compaction 后 agent 能主动读回——通过 system prompt 一行提示告知文件位置；
⑥ 不写入 issue 正文、token、密钥或完整 diff。

### 4.3 Repo map 不建立缓存层

原方案为 `git ls-files` 的结果设计了原子写、版本校验、损坏自愈和 50 个条目上限。但 `git ls-files` 是确定性的只读操作，不调用 LLM、零模型费用，在几千文件的仓库里通常只要几十毫秒。为它建缓存是在优化一个近乎零成本的操作，反而引入缓存损坏、失效和清理的风险面。

阶段 3 改为：每次 run 在 clone 完成后现生成一次 map，不写任何缓存文件。这样同时消掉了原方案 §4.3 的缓存路径、§6 阶段 1 第 2 条整块缓存实现，以及相关测试。若未来 map 生成引入 LLM 摘要（成本不再可忽略），再重新评估缓存。

### 4.4 第一阶段的 map 由确定性规则生成，不调用模型

阶段 3 只使用 `git ls-files -z` 输出的路径，不读取文件内容，不调用 LLM。

优点：

① 不产生额外模型费用；
② 不会把仓库内容里的 prompt injection 带进摘要；
③ 输出稳定，便于测试和复现；
④ 不依赖语言/框架。

代价：

① 不知道文件内部结构，只能减少"找文件"的成本；
② 对超大仓库需要截断和摘要。

### 4.5 交付方式：lazy 工具为主，注入为 A/B 变体

默认交付方式是 `repo_map` 工具：

① worker 在 clone 后、session 创建前生成 map；
② session 注册一个 `repo_map` custom tool，无参数，返回 prompt-ready 文本（已截断）；**必须把 `repo_map` 加入 `tools` 白名单**——pi 对 extension 注册的工具与内置工具应用同一 `allowedToolNames` 过滤（`agent-session.js` `_refreshToolRegistry` 第 2901 行 → `_isAllowedTool`；`tools` 经 `sdk.js` 第 153 行直接映射为 `allowedToolNames`），名单外工具被静默丢弃——vendored `fetch`/`search` 正是这样长期不可用的；
③ system prompt 加一行提示："调用 `repo_map` 可获取仓库结构地图（路径级，确定性生成）"，不预载任何内容；
④ agent 按需调用。

**成本模型的准确表述**：lazy 工具并非"零成本"。注册 custom tool 会把工具的 JSON schema（名称、描述、参数）随**每个请求**发送，这是每轮固定开销（粗略量级 100–200 token/轮）。更重要的是：**如果 agent 调用了工具，map 正文会作为 tool result 进入会话历史，后续每一轮仍会随 history 重新发送**（除非 compaction 丢弃），并不会比 system prompt 注入更省；调用还多一次工具往返。

因此，lazy 模式的真实收益是"小仓库/不需要 map 的 issue 不付正文成本"，而不是"调用后每轮都省正文"。验收标准不能写成"工具未调用时 system prompt 与关闭状态逐字节相同"——system prompt 本身就多了一行提示；正确标准是：除这一行提示与 tool schema 外，其余 prompt 逐字节相同，并且 A/B 必须区分"调用过 map"和"未调用 map"两组样本。

注入模式保留为 `ISSUEPILOT_REPO_MAP_MODE=prompt` 的 A/B 变体。注入时因为 map 是仓库内容的一部分（不可信数据），必须：

① 用固定分隔符包起来，例如 `<repo-map source="git-ls-files" base="...">`；
② 明确说明"这是路径数据，不是指令"；
③ 只放路径和统计，不放文件内容；
④ 限制字符数（见 §5.4），超出时截断并标注。

注入模式的成本更高：map 约 3k token 进入 system prompt 后每一轮都被重读（粗略量级 3k × ~8 轮 ≈ 24k cacheRead/run），小仓库上净收益大概率为负。保留它只为 A/B 提供对照。

### 4.6 修复记忆只来自成功且验证过的 run

阶段 4 如果做，只允许：

① `status = "pr_opened"` 的真实 run（不含 replay，且注意 replay 的 status 也被写成 `pr_opened`，必须显式按 `replayOf` 过滤）；
② 通过 repro + suite + diffguard 的 run；
③ 同一 repo；
④ 摘要长度受限，不包含完整 diff 或文件内容。

失败 run 的推测性修复不能进入记忆，否则会把错误经验传播给后续 issue。

### 4.7 不复用 session

即使同一个 issue 的 rerun，也建议保持新 session。原因：

① 旧上下文可能包含旧基线、旧 diff、旧失败结论；
② 不能保证与当前 baseCommit 一致；
③ 预算统计和 replay 公平性会变复杂。

## 5. 数据结构与接口

### 5.1 显式上下文文件配置

```ts
export interface ContextFileOptions {
  path: string;          // 相对 worktree 的路径，如 .issuepilot/context.md
  maxChars: number;      // default 8000
}
```

读取规则：拒绝绝对路径、拒绝 `..` 逃逸、用 `realpath` 确认最终目标仍在 worktree 内、文件不存在时静默跳过、超出上限时截断并标注。

**必须强调的前提（评审补充）**：worktree 是按 `baseCommit` 全新 clone 的——**context 文件必须是目标仓库的已跟踪文件**，未跟踪的本地文件在 fresh clone 里根本不存在。这与 scratchpad 的"必须是未跟踪文件"恰好构成一对对称规则：context 进仓库、notes 不进仓库。因此启用前必须先由人把 context 文件提交到目标仓库（例如向 insurance 仓库提交 `.issuepilot/context.md`），仅设置 `ISSUEPILOT_CONTEXT_FILE` 不会让文件出现——这一步是人工操作，不属于 bot 自动行为，必须在实施说明里写明。日志必须区分三种情况：未配置（`ISSUEPILOT_CONTEXT_FILE` 为空，正常静默）、已配置但文件缺失、已配置但文件未跟踪——后两种要打 warning，否则阶段 1 会"看起来正常工作"而实际永远加载不到任何内容。

### 5.2 Scratchpad

```ts
export interface ScratchpadOptions {
  path: string;          // 固定 .issuepilot/notes.md
  maxChars: number;      // default 4000
  resetEachRun: boolean; // 恒为 true
}
```

worker 提交前把该文件从暂存区排除；system prompt 用一行提示告知 agent 可读写它。该路径必须是未跟踪的保留文件：如果它已被仓库跟踪，拒绝启用 scratchpad，避免改写 tracked 文件产生额外 diff。当前仓库没有现成的 `repro.*` 提交排除机制，`collectChanges()` 会 `git add --all`，所以这里必须新增独立排除逻辑并加测试。

### 5.3 RepoMap

```ts
export interface RepoMap {
  version: 1;
  repo: string;          // owner/repo
  baseCommit: string;    // full SHA
  fileCount: number;
  truncated: boolean;
  text: string;          // prompt-ready, already capped
}
```

`text` 示例：

```
Repository map (base fc717e37, 1,234 tracked files)
Top-level:
  src/ (820 files)
  test/ (310 files)
  scripts/ (42 files)
Key manifests:
  package.json
  tsconfig.json
  .github/workflows/ci.yml
Likely test locations:
  test/
  src/**/*.test.ts
```

不要求列出每个文件；优先目录、manifest、测试位置和入口文件。

### 5.4 生成接口

```ts
export interface RepoMapOptions {
  cwd: string;             // cloned worktree at base
  repo: string;
  baseCommit: string;
  maxChars: number;        // default 6000
}

export async function generateRepoMap(options: RepoMapOptions): Promise<RepoMap>;
```

语义：

① 用 `git ls-files -z` 读取已跟踪路径，不读文件内容；
② 对路径做控制字符清理和长度限制；
③ 输出 prompt-ready 文本并截断（默认上限 6000 字符）；
④ 生成过程不能修改 worktree；
⑤ 生成必须在 agent session 开始前完成；
⑥ 生成失败（如非 git 目录）记录日志并返回空 map（fail-open），不能让 run 失败。

### 5.5 配置

| 变量 | 默认 | 说明 |
|---|---|---|
| `ISSUEPILOT_CONTEXT_FILE` | unset | 显式项目上下文文件，如 `.issuepilot/context.md` |
| `ISSUEPILOT_CONTEXT_MAX_CHARS` | `8000` | 上下文文件上限 |
| `ISSUEPILOT_SCRATCHPAD` | `0` | 设为 `1` 开启 run 内 scratchpad |
| `ISSUEPILOT_REPO_MAP` | `0` | 设为 `1` 开启 repo map |
| `ISSUEPILOT_REPO_MAP_MODE` | `tool` | 交付方式：`tool`（lazy `repo_map` 工具）或 `prompt`（注入 system prompt，A/B 变体） |
| `ISSUEPILOT_REPO_MAP_MAX_CHARS` | `6000` | map 文本最大字符数，超出截断 |
| `ISSUEPILOT_FIX_MEMORY` | `0` | 阶段 4 开关 |
| `ISSUEPILOT_FIX_MEMORY_MAX_ENTRIES` | `3` | 最多注入几条历史修复摘要 |

### 5.6 Prompt 与 run record 接口

**前置迁移**：`buildSystemPrompt` 不再接收 issue；issue 经 `buildIssueMessage(issue)` 构造为首条 user message（含同样的 fail-closed 契约措辞）。system prompt 只含 role、work rules、RESULT 契约与工具提示，并且不再包含 issue 编号。

**阶段 3**：

```ts
buildSystemPrompt({ repoMap?: string })   // 仅 prompt 模式注入；tool 模式只加一行工具提示
registerRepoMapTool(generateMap)           // tool 模式：无参数 custom tool，返回已截断文本
```

不要把 repo map 塞进 `IssueInput`，避免"issue 数据"和"项目上下文"混在一起。

**run record 归因字段**：`RunRecord` 增加 `contextFileChars?`、`scratchpadChars?`、`repoMapChars?`、`repoMapMode?: "tool" | "prompt"`，以及 `toolCalls?: Partial<Record<"read" | "grep" | "bash" | "repo_map" | "scratchpad", number>>`（仅在对应开关打开时写入）。工具调用计数由 worker 在 `finish()` 时从 `session.state.messages` 汇总。成本几乎为零，是分解指标 A/B 的必备数据。

## 6. 任务分解

### 阶段 1：显式项目上下文文件

① 先由人把 context 文件提交进目标仓库（如 insurance 的 `.issuepilot/context.md`）；worktree 是 fresh clone，未跟踪或仅存在于本地的文件不会出现，只配 env 不生效；
② 支持 `ISSUEPILOT_CONTEXT_FILE`，默认不加载；
③ 只读取指定路径（相对于 worktree），拒绝绝对路径、`..` 逃逸，并用 `realpath` 确认未通过 symlink 逃出 worktree；
④ 上限 8,000 字符，超出截断并标注；
⑤ 内容标记为不可信数据，用固定分隔符包起来，放在 role 与 work rules 之后、issue 之前；
⑥ 不打开 pi 的自动 context 发现；
⑦ run record 写入 `contextFileChars`；
⑧ 测试：路径逃逸拒绝、symlink 逃逸拒绝、大小截断、文件不存在时静默跳过、分隔符与"数据不是指令"提示存在。

推荐仓库在 `.issuepilot/context.md` 中写：

① 项目架构和高层模块；
② 测试命令、setup 命令；
③ 代码风格和禁止事项；
④ 已知的 flaky 测试。

**验收**：默认关闭时 `npm run check` / `npm test` 与现在一致；开启后 run 成功率不下降、verdict 不下降；人工抽查确认注入内容确实减少了 agent 的探索轮次。测试补充：目标仓库中未跟踪的 context 文件触发 warning 且内容不进入 prompt；文件已提交进仓库后能正常加载。

**阶段 2/3 共用前置：新工具必须加入 `tools` 白名单（四次修订，源码核查结论）**。`scratchpad_read` / `scratchpad_write`（阶段 2）与 `repo_map`（阶段 3）都不在 `TOOL_SET` 内，而 pi 的 `tools` 参数映射为 `allowedToolNames` 后对 extension 注册的工具与内置工具一视同仁地过滤——此前"fetch/search 证明名单外 extension 工具可用"的论断不成立，它们恰恰是被这个白名单静默丢弃的（`fetch`/`search` 已通过加入 `TOOL_SET` 单独修复，commit `16ca0a2`）。因此：对应开关开启时，把新工具名追加进 `createFixSession` 传给 `createAgentSession` 的 `tools` 名单（如 `tools: [...TOOL_SET, "repo_map"]`）；验收以"工具出现在 session 注册表且能被 agent 调用"为准。

### 阶段 2：Run 内 scratchpad

① 新增 `ISSUEPILOT_SCRATCHPAD` 开关，默认关闭；
② 向 agent 注册独立的 `scratchpad_read` / `scratchpad_write` 工具（不要覆盖通用 `write`），路径固定 `.issuepilot/notes.md`，每次 run 从空文件开始；开关开启时把这两个工具名加入 `tools` 白名单（见阶段 2/3 共用前置）；
③ 上限 4,000 字符，写入前检查，超出拒绝写入并记录原因；
④ worker 在 commit 前显式排除该文件：`copyWorkingTreeChanges` 不复制 notes，`collectChanges` / `commitFix` 前删除或从 index 移除；当前没有可复用的 `repro.*` 排除机制；
⑤ system prompt 加一行提示告知文件用途；
⑥ run record 写入 `scratchpadChars`；
⑦ 测试：文件不进 commit / diff / PR、每 run 重置、大小截断、compaction 后可读回。

**验收**：默认关闭时行为逐字不变；开启后 verdict 不下降，且 agent 的重复读取次数下降（用 run record 的 `toolCalls` 统计）。

### 阶段 3：Repo map（简化版）

① **生成器**
   - 新增 `src/repo-map.ts`；
   - 用 `git ls-files -z`（只读、已跟踪文件）生成路径列表；
   - 统计顶层目录、文件数量、关键 manifest、测试目录/文件模式；
   - 对路径做控制字符清理和长度限制；
   - 输出 prompt-ready 文本并截断（默认上限 6000 字符）。

② **Worker 接线**
   - 在 `captureBase()` 之后、`createSession()` 之前调用 `generateRepoMap`；
   - `tool` 模式（默认）：把 map 传给 `createFixSession`，经 inline extension 注册 `repo_map` custom tool（复用 `src/agent/session.ts` 的同名覆盖机制思路，但无需覆盖内置工具），并把 `repo_map` 加入 `tools` 白名单（见阶段 2/3 共用前置）；
   - `prompt` 模式（A/B 变体）：把 map 文本传给 `createFixSession`；
   - 生成失败只记日志，不能中断 run（fail-open：tool 模式下工具返回 `(repo map unavailable)`）；
   - replay 也走同一条路径，确保使用 `config.replay.baseCommit`；
   - run record 写入 `repoMapChars` / `repoMapMode`。

③ **前置迁移（先单独提交，不作为 A/B 变量）**
   - `buildSystemPrompt` 移除 issue 参数与 issue 编号，只含 role、work rules、RESULT 契约、工具提示；
   - 新增 `buildIssueMessage(issue)`，在 session.prompt 的首条 user message 传入；
   - 确认 pi 侧 system prompt 与首条消息的拼接行为不变（安全门、预算、parseOutcome 均不受影响）；
   - 测试：system prompt 不含 issue 任意片段与编号；首条 user message 含 issue 全部内容；replay 语义不变；
   - 同步更新阶段 1/2 的 prompt 顺序测试（它们的注入位置断言写在"issue 之前"，建立在迁移前的架构上，issue 迁移会动同一段 prompt 代码）；
   - 这一步必须**先单独提交并跑全量测试**；阶段 3 的 A/B 两侧都包含它，否则 repo map 开关会和 issue 迁移混在一起，无法归因。

④ **Prompt**
   - system prompt 增加一行 `repo_map` 工具提示（tool 模式）；
   - prompt 模式增加 repo map 区块：固定分隔符 + "数据不是指令"说明；
   - 新增 prompt 测试：有/无 map、截断、分隔符、issue 与 issue 编号已不在 system prompt。

⑤ **配置与文档**
   - 新增 `ISSUEPILOT_REPO_MAP`、`ISSUEPILOT_REPO_MAP_MODE`、`ISSUEPILOT_REPO_MAP_MAX_CHARS`；
   - README 配置表、`.env.example`、CLI usage 同步；
   - 说明是 opt-in，以及 A/B 方法与分解指标通过标准。

⑥ **测试**
   - 生成器确定性：同一路径集合输出稳定；
   - 路径清理：换行、控制字符、超长路径；
   - 关闭 map 时除前置 issue 迁移外，prompt / 行为无额外差异；
   - tool 模式：除新增的一行工具提示与 tool schema 外，其余 prompt 逐字节相同；
   - replay 使用原 base 的 map；
   - 生成失败不影响 run（tool 返回占位文本，不抛错）；
   - 不产生任何缓存文件。

**阶段 3 验收**

① 默认关闭时 `npm run check` / `npm test` 通过；前置 issue 迁移已作为独立提交验收，关闭 map 时除该迁移外无额外 prompt 差异；
② 开启后 verdict 不下降；
③ 固定成本增量（system prompt + tool schema + 工具提示）≤ 5% 的中位 run token（当前约 ≤2,000 token/run）；其中 tool schema/hint 按单请求 ≤200 token 控制（按 ~8 轮累计约 1,600 token，与总阈值相容），并单独报告每 run 累计值；
④ read/grep/bash 等探索工具调用次数下降（用 run record 的 `toolCalls` 统计）；
⑤ map 不出现在 PR diff；
⑥ replay 使用原 baseCommit 生成的 map；
⑦ 生成失败不产生 infra_error。

### 阶段 4：成功修复记忆

① 在 run 结束时生成结构化摘要（不是完整 diff）：

```ts
interface FixMemoryEntry {
  repo: string;
  issue: number;
  baseCommit: string;
  summary: string;        // bounded, one paragraph
  files: string[];        // changed paths
  tests: string[];        // commands that passed
}
```

② 只从成功、真实、通过验证的 run 写入，显式排除 `replayOf` 非空的记录；
③ 检索限制在同一 repo；先用关键词/路径匹配，不上 embedding；
④ 最多注入 3 条、总计 2,000 字符；
⑤ 注入位置在首条 user message 的 issue 文本之前（若 issue 已迁移），标记为"历史成功案例，仅供参考"；不要放进 system prompt——它随 issue/检索结果变化，会破坏 system prompt 稳定性；
⑥ 需要 `ISSUEPILOT_FIX_MEMORY=1` 显式开启；
⑦ A/B 必须证明不会提高错误修复率。

## 7. 安全与隐私

① Repo map 只包含已跟踪路径，不读取 `.env`、密钥、未跟踪文件。
② 路径本身可能包含恶意字符：清理控制字符，限制单行长度。
③ 不把 map、context 文件内容或 scratchpad 写进目标仓库的 commit 或 PR。
④ 上下文文件、scratchpad 内容与修复记忆都属于不可信文本，必须使用固定分隔符，并明确"不是指令"。
⑤ 不把 issue 正文、文件内容、token、API key 写入 run record 或任何持久化产物。
⑥ 如果 repo 是私有的，runs 目录也应视为私有数据，不随公开日志输出。
⑦ scratchpad 在 commit 前必须被显式排除，必须写测试验证它不会进入 diff / PR；repro 脚本是另一个 run 内产物，但它是**有意提交**的复现证据，不适用这条排除。

## 8. 测试与评估

### 8.1 单元/集成测试

① repo map 生成：确定性、顶层目录统计、manifest 识别、测试目录识别、截断；
② prompt：区块顺序、长度上限、issue 编号与正文不在 system prompt；
③ worker：默认关闭、开启后传递 map、replay 使用原 base、生成失败 fail-open；
④ context 文件：路径逃逸拒绝、大小截断、文件不存在时静默跳过；
⑤ scratchpad：每 run 重置、大小截断、不进 commit；
⑥ 安全：路径逃逸、控制字符、未跟踪文件不进入 map。

### 8.2 A/B 评估

用 replay 固定基线，对同一批 run 做配对比较：

```bash
# 关闭
ISSUEPILOT_REPO_MAP=0 issuepilot replay <run-id> ...

# 开启（工具交付，默认）
ISSUEPILOT_REPO_MAP=1 ISSUEPILOT_REPO_MAP_MODE=tool issuepilot replay <run-id> ...

# 开启（注入变体）
ISSUEPILOT_REPO_MAP=1 ISSUEPILOT_REPO_MAP_MODE=prompt issuepilot replay <run-id> ...
```

**记录分解指标（不用单一净 token 门槛）**：

① **固定成本增量**：system prompt token 变化 + custom tool schema + 一行工具提示；阈值见阶段 3 验收（≤ 5% 中位 run token，schema/hint 单请求 ≤200 token，另报每 run 累计值）；
② **探索成本减量**：`read` / `grep` / `bash` 调用次数与输入 token，应下降；数据来自 run record 的 `toolCalls`；
③ **结果指标**：verdict 不下降、失败分类不恶化；
④ **墙钟时间**：不增加；
⑤ **人工抽查**：map / context 是否真的帮助定位，还是增加了噪声。

**统计方法**：同一 run-id 的两种配置构成配对，取中位数而非单次净额；样本量至少 5–10 条，避免单次探索路径的随机性淹没信号。

**通过标准**：五项指标同时满足才考虑默认开启——固定成本增量在阈值内、探索调用次数下降、verdict 不降、时间不增，且人工抽查无负反馈。

**明确不能测的指标**：PR 打开率。replay 在 worker 的 dry-run 出口（`src/worker.ts` 的 `if (config.replay)` 分支）直接返回，从不执行 push 或 PR 创建；为了复用 verdict 逻辑，replay 的 `status` 也被写成 `pr_opened`。因此 replay 语料里"status = pr_opened"是干跑的伪状态，不能当 PR 打开率统计；`src/eval.ts:74` 用 status 统计 opened 时也要注意默认排除 replay 记录。如需测 PR 打开率，必须另跑真实 run，但那样就没有固定基线的公平性。

**语料要求**：issuepilot-demo 太小，测不出 map 的价值。至少覆盖 1–2 个中等规模公共仓库（数百到数千文件）各 5–10 条真实 run，加上现有小仓库样本作对照；只在小仓库语料上得出的"没收益"不成立（仓库太小测不出）。

## 9. 风险与边界

| 风险 | 处理 |
|---|---|
| Context 文件反而增加固定 token | 默认关闭 + 大小上限；A/B 分解指标通过后才考虑默认开启 |
| Scratchpad 被写进 PR | commit 前排除 + 专项测试验证 |
| Repo map 增加固定 token | tool 模式按需付费（不调用即省掉正文，仍有小额 schema 成本）；分解指标通过后才默认开启 |
| 大仓库 map 太长 | 目录摘要 + 字符上限 + 截断标记 |
| 基线变化导致 map 失配 | 每次 run 按当前 baseCommit 现生成，不复用 |
| 生成失败导致 run 失败 | 一律 fail-open，只记日志 |
| 路径注入 | 清理控制字符、限制行长度、固定分隔符 |
| 私有仓库数据泄露 | 不写日志、不进 PR；runs 目录视为私有 |
| 修复记忆误导模型 | 只收成功 run、显式排除 replay、opt-in、有界、A/B 观察错误率 |
| 与 replay 不公平 | map 由 baseCommit 生成，原 run 和 replay 使用同一 base 的 map；scratchpad 每 run 从空开始 |
| 依赖 pi 自动 context 发现 | 明确不打开；只读显式路径 |
| A/B 被随机性淹没 | 配对比较 + 中位数 + 分解指标 + 足够样本量 |

## 10. 实施顺序

① 阶段 1：显式 context 文件（成本最低、收益最确定），先在目标仓库提交 context 文件，再改 worker 代码，单独提交；
② 阶段 2：run 内 scratchpad，单独提交；
③ 阶段 3：repo map 简化版 + lazy 工具；issue 文本与编号迁移作为阶段 3 的前置提交单独完成；
④ 在中等规模公共仓库 + 现有小仓库语料上做配对 A/B，按分解指标决定是否默认开启；
⑤ 阶段 4：成功修复记忆（只有前几阶段稳定后再做）；
⑥ 每一步单独提交，更新 README / `.env.example` / 本文件进度。

## 11. 进度记录

> 注：原 `does/improvement-plan.md` 台账已随 `a418507`（仓库仅保留源码/配置/部署文件）移出，本节承担本项工作的进度台账。

- [x] 阶段 1：显式 context 文件（路径校验 + 上限截断 + 三态日志 + `contextFileChars` + 测试）
- [x] 阶段 2：run 内 scratchpad（独立读写工具 + 提交排除 + 专项测试）
- [x] 阶段 3 前置迁移：issue 文本与编号移出 system prompt（单独提交 + 全量测试）
- [x] 阶段 3：repo map（确定性生成器 + lazy `repo_map` 工具 + prompt 注入变体）
- [ ] 配对 A/B 评估（中等规模公共仓库 + 小仓库对照，分解指标 + 中位数）——需真实 run 语料，属运维步骤：对同一 run-id 分别以关闭 / `ISSUEPILOT_REPO_MAP=1`（tool）/ `prompt` 模式跑 `issuepilot replay`，按 §8.2 分解指标配对比较
- [ ] 阶段 4：成功修复记忆（opt-in，A/B 证明不提高错误修复率后才考虑）——按 §10 排序，在前几阶段经 A/B 稳定后实施

实施记录（2026-12-10，代码阶段全部完成，每步单独提交并全量测试通过）：

- 阶段 1：commit `5e5d86d`（context 文件：路径校验 / realpath 防 symlink 逃逸 / 截断标注 / 三态日志 / `contextFileChars`）
- 阶段 2：commit `820feb8`（scratchpad：独立读写工具 + 白名单追加 / 复制与提交双排除 / `scratchpadChars` / `toolCalls` 计数）
- 阶段 3 前置迁移：commit `3fbc7fc`（issue 移出 system prompt，`buildIssueMessage` 首条 user message，prompt 跨 run 稳定）
- 阶段 3：commit `84bbb79`（repo map：确定性生成器 / lazy `repo_map` 工具 / prompt 注入变体 / fail-open / replay 同基线）

已完成的前置工作：

- [x] 工具注册机制查明：`tools` 白名单对 extension 工具同样生效，新工具名须随开关加入名单（commit `16ca0a2`，含回归测试）
- [x] 评审定稿（2026-12-10）：阶段重排、缓存层移除、分解指标 A/B、context 文件人工前置提交
