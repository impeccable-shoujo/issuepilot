# IssuePilot 改进计划

> 评审日期：2026-12-05
> 基线状态：`tsc --noEmit` 通过；13 个测试文件 / 99 个用例全部通过（commit `54880a4`）。
> 使用方式：每完成一项，将该项的 `- [ ]` 改为 `- [x]`，并在“完成记录”表格里追加一行。

## 高优先级

- [x] **1. worker 交付前验证全量测试套件**（2026-12-05 完成，commit `3dcead4`）
  - 现状：push 前只有 repro 重跑（`src/worker.ts` 交付分支），"full suite passes" 完全依赖 agent 自觉；`src/runs.ts` 中 `tests_failed`、`gate_blocked` 两个失败分类在代码中无产生路径（死条目）。
  - 目标：push 前由 worker 尝试运行项目测试命令（从 `package.json` 的 `test` script 探测）；失败时阻断 PR 并归类为 `tests_failed`，或在明确配置下降级为记录证据。
  - 验收：worker 集成测试覆盖“套件失败 → 不开 PR → 分类为 tests_failed”。

- [x] **2. git push 的 token 不再出现在进程 argv**（2026-12-05 完成）
  - 现状：`src/git.ts` 的 `pushAuthArgs` 把 `http.extraheader=AUTHORIZATION: basic ...` 放进 `execFile` 参数，`ps`、崩溃转储、git trace 均可泄露。
  - 目标：token 改为通过环境变量 + 一次性 credential helper（或 `GIT_ASKPASS`）注入子进程环境；同时加 `GIT_TERMINAL_PROMPT=0` 防交互挂起。
  - 验收：`pushBranch` 调用参数中不含 token；git 集成测试仍通过。

- [x] **3. README 与 package.json 对齐 + CLI 可执行性**（2026-12-05 完成）
  - 现状：README 使用 `npm start -- run ...`，但 `package.json` 无 `start` script；`bin` 指向 `src/cli.ts` 但文件无 shebang，Unix 全局安装会失败。
  - 目标：`package.json` 增加 `"start": "node src/cli.ts"`；`src/cli.ts` 顶部加 `#!/usr/bin/env node`；核对 README 其余命令均可用。
  - 验收：`npm start -- --help` 正常输出 usage。

## 中优先级

- [x] **4. 明确 safety gate 定位并推进容器隔离**（2026-12-05 完成）
  - 现状：`src/safety/gate.ts` 是字符串匹配（`node -e`、写脚本再执行、base64 管道均可绕过）；Dockerfile 只是部署镜像，agent 与 worker 同进程同环境。
  - 目标：README 注明 gate 为 best-effort 速度 bump；路线图中把“agent 在隔离容器中执行（repro 执行与 bash 工具同样隔离）”列为 P2 前置项。
  - 验收：README 更新 + 路线图条目落地（容器隔离实现为独立任务）。

- [x] **5. SSRF DNS rebinding TOCTOU 缓解**（2026-12-05 完成）
  - 现状：`src/web-tools/ssrf-guard.ts` 先 `lookup` 校验、`fetch` 再自行重新解析，两次解析之间可被 rebinding 换 IP。
  - 目标：使用 undici 自定 `connect.lookup` 复用校验时解析的地址，或文档化残余风险并列入容器隔离的缓解清单。
  - 验收：fetch 测试覆盖“校验与请求使用同一解析结果”或 README 有明确风险说明。

- [ ] **6. repro 脚本降权执行**（2026-12-05 决定跳过独立执行：风险文档化已由第 4 项完成，容器内执行并入第 4 项的 P2 容器隔离前置条件）
  - 现状：`src/repro.ts` 以 worker 全权限执行无信任脚本，可改写 worktree、读 worker 环境。
  - 目标：短期在 run record / README 记录该风险；长期随任务 4 移入隔离容器执行。
  - 验收：风险已文档化；容器隔离完成后此处更新为容器内执行。

- [x] **7. 超时后禁止进入交付路径**（2026-12-05 完成）
  - 现状：`src/worker.ts` 中 `session.abort()` 若使 `session.prompt` 正常返回，流程仍会 parseOutcome → 可能交付半成品。
  - 目标：prompt 返回后先检查 `timedOut` 标志，超时一律走 failure 路径，不解析 outcome。
  - 验收：worker 测试新增“abort 后 prompt 正常返回 → 状态为 failed/budget，不开 PR”。

## 低优先级

- [x] **8. 测试分层提速**（2026-12-05 完成）
  - 现状：git/repro 集成测试跑真实 git 操作，单文件 32–38s，全套 45s。
  - 目标：纯逻辑测试（parseOutcome、gate、diffguard、usage）与集成测试分层，提供 `npm run test:fast`（只跑逻辑层）供快速迭代。
  - 验收：`test:fast` 在 10s 内通过。

- [x] **9. 收紧 RESULT 契约**（2026-12-05 完成）
  - 现状：`parseOutcome` 匹配最终消息任意位置的 `RESULT:` 行（取最后一个）。
  - 目标：只接受最后一行的 RESULT，或迁移为结构化输出；`blockedCategory` 关键词分类改为 RESULT 机器可读类别。
  - 验收：prompt 与 parseOutcome 同步更新，测试覆盖中间行 RESULT 被忽略。

- [x] **10. 引入 lint/format**（2026-12-05 完成）
  - 现状：无 ESLint/Biome/Prettier 配置。
  - 目标：接入 Biome（或 ESLint+Prettier），`npm run check` 串联 lint，修掉存量告警。
  - 验收：`npm run check` 包含 lint 且通过。

## 路线图顺序调整

- [x] **11. 先做 P3 eval harness，再做 P2 webhook 常驻**（2026-12-05 完成）

---

## 追加任务（原 11 项交付后）

- [x] **12. P2 前置——per-run 容器隔离（方案 B：agent bash 容器化）**（2026-12-05 完成）
  - 理由：`src/runs.ts` 数据层已就绪，eval 只差读取/聚合，可先量化“失败纪律是否模型相关”，验证 fix 质量后再投入常驻基础设施。
  - 验收：`issuepilot eval` 命令落地，输出 PR 打开率与失败分布报告。

- [x] **13. P2——整会话入容器（全部文件工具 + repro/suite 重跑容器化）**（2026-12-05 完成）
  - 现状：第 12 项只容器化了 bash；read/edit/write/grep 仍在宿主机执行（SDK grep 即便注入 operations 也在宿主机跑 rg，存在 agent 符号链接逃逸面）；repro/suite 重跑直接在宿主机执行无信任脚本（第 6 项遗留）。
  - 决策：放弃路线图预告的 pi RPC 模式（需镜像装 pi、API key 进容器、gate/web tools 重新桥接），改用 SDK 原生 Operations 注入：read/edit/write 用 SDK 自带 `create*ToolDefinition(cwd, {operations})` 路由进容器，grep 用自定义工具在容器内跑 rg/grep（raw argv 传参防注入），会话与 API key 留在 worker 进程。
  - 验收：`ISSUEPILOT_EXEC_IMAGE` 下全部五个文件工具 + repro/suite 重跑均经 `docker exec` 执行；路径翻译拒绝 worktree 之外；真实 busybox 容器端到端测试通过。

- [x] **14. P2——webhook trigger + task queue（`issuepilot serve`）**（2026-12-05 完成，commit `93ad1c9`）
  - 现状：`run` 一次性执行，无常驻触发方式；路线图预告的 GitHub App 方案需要 JWT/installation token 等较重基础设施。
  - 决策：不做完整 GitHub App，用 webhook secret 的 HMAC-SHA256 验签作为信任锚（只有用同一 secret 配置 webhook 的人能触发）；触发条件唯一——`issues` 事件 + action `labeled` + 指定标签 + open issue；进程内串行任务队列（一次修一个 issue），queued/running 去重，重复触发返回 `duplicate`；重新打标签视为有意 rerun（bot 从不加标签，无自触发环）。
  - 验收：`issuepilot serve [--port] [--label]` 落地；`GET /healthz` 报告在途任务；测试覆盖验签（篡改/错密钥/畸形 header）、触发判定（其他 label/action/closed/畸形 payload 忽略）、队列串行/去重/异常恢复、HTTP 集成（202 queued / duplicate / 401 / 413 / healthz）。

## 完成记录

| 日期 | 条目 | commit | 备注 |
|---|---|---|---|
| 2026-12-05 | 1. worker 交付前验证全量测试套件 | `3dcead4` | 新增 `src/suite.ts`（`npm test` worker 重跑：fix 失败且 base 通过 → `tests_failed` 阻断；base 也失败 → `pre_existing_failure` 记录证据；无 test script → 跳过；fix 新增套件且失败 → fail-closed）。run record 新增 `suiteEvidence`，配置新增 `ISSUEPILOT_SUITE_TIMEOUT_MINUTES`（默认 10 分钟）。测试 99→107 全部通过 |
| 2026-12-05 | 2. git push 的 token 不再出现在进程 argv | `56f26f1` | `src/git.ts` 移除 `http.extraheader` argv 方案，改为环境变量 + 内联 credential helper（`!f() { ... $ISSUEPILOT_PUSH_TOKEN; }; f`，git 自带 sh 执行，已在本机 `git credential fill` 实证）；新增 `GIT_TERMINAL_PROMPT=0` 防交互挂起；空 helper 先重置已有 helper 防回退到 GUI 提示。新增 `httpsPushConfig` 单测 + credential fill 端到端用例，109/109 通过 |
| 2026-12-05 | 3. README 与 package.json 对齐 + CLI 可执行性 | `5d612a7` | `package.json` 新增 `"start": "node src/cli.ts"`，README 的 `npm start -- run ...` 不再落空；`src/cli.ts` 顶部加 `#!/usr/bin/env node`，Unix 全局安装可用。新增 `test/cli.test.ts` 4 用例（start/bin 配置一致、shebang 存在、真实 spawn `--help` 退出 0、未知 flag 退出 1；spawn 用例超时放宽至 120s 以容忍全量并行的冷启动）。113/113 通过，README 其余命令核对无偏差 |
| 2026-12-05 | 4. 明确 safety gate 定位并推进容器隔离 | `fafcd87` | 文档化任务：README 行为边界新增"gate is a speed bump, not a boundary"条目（字符串匹配可被间接执行绕过，硬边界是容器）；Docker sandbox 一节改为明确的真实安全边界声明（agent、repro 重跑、套件重跑均在容器内无主机访问）；路线图将"per-task 容器隔离（worker 每次 run 派生专用容器，容纳 agent 会话/repro/套件执行）"列为 P2 前置条件；`src/safety/gate.ts` 模块注释同步注明 best-effort 定位。附带修复：全量并行下 git/suite 集成测试 30s 超时抖动，`vitest.config.ts` 全局 testTimeout 放宽至 120s。113/113 通过 |
| 2026-12-05 | 5. SSRF DNS rebinding TOCTOU 缓解 | `696c55f` | 选择了实现而非仅文档化：`undici` 显式化为直接依赖（原为传递依赖）；`assertSafeUrl` 改为返回 `SafeTarget`（URL + 校验时解析到的全部地址，IP 字面量自钉）；新增 `pinnedLookup`——喂给 undici Agent 的自定义 `connect.lookup`，无论后续 DNS 如何 rebind，连接都复用校验通过的地址集，TOCTOU 窗口关闭；fetch 每一跳独立构建 dispatcher 并在用毕/出错时 close。测试：pinnedLookup 忽略 hostname（模拟 rebind）、SafeTarget 返回解析集、fetch 接线传递 Agent dispatcher。116/116 通过 |
| 2026-12-05 | 6. repro 脚本降权执行 | —（跳过，并入第 4 项） | 决定跳过独立执行：短期风险文档化已由第 4 项完成（README 明确 repro 脚本为无信任执行、Docker 为边界）；长期容器内执行并入第 4 项的 P2 容器隔离前置条件 |
| 2026-12-05 | 7. 超时后禁止进入交付路径 | `d99e5ac` | `src/worker.ts`：`session.abort()` 可能正常 resolve `prompt()` 而非抛错，原先流程会继续 parseOutcome → 可能交付半成品；现在 prompt 返回后先检查 `timedOut` 标志，超时一律走 failure 路径（分类 `budget`，与 catch 路径一致），不解析 outcome、不 collectChanges。新增 worker 测试：模拟 abort 被忽略、prompt 带着带 FIXED 标记正常返回 → 状态 failed、无 commit 无 push 无 PR。117/117 通过 |
| 2026-12-05 | 8. 测试分层提速 | `eb144e7` | 新增 `npm run test:fast`（gate/diffguard/usage/runs/prompt-config/ssrf-guard/html-to-text 7 文件 50 用例，实测 7.7s < 10s 验收）；关键解法：`parseOutcome` + `AgentOutcome` 从 `worker.ts` 抽到零依赖的 `src/outcome.ts`（原 prompt-config.test import worker.ts 会拉起 pi SDK 重依赖链，collect 从 4s 飙到 49s），worker.ts re-export 保持兼容；README Development 一节同步分层说明。全量 117/117 仍通过（git/repro/suite/cli 集成测试留在慢层） |
| 2026-12-05 | 9. 收紧 RESULT 契约 | `1424e5f` | `parseOutcome` 只接受最终消息**最后一个非空行**的 RESULT（中间行提及一律忽略，fail-closed 为 no_result）；`RESULT: BLOCKED` 要求机器可读类别 token（design→needs_design_decision / pre-existing→pre_existing_failure / other），无 token 降级为 other 并保留全文；`AgentOutcome.blocked` 新增 `category` 字段，worker 删除 `blockedCategory` 关键词猜测；prompt 同步更新格式说明与三行类别语义。119/119 通过 |
| 2026-12-05 | 10. 引入 lint/format | `0fe11f3` | 接入 Biome 2.6.10（devDependency，`biome.json`：formatter 暂关避免大范围重排，linter recommended 开启，vcs useIgnoreFile 排除 runs/work）；`npm run check` 串联 `tsc --noEmit && biome check src test`；修复存量问题：2 处 `noExplicitAny`（`ToolDefinition<any>` → `TSchema`）、regex 中 NUL 哨兵加 biome-ignore 注明意图、search.test 去 BOM、无未用导入/变量、import 排序、useTemplate/useLiteralKeys 自动修复。127/127 通过 |
| 2026-12-05 | 11. 先做 P3 eval harness，再做 P2 webhook 常驻 | `6e5c667` | `issuepilot eval [--repo] [--model]` 落地：`src/runs.ts` 新增 `readRunRecords`（损坏文件跳过），`src/eval.ts` 纯聚合 `summarizeRuns` + 文本渲染 `renderReport`（排除 infra_error 的 PR 打开率、失败分布、other>10% 告警、花费、按模型分组）；cli 新增 eval 子命令与 flags。已在 70 条真实历史 run record 上验证输出。README 新增 Eval 一节、架构图、路线图移除 P3（已交付）。127/127 通过 |
| 2026-12-05 | 12. P2 前置——per-run 容器隔离（方案 B） | `ef26e8b` | 用户选定方案 B（agent bash 容器化）。新增 `src/container.ts`：`ISSUEPILOT_EXEC_IMAGE`/`--exec-image` 配置；每 run 启动专用容器（worktree 挂载 `/work`、keep-alive、best-effort `safe.directory` 修复），agent bash 经 `docker exec` 执行（流式输出、超时/abort kill、env 内联传递）；session.ts 经 pi SDK `customTools`+`excludeTools` 把内置 bash 换成容器版孪生工具（`resolveToolWiring`），agent 视角无感知；worker 全路径 finally 兜底 `docker rm -f`，run record 记录 `containerImage`。gate 保留为第二层。测试：参数构造、exec 超时/abort kill、启动/停止（fake docker）、真实 busybox 容器集成（`ISSUEPILOT_DOCKER_TESTS=1` gated，本机已实测通过）。README Docker sandbox 重写为两层边界、路线图更新。139 通过 + 1 gated skipped |
| 2026-12-05 | 13. P2——整会话入容器 | `a061201` | 放弃路线图预告的 pi RPC 模式，改用 SDK 原生 Operations 注入（镜像无需装 pi、API key 不进容器、gate/web tools/usage/预算闸门原样保留）。`src/container.ts`：`RunningContainer` 新增 `run`（raw argv 捕获式执行：stdout 二进制安全、stdin 喂数据 `-i`、超时 kill→exit 124、字节上限截断标记、abort 支持）+ 容器内 rg 探测（`searchTool: rg|grep`）。新增 `src/container-fs.ts`：`toContainerPath` 路径翻译（拒绝 worktree 之外）；read/edit/write Operations（cat / stdin 管道 `cat > "$1"` / mkdir -p，路径走 `$1` 位置参数绝不插值，图片魔数嗅探）；自定义 grep 工具（容器内 rg/grep、raw argv、SDK 兼容输出格式与截断，本地轻量实现切断 pi 主入口重依赖链保住 test:fast）。session.ts `resolveToolWiring` 换装 5 个容器孪生工具（bash/read/edit/write/grep）；worker 把 repro/suite 重跑经 `src/command-run.ts`（host execFile / container 双适配器，统一超时 124 约定）路由进容器，第 6 项遗留闭环。测试 139→163 通过 + 2 gated（真实 busybox 端到端：write/read/edit/grep 往返、worktree 逃逸拒绝、busybox grep fallback，本机实测通过）；README Docker sandbox 重写、路线图移除该 P2 条目 |
| 2026-12-05 | 14. P2——webhook trigger + task queue | `93ad1c9` | 新增 `issuepilot serve`：`src/webhook.ts`（timingSafeEqual HMAC-SHA256 验签 + 纯触发判定：仅 issues/labeled/触发标签/open issue 生效）、`src/queue.ts`（进程内串行队列：queued/running 去重、任务异常不阻断 drain、idle 可观测）、`src/serve.ts`（POST /webhook + GET /healthz，1MB payload 上限，secret 缺失拒绝启动，SIGINT/SIGTERM 优雅关停等待队列排空）；cli/config 新增 serve 子命令与 `ISSUEPILOT_WEBHOOK_SECRET`/`ISSUEPILOT_WEBHOOK_PORT`/`ISSUEPILOT_TRIGGER_LABEL`（默认 issuepilot）。路线图原方案为 GitHub App，实际以 webhook secret 为信任锚实现。测试 163→184 通过 + 2 gated skipped（queue 4 / webhook 9 / serve 6 / config 2），test:fast 同步扩充。踩坑：Node strip-only TS 模式不支持构造器参数属性（ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX），queue.ts 改显式字段赋值；README 新增 Webhook trigger 一节、路线图 P2 标记完成。部署验证：本机 `serve --port 18080` + 真实签名 payload 实测 10 项全过——healthz 空闲/ping 忽略/有效触发 202/运行中重复触发 duplicate/错签 401/错标签与错事件 ignored（含原因）/healthz 显示在途/队列排空/run record 落盘（无 API key 按预期 `infra_error`，gh 读 issue 与 clone 公共仓库管道均跑通）；README Docker sandbox 补第 3 层 serve 常驻部署示例（-p 8080、TLS 终止前置、healthz/日志观测） |
| 2026-12-06 | 15. 真实 run 暴露的修复——openDraftPr 命中已存在 PR | `236fe58` | 首轮真实修复（impeccable-shoujo/issuepilot-demo，dashscope/deepseek-v4.1-flash-1017 经 models.local.json 自定义 provider + `samplingParams.enable_thinking:false` 关闭百炼混合推理）连开 3 个 PR 成功后，#9 的 rerun 撞上仓库里 19 天前手建的 PR #11：README 承诺"reruns 原地更新已打开的 PR"，但 `openDraftPr` 遇 gh "already exists" 直接抛错（`infra_error`）。修复：捕获该错误并正则提取已存在 PR 的 URL 返回，其余错误照抛。真实运行经验同步入配置语义：`totalTokens` 含 cacheRead（pi 每轮重读缓存 system prompt），100k 默认对多轮会话偏紧，需 `ISSUEPILOT_BUDGET_TOKENS=500000` 余量。真实战绩：#10 → PR #12（39s，~24k tok，已合并）；#9 → PR #11 更新（SSH 通道绕过 github.com:443 间歇阻断）；#3（模糊 UI 报告）→ PR #13：模型把"设置页按钮崩溃"诠释为 parseTags 对 null/undefined 输入崩溃的真实修复（repro base 崩溃/fix 通过、套件通过），属可辩护的诠释而非幻觉，但严格说该 issue 在仓库内不可复现——失败纪律的灰色地带样本，留 eval 观察 |
| 2026-12-09 | 16. P3——replay 历史重放（baseCommit 悬空承诺闭环） | `f699ab2` | 方案源自 does/replay-development-plan.md（评审修正 3 处后执行）：`issuepilot replay <run-id>` 从历史记录取 repo/issue/baseCommit，fetch-by-SHA 固定基线（浅抓取失败降级全量 fetch），走完整 worker pipeline 后在 push 前插入 dry-run 出口——verdict 与真实 run 可比但零外部副作用（不评论/不推送/不开 PR），记录打 `replayOf` 标记并被 eval 默认排除（`--include-replay` 查看重放样本），run id 校验防路径穿越；`RunRecord` 补 `diffStat`/`replayOf`；`src/replay.ts` 纯渲染对比报告（verdict 区分 "deliverable (PR)" 与 "(dry run)"）；CLI 模型优先级 `--model` > env > 原记录 model，eval 补 `--include-replay`。接手时发现前一会话遗留改动实际未过编译（runs 字段必填导致 3 个测试文件 fixture 报错、GitOptions token 缺失），与文档第 6 节声称不符——已全部修复。实现中发现并修复 dry-run 出口漏设 `record.status = "pr_opened"`（流程全对但 status 卡在 failed）。测试 184→263 通过 + 2 gated skipped（replay 9 / worker replay 3 / git fetchCommit 2 / cli 4 / eval 过滤 1，其中 cli 用例踩坑：手写最小 JSON 缺 outcome 会触发 legacy 迁移 TypeError 被"损坏记录跳过"吞掉，fixture 用 schemaVersion:1 绕过） |
| 2026-12-09 | 17. replay 首次真实运行暴露的修复——host 会话丢失 bash 工具 | `9e4e682` | replay 验证 run 暴露重大回归：host 模式（`--allow-host-exec`）下 agent 完全没有 shell 工具。根因：`resolveToolWiring` 用 `customTools:[bash 孪生] + excludeTools:["bash"]` 想换装内置 bash，但 pi 按**名字**过滤 excludeTools，把同名孪生一并删掉——最终注册表只剩 read/edit/write/grep。此前三次真实 run（#10/#9/#3）的 agent 都只靠 read/edit 完成修复、从未真正跑过 shell，属于潜伏缺陷被 replay 恰好暴露。修复：改用 pi 官方覆盖机制（Gondolin 示例同款）——孪生工具经 inline extension `registerTool` 同名注册，扩展注册覆盖内置工具；端到端验证：真实 session 注册表含 bash，且 `echo $GITHUB_TOKEN` 输出为空（确认是 agentSafeEnv 孪生而非内置）。replay 重跑全绿：verdict 与原 run 一致（deliverable (dry run)），diff stat 与已合并 PR #12 等价（src/parse.js 修复 + repro 脚本），基线精确固定（两侧同为 fc717e37）。次要观察：pi 在 Windows 上把 shell 解析到 WSL bash，命令输出带 WSL 代理警告的 UTF-16 乱码前缀（exitCode 正确），未处理留观察；`todo` 工具未进注册表（pi 侧 gating），非阻塞 |
| 2026-12-09 | 18. Windows host shell 乱码修复 | `7edf38a` | 根因链：pi 的 Windows shell 解析只查 Program Files 的 Git Bash、然后取 PATH 上第一个 bash.exe——本机 Git 装在自定义盘符 `D:\Git`（pi 候选覆盖不到），PATH 命中 `WindowsApps\bash.exe`（WSL shim），其 UTF-16 诊断信息（"检测到 localhost 代理…"）污染每条命令输出。新增 `resolveHostShellPath`：`ISSUEPILOT_SHELL_PATH` 显式覆盖 > ProgramFiles/ProgramFiles(x86)/LocalAppData 常见安装位 > 从 PATH 上的 git.exe 推导捆绑 bash（覆盖自定义盘符）> PATH 扫描但跳过 Windows/WindowsApps 目录的 WSL shim，非 Windows 返回 undefined 走 pi 默认。端到端验证：replay 落盘的 repro/suite evidence 零 UTF-16 残留、token 消耗 66k→26k（干净输出让 agent 少走弯路）。测试 263→268 通过 + 3 gated skipped（6 个解析用例，win32 门控，CI linux 只跑非 Windows 断言） |
| 2026-12-09 | 19. CLI 带值 flag 解析修复 | `065b9ef` | `parseRunFlags`/`parseReplayFlags` 用 `argv.filter(!startsWith("--"))` 取 positional，把 `--model provider/model` 的值也当成第二个 positional，导致 `run`/`replay` 的所有带值 flag（--model/--budget-usd/--timeout-minutes/--exec-image）在配置解析前就报 "expected exactly one..."。新增共享 `positionalArgs()` 跳过已知带值 flag 的值；CLI 测试用非法 ref/run id + 全部带值 flag 断言进入后续校验。顺带补 `ISSUEPILOT_SHELL_PATH` 文档与 replay usage 的 `--exec-image`/`--allow-host-exec`。测试 268→270 通过 + 3 gated skipped |
