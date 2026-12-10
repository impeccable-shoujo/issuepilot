# Repro 解释器处理方案

日期：2026-12-10
状态：已实现（commit `230843c`）

## 1. 背景

`src/repro.ts` 的 `reproCommand` 按脚本扩展名产出裸 argv：

| 扩展名 | 解释器 |
|---|---|
| `.js` / `.cjs` / `.mjs` / `.ts` | `node` |
| `.py` | `python` |
| `.sh` | `bash` |

解释器"去哪找"取决于 runner 适配器（`src/command-run.ts`），两条路径完全不同：

- **Host 模式**（未设 `ISSUEPILOT_EXEC_IMAGE`）：`execFile` 按 **worker 进程自身的 PATH** 解析——终端里 `node -v` 是什么版本，repro 就用什么版本；
- **容器模式**：argv 原样送进 `docker exec`，解释器由 **`ISSUEPILOT_EXEC_IMAGE` 镜像预装了什么**决定。

### 1.1 问题

镜像缺解释器时（例如 repo 是 Node 项目、agent 却提交了 `.py` repro），失败证据只是一个裸 `exit 1`——`execFile` 的 ENOENT 被 hostCommandRunner 归一化为 code 1，agent 与用户都无法从 run record / issue 评论里看出"该换语言"。

由此引出的问题：**是不是该往镜像里多塞几个解释器？**

## 2. 备选方案对比

### 方案 A：往镜像塞解释器（拒绝）

- 无底洞：python3、ruby、go……每加一个都是镜像膨胀，且维护永无止境；
- 版本漂移比缺失更糟：repo 锁定 python 3.11、镜像里是 3.9，repro "能跑"但证据失真；
- 镜像要求（README 的 "image must contain the repo's runtime dependencies"）已经覆盖真正需要的语言——**repro 脚本本就该写在 repo 自己的语言里**，而那种语言必然在镜像里。repo 是 Python 但镜像没 python，整个流水线（依赖安装、测试套件重跑）本来就跑不起来，不是 repro 单独要解决的问题。

### 方案 B：可用性预检 + 可行动的失败原因（采纳）

跑脚本前先执行一次 `<解释器> --version`（15 秒上限，约 50ms 开销），失败则**在运行脚本之前**直接拒绝交付，并给出可行动的原因：

```
repro interpreter "python" is not available in this environment;
commit a repro script in a language this environment supports
(node: .js/.cjs/.mjs/.ts, python: .py, shell: .sh)
```

这个 reason 会同时进入 run record 与 issue 评论——agent 下一轮重跑（或人工介入）能立刻看懂该换语言，而不是猜 ENOENT 的含义。

### 方案 C：配置化解释器映射（不做）

如 `ISSUEPILOT_REPRO_INTERPRETERS` 之类的自定义映射。当前三种解释器覆盖 Node/Python/Shell 已够，无真实需求，按 YAGNI 不引入。

## 3. 实现（commit `230843c`）

- `src/repro.ts`：新增 `interpreterAvailable(runFor, tree, interpreter)`——在 fix 快照上探测 `<解释器> --version`；探测失败时返回 `{ ok: false, reason: ... }`，**脚本零执行**；
- 预检走同一条 `runFor` 注入路径，所以容器模式下探测也在容器里执行——**探测结果与实际执行环境严格一致**，不会出现"宿主机有 python、容器里没有"的误判；
- 失败原因常量化为 `INTERPRETER_HINT`，与 `reproCommand` 的扩展名映射就近维护，改映射时提示同步改。

## 4. 测试与验证

`test/repro.test.ts` 7/7 通过（全量 321 passed + 3 skipped，`npm run check` 干净）：

- injected-runner（容器模式）用例更新为 3 次 runner 调用：预检 + fix 脚本 + base 脚本，断言 `runs[0].command === ["node", "--version"]`；
- 新增用例"解释器缺失 fail-fast"：fake runner 对 `--version` 返回 code 127，断言 reason 含解释器名与指引文本、**实际脚本一次都没被执行**。

## 5. 已知边界（记录，不处理）

1. **Windows host 的 `.sh` repro**：PATH 上的 `bash.exe` 可能命中 WSL shim（`resolveHostShellPath` 修复只作用于 agent 会话的 bash 工具，repro runner 不经过它）。三次真实 run 均用 `.cjs` 未触发；容器模式天然免疫（镜像里的 bash 是真 POSIX bash，`node:24-slim` 自带）。
2. **解释器可用但版本不符**：预检只验存在性不验版本，版本漂移风险由镜像要求（与 repo 运行时一致）约束，不重复建设。
3. `--version` 探测依赖解释器遵循惯例支持该 flag——node/python/bash 均支持；引入新解释器时需确认。
