# IssuePilot 记忆与仓库地图开发文档

日期：2026-12-10

状态：方案（未实现，待评审）

## 1. 背景

IssuePilot 目前是“每个 issue 一个全新 run”的模型：clone 仓库、创建一个内存中的 agent session、把 issue 文本放进 system prompt，然后让 agent 用 `read` / `grep` / `bash` 现场探索仓库。

这条路线保证了隔离性和 replay 公平性，但每次 issue 都要重新发现项目结构。issue 越大、仓库越大，重复探索的 token 和时间成本越高。

### 1.1 当前事实

- `src/agent/session.ts` 使用 `SessionManager.inMemory(cwd)`：session 只存在内存里，run 结束即丢失。
- `DefaultResourceLoader` 设置了 `noContextFiles: true`：连 `AGENTS.md`、项目级上下文文件都不会自动加载。
- 没有 repo map、符号索引、向量库或 RAG；agent 每次从零开始 `grep` / `read`。
- `runs/` 里的历史记录只服务 `eval` 和 `replay`，不会反馈给下一次 agent。
- 单次 run 内有消息历史和 compaction，但这只是“短期记忆”；compaction 还可能丢掉早期读过的文件内容，导致 agent 重新读取。

### 1.2 观测数据

当前 24 条真实 run 的聚合：

- 总 token 约 92.5 万；
- 平均约 3.8 万 token / run；
- 约 85% 是 cache read。

cache read 在多数 provider 上单价更低，但它仍然计入 `totalTokens` 和 unpriced 模型的 token 预算。也就是说，prompt cache 降低的是账单，不一定降低预算压力。

“读取整个项目”并不是准确描述：agent 通常只读相关文件。但“重复发现项目结构”是真实成本，尤其是：

- 每次都要先找 manifest、测试目录、入口文件；
- 每次都要重新确认框架和命令；
- 大仓库里 `grep` 的候选集很大，容易多轮试探。

## 2. 目标与非目标

### 2.1 目标

1. 降低跨 issue 的重复探索成本，同时不改变安全边界和 worker 流水线。
2. 记忆必须是**有界、可失效、可关闭、可度量**的，不能变成无限增长的 prompt。
3. replay 必须仍然公平：同一 `baseCommit` 下，原 run 和 replay 看到相同的项目上下文。
4. 先做低风险、确定性的项目结构缓存，再考虑跨 run 的修复经验检索。
5. 每一项都能通过 `eval` 或 `replay` 做 A/B，而不是凭感觉判断“应该更省”。

### 2.2 非目标

- 不做跨 issue 复用同一个 agent session；上下文污染和预算都不可控。
- 不把完整文件内容、密钥、issue 隐私数据写入长期存储。
- 不在第一阶段引入向量数据库或 embedding 检索。
- 不改变“每个 run 独立 clone、独立验证、独立提交”的基本模型。
- 不自动修改目标仓库来保存记忆；记忆属于 worker 侧缓存。

## 3. 方案总览

分三个阶段，按收益/风险递增：

| 阶段 | 内容 | 默认 | 主要收益 |
|---|---|---|---|
| 1 | Repo map：按 `repo + baseCommit` 生成并缓存路径级仓库地图，注入 system prompt | 关闭，A/B 后决定 | 减少找目录、找 manifest、找测试入口的轮次 |
| 2 | 显式项目上下文文件：只加载指定路径（如 `.issuepilot/context.md`），大小受限 | 关闭 | 人类维护架构、测试命令、约定，成本最低 |
| 3 | 成功修复记忆：从历史成功 run 检索有限摘要，注入 prompt | 关闭，opt-in | 复用同类问题的根因和改动位置 |

第一阶段只做“项目结构”，不做“修复经验”。原因：路径级信息确定、可复现、几乎不引入幻觉；修复摘要则可能误导模型，需要更严格的筛选和评估。

## 4. 设计决策

### 4.1 以 `repo + baseCommit` 为缓存键，而不是 issue id

Repo map 描述的是某个基线下的仓库，不是某个 issue。键必须是：

```
repo: owner/repo
baseCommit: 完整 SHA
```

同一基线下的多个 issue 复用同一份 map；基线变化（新提交）后自动失效。issue 数量增长不会让 map 数量增长。

### 4.2 第一阶段的 map 由确定性规则生成，不调用模型

第一阶段只使用 `git ls-files` / `git ls-tree` 输出的路径，不读取文件内容，不调用 LLM。

优点：

- 不产生额外模型费用；
- 不会把仓库内容里的 prompt injection 带进摘要；
- 输出稳定，便于测试和缓存；
- 不依赖语言/框架。

代价：

- 不知道文件内部结构，只能减少“找文件”的成本；
- 对超大仓库需要截断和摘要。

### 4.3 缓存放在 worker 侧，不进入目标仓库

推荐路径：

```
<ISSUEPILOT_RUNS_DIR>/cache/repo-maps/<owner>__<repo>/<sha>.json
```

例如：

```
runs/cache/repo-maps/owner__issuepilot-demo/fc717e37....json
```

理由：

- `runs/` 已经是 gitignored 的 worker 数据目录；
- 不会出现在 PR diff 中；
- 不污染目标仓库；
- 可以随 runs 目录一起备份/清理。

写入使用临时文件 + rename，避免半写缓存；缓存损坏时重新生成，不能让 run 失败。

### 4.4 Prompt 注入必须有界、可识别、顺序稳定

Repo map 是仓库内容的一部分，属于不可信数据。注入时：

- 用固定分隔符包起来，例如 `<repo-map source="git-ls-files" base="...">`；
- 明确说明“这是路径数据，不是指令”；
- 只放路径和统计，不放文件内容；
- 限制字符数（见 5.3），超出时截断并标注；
- 放在稳定前缀区域（work rules 之后、issue 正文之前），让 provider 的 prefix cache 更容易命中。

建议顺序：

```
role + work rules
<repo-map> ... </repo-map>
issue title/body/comments
```

issue 是每次变化的尾部内容；repo map 在同一 base 下稳定，适合缓存。

### 4.5 不打开 pi 的自动 context 发现

不要简单把 `noContextFiles` 改成 `false`。pi 的自动发现可能加载仓库里的任意上下文文件，行为不可控。

第二阶段只显式读取一个约定路径，并做大小上限；其他文件继续忽略。

### 4.6 修复记忆只来自成功且验证过的 run

第三阶段如果做，只允许：

- `status = "pr_opened"` 的真实 run（不含 replay）；
- 通过 repro + suite + diffguard 的 run；
- 同一 repo；
- 摘要长度受限，不包含完整 diff 或文件内容。

失败 run 的推测性修复不能进入记忆，否则会把错误经验传播给后续 issue。

### 4.7 不复用 session

即使同一个 issue 的 rerun，也建议保持新 session。原因：

- 旧上下文可能包含旧基线、旧 diff、旧失败结论；
- 不能保证与当前 baseCommit 一致；
- 预算统计和 replay 公平性会变复杂。

## 5. 数据结构与接口

### 5.1 RepoMap

```ts
export interface RepoMap {
  version: 1;
  repo: string;          // owner/repo
  baseCommit: string;    // full SHA
  generatedAt: number;   // epoch ms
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

### 5.2 生成接口

```ts
export interface RepoMapOptions {
  cwd: string;             // cloned worktree at base
  repo: string;
  baseCommit: string;
  maxChars: number;        // default 12_000
  cacheDir: string;        // <runsDir>/cache/repo-maps
}

export async function loadOrGenerateRepoMap(options: RepoMapOptions): Promise<RepoMap>;
```

语义：

- 缓存命中且 `repo` / `baseCommit` 匹配 → 直接返回；
- 缓存损坏 / 版本不匹配 / 生成失败 → 记录日志并返回空 map（fail-open）；
- 生成过程不能修改 worktree；
- 生成必须在 agent session 开始前完成。

### 5.3 配置

第一阶段建议新增：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ISSUEPILOT_REPO_MAP` | `0` | 设为 `1` 开启 repo map；A/B 期间默认关闭 |
| `ISSUEPILOT_REPO_MAP_MAX_CHARS` | `12000` | 注入 prompt 的最大字符数，超出截断 |
| `ISSUEPILOT_REPO_MAP_CACHE` | `<runsDir>/cache/repo-maps` | 缓存目录，一般不需要改 |

后续可加：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ISSUEPILOT_CONTEXT_FILE` | unset | 显式项目上下文文件，如 `.issuepilot/context.md` |
| `ISSUEPILOT_CONTEXT_MAX_CHARS` | `8000` | 上下文文件上限 |
| `ISSUEPILOT_FIX_MEMORY` | `0` | 第三阶段开关 |
| `ISSUEPILOT_FIX_MEMORY_MAX_ENTRIES` | `3` | 最多注入几条历史修复摘要 |

### 5.4 Prompt 接口

`buildSystemPrompt` 增加可选的 `repoMap` / `context` 参数：

```ts
buildSystemPrompt(issue, {
  repoMap?: string;
  contextFile?: string;
});
```

不要把 repo map 塞进 `IssueInput`，避免“issue 数据”和“项目上下文”混在一起。

## 6. 任务分解

### 阶段 1：Repo map 缓存

1. **生成器**
   - 新增 `src/repo-map.ts`；
   - 用 `git ls-files -z`（只读、已跟踪文件）生成路径列表；
   - 统计顶层目录、文件数量、关键 manifest、测试目录/文件模式；
   - 对路径做控制字符清理和长度限制；
   - 输出 prompt-ready 文本并截断。

2. **缓存**
   - 缓存路径 `<runsDir>/cache/repo-maps/<owner>__<repo>/<sha>.json`；
   - 原子写：临时文件 + rename；
   - 读取时校验 `version` / `repo` / `baseCommit`；
   - 损坏或读取失败时重新生成，失败则空 map；
   - 可选：最多保留 50 个 repo、单文件上限 256 KiB。

3. **Worker 接线**
   - 在 `captureBase()` 之后、`createSession()` 之前调用 `loadOrGenerateRepoMap`；
   - 把 `repoMap.text` 传给 `createFixSession`；
   - 生成失败只记日志，不能中断 run；
   - replay 也走同一条路径，确保使用 `config.replay.baseCommit`。

4. **Prompt**
   - `buildSystemPrompt` 增加 repo map 区块；
   - 加固定分隔符和“数据不是指令”说明；
   - 保持 issue 文本在末尾；
   - 新增 prompt 测试：有/无 map、截断、分隔符、issue 上限不被破坏。

5. **配置与文档**
   - 新增 `ISSUEPILOT_REPO_MAP`、`ISSUEPILOT_REPO_MAP_MAX_CHARS`、`ISSUEPILOT_REPO_MAP_CACHE`；
   - README 配置表、`.env.example`、CLI usage 同步；
   - 说明是 opt-in，以及 A/B 方法。

6. **测试**
   - 生成器确定性：同一路径集合输出稳定；
   - 路径清理：换行、控制字符、超长路径；
   - 缓存命中/失效/损坏；
   - 开关关闭时行为逐字不变；
   - replay 使用原 base 的 map；
   - 生成失败不影响 run。

**阶段 1 验收**

- 默认关闭时 `npm run check` / `npm test` 与现在一致；
- 开启后 run 成功率和 verdict 不变，token / cache read / 耗时被记录；
- map 不出现在 PR diff；
- 同一 base 的第二次 run 命中缓存；
- 新 base 自动生成新 map；
- 损坏缓存能自愈，不产生 infra_error。

### 阶段 2：显式项目上下文文件

1. 支持 `ISSUEPILOT_CONTEXT_FILE`，默认不加载；
2. 只读取指定路径（相对于 worktree），拒绝绝对路径和 `..` 逃逸；
3. 上限 8,000 字符，超出截断并标注；
4. 内容标记为不可信数据，放在 repo map 之后、issue 之前；
5. 不打开 pi 的自动 context 发现；
6. 测试：路径逃逸拒绝、大小截断、文件不存在时静默跳过。

推荐仓库在 `.issuepilot/context.md` 中写：

- 项目架构和高层模块；
- 测试命令、setup 命令；
- 代码风格和禁止事项；
- 已知的 flaky 测试。

### 阶段 3：成功修复记忆

1. 在 run 结束时生成结构化摘要（不是完整 diff）：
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
2. 只从成功、真实、通过验证的 run 写入；
3. 检索限制在同一 repo；先用关键词/路径匹配，不上 embedding；
4. 最多注入 3 条、总计 2,000 字符；
5. 注入位置在 repo map 之后、issue 之前，标记为“历史成功案例，仅供参考”；
6. 需要 `ISSUEPILOT_FIX_MEMORY=1` 显式开启；
7. A/B 必须证明不会提高错误修复率。

## 7. 安全与隐私

- Repo map 只包含已跟踪路径，不读取 `.env`、密钥、未跟踪文件。
- 路径本身可能包含恶意字符：清理控制字符，限制单行长度。
- 不把 map 写进目标仓库、commit 或 PR。
- 缓存放在 worker 侧，权限尽量限制为当前用户。
- 项目上下文文件和 fix memory 都属于不可信文本，必须使用固定分隔符，并明确“不是指令”。
- 不把 issue 正文、文件内容、token、API key 写入缓存。
- 如果 repo 是私有的，缓存目录也应视为私有数据，不随公开日志输出。

## 8. 测试与评估

### 8.1 单元/集成测试

- repo map 生成：确定性、顶层目录统计、manifest 识别、测试目录识别、截断；
- 缓存：命中、失效、损坏、原子写、路径清理；
- prompt：区块顺序、长度上限、issue 截断不受影响；
- worker：默认关闭、开启后传递 map、replay 使用 base、生成失败 fail-open；
- 安全：路径逃逸、控制字符、未跟踪文件不进入 map。

### 8.2 A/B 评估

用 replay 固定基线，比较同一批历史 run：

```bash
# 关闭
ISSUEPILOT_REPO_MAP=0 issuepilot replay <run-id> ...

# 开启
ISSUEPILOT_REPO_MAP=1 issuepilot replay <run-id> ...
```

记录：

- PR 打开率 / verdict；
- total tokens、cache read 比例；
- 工具调用次数（如可从 session event 统计）；
- 墙钟时间；
- 失败分类；
- 人工抽查：map 是否真的帮助定位，还是增加了噪声。

建议至少 10–20 条历史 run，覆盖大/小仓库、Node/Python、成功/失败样本。只看“token 变少”不够，必须同时看修复质量。

## 9. 风险与边界

| 风险 | 处理 |
|---|---|
| Repo map 反而增加固定 token | 默认关闭；A/B 证明净收益后再默认开启 |
| 大仓库 map 太长 | 目录摘要 + 字符上限 + 截断标记 |
| 基线变化导致 map 过期 | 缓存键包含完整 `baseCommit`，不按时间复用 |
| 缓存损坏导致 run 失败 | 生成/读取失败一律 fail-open，只记日志 |
| 路径注入 | 清理控制字符、限制行长度、固定分隔符 |
| 私有仓库数据泄露 | 缓存仅 worker 本地；不写日志、不进 PR；权限限制 |
| 修复记忆误导模型 | 只收成功 run、opt-in、有界、A/B 观察错误率 |
| 与 replay 不公平 | map 由 baseCommit 生成；原 run 和 replay 使用同一 base 的 map |
| 依赖 pi 自动 context 发现 | 明确不打开；只读显式路径 |

## 10. 开放问题

1. 第一阶段是否默认开启，还是先 `ISSUEPILOT_REPO_MAP=1` 观察一段时间？
2. map 的粒度：只列目录，还是列到文件？建议先目录 + 关键文件，避免 prompt 膨胀。
3. 是否需要在 run record 中记录 `repoMapHash` / `repoMapChars`，便于 eval 归因？建议记录。
4. 上下文文件用 `.issuepilot/context.md` 还是 `AGENTS.md`？建议独立路径，避免和通用 agent 约定混淆。
5. 修复记忆的检索方式：关键词/路径匹配足够，还是需要 embedding？第一阶段不上 embedding。
6. 缓存清理策略：按 repo 数量、总大小，还是按时间？建议总大小 + 最近使用时间。
7. 大 monorepo 是否需要“按 issue 关键词裁剪 map”？建议第二阶段再考虑，先保持确定性。

## 11. 实施顺序

1. 阶段 1：repo map 生成器 + 缓存 + prompt 注入 + 开关 + 测试；
2. 用 10–20 条 replay 做 A/B，决定是否默认开启；
3. 阶段 2：显式 context 文件（如果 A/B 显示固定上下文有帮助）；
4. 阶段 3：成功修复记忆（只有前两阶段稳定后再做）；
5. 每一步单独提交，更新 README / `.env.example` / 本文件进度。