# IssuePilot Replay 重放功能开发文档

日期：2026-12-09

## 1. 背景与目标

README 把 `RunRecord.baseCommit` 描述为 "eval replay baseline for historical issues"，但全仓库只有写入、没有任何读取或重放代码——这是一个悬空承诺。

要解决的问题不是"再加一个能力"，而是**让机器人知道自己改得对不对**：

① 改 prompt、换模型、调预算之后，现在只能靠"感觉好像变好了"，缺少公平 A/B 的手段。

② 历史 run 的失败类型可以聚合，但同一个 issue 在不同基线、不同配置下的差异无法归因。

③ P3 的 per-model 评测需要可比样本，而当前 `runs/` 只有 24 条记录，靠真实 issue 积累太慢。

**目标**：`issuepilot replay <run-id>` 从历史记录取 `repo` / `issue` / `baseCommit`，在那个固定基线上重跑完整流水线，输出两次的 outcome、diff、成本对比。

**非目标**：不开 PR、不推送分支、不写 issue 评论、不自动合并。replay 是 dry run，只能写本地 run 记录。

## 2. 设计决策

① **复用完整 worker pipeline，而不是另写一个精简流程**。只有走同一套 session、safety gate、repro 和 suite 验证，两次结果才可比。精简版会引入"流程不同"这个混淆变量。

② **用单个 `config.replay` 开关统一表达重放语义**。它同时承担三个作用：固定基线、禁用外部副作用、给记录打来源标记。`undefined` 时所有既有行为逐字不变，保证向后兼容。

③ **按 SHA 拉取历史基线，而不是依赖浅克隆的 50 层历史**。GitHub 支持 `git fetch origin <sha>`，所以哪怕原基线已经落后几百个提交也能精确检出。

④ **replay 记录必须打标记并从 eval 默认排除**。否则同一个 issue 的正跑和重放会被当成两次独立样本，直接污染 PR 打开率和成本均值。

⑤ **给 `RunRecord` 补 `diffStat`**。旧记录没有存 diff 统计，不补这个字段就无法输出"两次的 diff 对比"，只能显示 `(none)`。

## 3. 数据结构与接口

### 3.1 `RunConfig`（`src/config.ts`）

```ts
replay: { of: string; baseCommit: string } | undefined;
```

`of` 是来源 run id，`baseCommit` 是原记录写下的基线。`resolveConfig()` 默认填 `undefined`。

### 3.2 `RunRecord`（`src/runs.ts`）

```ts
diffStat: string | undefined;      // git diff --stat 输出，worker 到达变更检查时写入
replayOf: string | undefined;      // 非空即表示这是 dry-run 重放记录
```

两个字段都是可选语义（值为 `undefined`），因此旧记录无需迁移即可读取。

### 3.3 新模块 `src/replay.ts`

纯逻辑，不碰 IO，便于单测：

```ts
validRunId(id: string): boolean
findRunRecord(records: RunRecord[], id: string): RunRecord | undefined
renderReplayReport(original: RunRecord, replay: RunRecord): string
```

### 3.4 CLI

```
issuepilot replay <run-id> [--model provider/model-id] [--budget-usd 0.5]
                          [--timeout-minutes 60] [--exec-image image]
                          [--allow-host-exec]
```

① 不传 `--model` 时按 `--model` > `ISSUEPILOT_MODEL` > 原记录 model 的顺序取值，便于"沿用原配置只改 prompt"和"换模型对比"两种用法。

② `comment` 强制为 `false`，不接受覆盖——重放不允许碰 issue 线程。

③ run id 必须匹配 `^[A-Za-z0-9._-]+$` 且不含 `..`，防止被用于路径穿越。

④ 输出：人类可读的对比表走 stdout；进度日志走 stderr，与现有 `run` 一致。

## 4. 任务分解

### 任务 1：固定基线重放

① **数据层**：`RunRecord` 增加 `diffStat` 与 `replayOf`；`RunConfig` 增加 `replay`，`resolveConfig()` 默认填 `undefined`。

② **git 层**：新增 `fetchCommit(dir, sha, options)`。校验 SHA 为 7–40 位十六进制；https 场景复用 `httpsPushConfig()` 的凭证助手，让 token 不进 argv；fetch 后调用 `checkoutCommit()`（它会先清理不可信的 git config）。

③ **worker 层**：
   - `WorkerDeps.git` 注入 `fetchCommit`，`DEFAULT_DEPS` 接上真实实现。
   - clone 完成后、创建 fix 分支之前，若 `config.replay` 存在则检出原基线，`captureBase()` 得到的就是该 SHA。
   - record 初始化时写入 `replayOf`，拿到 `changes` 后写入 `diffStat`。
   - self-assign 整段用 `if (!config.replay)` 包住；`comment()` 本身已由 `config.comment = false` 短路。
   - 所有闸门通过、即将 push 之前插入 dry-run 出口：设 `status = "pr_opened"`、写 verdict outcome、直接 `finish()` 返回。push / PR / 评论全部跳过。

④ **CLI 层**：`parseReplayFlags()` 做 run id 与 flag 校验；`runReplay()` 读记录、校验 `baseCommit` 存在且格式合法、解析配置、注入 `config.replay`、调用 `runIssue()`、打印对比报告；`main()` 接线 `replay` 分支。

⑤ **验收标准**：
   - 存在 replay 标记时，`fetchCommit` 收到原 `baseCommit`，且 `createFixBranch` 在它之后执行。
   - replay 全程 `assignToIssue` / `commentOnIssue` / `pushBranch` / `openDraftPr` 调用次数均为 0。
   - 原记录带 `baseCommit` 且闸门全过时，replay 记录 `status = "pr_opened"`、`replayOf = 原 id`、`diffStat` 非空，但 `prUrl` 仍未打开。
   - 不带 `replay` 的普通 run 行为完全不变。
   - 记录缺少 `baseCommit`、run id 不存在或格式非法时，退出码 1 且给出明确错误。

### 任务 2：对比报告与统计隔离

① **`src/replay.ts`**：按固定列宽渲染原 run 与 replay 的对照，包含 run id、status、outcome、failure category、base commit、diff stat、成本、token 明细（in/out/cache read/cache write）、model。长文本压缩成单行并截断；缺字段显示 `(none)` / `(not recorded)`。

② **报告末尾固定提示**：dry run 不会评论/推送/开 PR；issue 文本是实时拉取的，原 run 之后对 issue 的编辑不会被重放。

③ **`src/eval.ts`**：`filterRunRecords()` 增加 `includeReplay?: boolean`，默认排除 `replayOf` 非空的记录；CLI 的 `eval` 可选暴露 `--include-replay` 便于单独查看重放记录。

④ **验收标准**：
   - 报告同时包含两次的 outcome、diff stat 与成本，且能区分 `(none)` 与真实值。
   - `eval` 默认输出不受 replay 记录影响；`includeReplay: true` 时记录重新出现。
   - `renderReplayReport()` 为纯函数，同输入恒同输出，可直接单测。

### 任务 3：测试、文档与提交

① **新增 `test/replay.test.ts`**：run id 校验、记录查找、报告渲染字段与截断。

② **扩展 `test/worker.test.ts`**：`makeDeps()` 补 `fetchCommit` fake 并记录调用参数；至少三条用例——基线检出顺序、零外部副作用、record 标记与 diffStat 写入。

③ **扩展其他测试**：`test/git.test.ts` 覆盖 `fetchCommit` 的非法 SHA 拒绝；`test/cli.test.ts` 覆盖 usage、非法 run id、找不到的记录；`test/eval.test.ts` 覆盖 replay 过滤开关。

④ **文档**：README 增加 replay 命令、CLI 环境/用法章节与"eval 默认排除 replay 记录"的说明；`does/improvement-plan.md` 或本文件记录完成状态。

⑤ **验证与提交**：`npm run check`（tsc + biome）与 `npm test` 全绿后单独提交，提交信息建议 `feat: replay historical runs at their recorded base commit`。`.workbuddy/` 是工作区记忆，按惯例不入库。

## 5. 风险与边界

① **issue 文本实时拉取**：`replay` 仍从 GitHub 读当前 issue 内容。若 issue 在原 run 之后被编辑，A/B 就不完全公平。`RunRecord` 目前没有快照 issue 正文，这是后续可选项（加 `issueSnapshot` 字段）。

② **fetch by SHA 依赖服务端允许**：GitHub 支持，自建 Gitea/GitLab 可能关闭 `allowReachableSHA1InWant`。失败时会由 `fetchCommit` 抛出明确错误，不会静默回退到当前 HEAD。

③ **旧记录不可重放**：`baseCommit` 为 `undefined` 的记录（早期 run）直接拒绝，不猜测基线。

④ **dry-run 的 status 语义**：replay 记录的 `status = "pr_opened"` 表示"按流水线判定可交付"，不代表真的开了 PR；靠 `replayOf` 标记和 eval 排除来避免误读。

⑤ **成本口径**：两次 run 的定价来自同一份 models 目录，若期间改过价格表，成本对比会包含价格变化。

## 6. 当前进度（2026-12-09 已完成）

① **已交付**：commit `f699ab2`（实现+测试）与 `430efd9`（文档）。评审修正已并入：fetch 浅抓取失败降级全量 fetch；`verdict()` 区分 "deliverable (PR)" 与 "(dry run)"；`.workbuddy/` 入 gitignore。

② **实现中发现并修复**：接手时工作区遗留改动实际未过编译（`diffStat`/`replayOf` 必填导致 3 个测试 fixture 报错、`GitOptions` 的 `token` 缺失），与本文档第 6 节原"语法完整可编译"的描述不符；dry-run 出口曾漏设 `record.status = "pr_opened"`（流程全对但 status 卡在 failed），由 worker replay 测试捕获。

③ **测试踩坑**：手写最小 record JSON 缺 `outcome` 会触发 `normalizeRunRecord` legacy 迁移的 TypeError，被 `readRunRecords` 的"损坏记录跳过"吞掉表现为"no run record"；测试 fixture 用 `schemaVersion: 1` 绕过迁移路径。

④ **最终验证**：`npm run check` 干净；263 通过 + 2 gated skipped。剩余可选项（§5①）：`issueSnapshot` 字段快照 issue 正文，留待真实需要时再加。
