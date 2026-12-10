# IssuePilot

**Issue in, fix PR out.** A GitHub issue auto-fix bot built on the
[pi coding agent SDK](https://github.com/earendil-works/pi). Point it at a bug
issue; it understands the issue, reproduces the bug, locates the root cause,
applies a minimal fix, verifies it against the test suite, and opens a draft
pull request — reporting progress on the issue along the way.

```
GitHub Issue ──> [worker: clone -> AgentSession] ──> [delivery: branch -> draft PR -> issue comments]
                   ^ one-shot (`run`) or webhook trigger (`serve`: label an issue, serial queue)
```

## Behavior boundaries

- **Never pushes to the default branch. Never merges.** The agent commits on a
  dedicated `issuepilot/issue-<n>` branch (one branch per issue: reruns
  force-push the same branch, so an open PR picks up the new commits; its title
  and body keep the text from the first run); the worker opens a **draft** PR
  for human review.
- **The agent cannot touch GitHub.** A tool-call safety gate blocks `git push`,
  `gh` mutations, `sudo`, piped shell downloads, and destructive deletes; the
  blocked commands are recorded in the run record. The worker's GitHub token
  stays in the worker process and is injected per `gh`/`git` call; every agent
  tool — host bash and container exec alike — receives an environment with
  worker credentials filtered out.
- **The gate is a speed bump, not a boundary.** The safety gate is plain
  string matching on the agent's bash commands, so indirection bypasses it: a
  script written to disk and executed, interpreters like `node -e`, encoded
  pipelines. It exists to catch accidents, not to contain a misbehaving
  model. The hard boundary is per-run container isolation: every tool the
  agent session runs — bash, read, edit, write, grep — plus the repro and
  suite reruns execute inside a dedicated Docker container with only the
  worktree mounted (`ISSUEPILOT_EXEC_IMAGE`, required for `run` and `serve`).
  `run` has one explicit opt-out, `--allow-host-exec`, which accepts running
  untrusted issue content with the worker's own file permissions; running the
  whole bot in Docker adds a second layer (see below).
- **The agent worktree is untrusted.** After the session only file content is
  copied into a fresh clone at the base commit; the commit, evidence reruns, and
  the push happen there. Hooks, config rewrites, and index state written by the
  agent or its repro script never reach the host git commands.
- **Budgeted.** Each run has a spend cap and a wall-clock cap. Spend is computed
  by the worker from token usage and catalog rates; models without pricing fall
  back to a raw token cap. When either cap is hit the session is aborted and
  the issue receives a comment instead of silence.
- **Fails loudly.** When the bug cannot be reproduced or verified, the bot
  comments the concrete reason on the issue (`cannot_reproduce`,
  `tests_failed`, ...) rather than opening a speculative PR.
- **Verifies the suite itself.** Before opening a PR the worker reruns the
  project test suite (`npm test`). A suite that passed at the base commit but
  fails on the fix rejects the PR as `tests_failed`; a suite already red at
  base is recorded as a pre-existing condition, not this fix's fault. Repos
  without a test script skip this check.
- **Keeps diffs reviewable.** Before any push the worker caps the change
  surface at 150 lines and 5 files; anything bigger is rejected as
  `diff_too_large` and handed back to a human with the worktree preserved.
  The `.issuepilot/` repro evidence is excluded from the caps (a diff that only
  adds the repro script is rejected).
- **Claiming is visible.** On start the bot assigns the issue to itself and
  posts the six-phase fix plan, so every run is observable from the issue.

## Quick start

Requires Node 24+, git, and the [gh CLI](https://cli.github.com/) authenticated
(`gh auth login`) or a `GITHUB_TOKEN` with repo access.

```bash
npm install --ignore-scripts

# one-shot run against a public repo
GITHUB_TOKEN=ghp_... \
ISSUEPILOT_EXEC_IMAGE=node:24-slim \
ISSUEPILOT_MODEL=anthropic/claude-sonnet-4-5 \
ISSUEPILOT_API_KEY=sk-... \
npm start -- run owner/repo#42
```

`ISSUEPILOT_EXEC_IMAGE` is required: the agent's file tools and the evidence
reruns must not run with the worker's own permissions. For a throwaway local
run against a repository you trust, `--allow-host-exec` (or
`ISSUEPILOT_ALLOW_HOST_EXEC=1`) accepts host execution explicitly.

Output: a draft PR URL on stdout, a run record in `runs/`, and progress
comments on the issue.

### Webhook trigger (`issuepilot serve`)

Instead of one-shot runs, `serve` listens for GitHub webhooks and fixes
issues automatically: label an issue and a run starts. It is a webhook
receiver, not a full GitHub App — the webhook secret is the trust anchor, so
only deliveries GitHub signed with your secret can trigger a run. `serve`
refuses to start without `ISSUEPILOT_EXEC_IMAGE`: untrusted scripts must never
execute on the webhook host.

```bash
ISSUEPILOT_WEBHOOK_SECRET=... \
GITHUB_TOKEN=ghp_... \
ISSUEPILOT_MODEL=anthropic/claude-sonnet-4-5 \
ISSUEPILOT_API_KEY=sk-... \
issuepilot serve            # listens on :8080, POST /webhook
```

Point a repository webhook at `http://<host>:8080/webhook` (content type
`application/json`) with the same secret. Only one delivery shape triggers a
run: an `issues` event with action `labeled`, where the added label is the
trigger label (`issuepilot` by default) and the issue is open. Runs go
through a serial in-process queue — one fix at a time; a duplicate trigger
for an issue that is already queued or running is ignored. Every delivery must
carry GitHub's `x-github-delivery` header: a repeated delivery ID is ignored
even after its run finished (the last 1024 IDs are remembered). Set
`ISSUEPILOT_ALLOWED_REPOS` to restrict which repositories may trigger a run
when one secret is shared across several. Re-labeling an issue after a
finished run is a legitimate rerun (the bot never labels issues itself, so
there is no self-trigger loop). `GET /healthz` reports liveness and the
currently active runs. On shutdown the server stops accepting deliveries and
lets queued and in-flight runs finish.

### Configuration

Configuration comes from environment variables, or from a `.env` file in the
working directory (copy [`.env.example`](.env.example) and fill in values).
The file is loaded by the CLI when present and gitignored so secrets stay
out of git; variables already set in the environment win, and blank
placeholders stay unset.

| Variable | Default | Meaning |
|---|---|---|
| `ISSUEPILOT_MODEL` | pi settings default | `provider/model-id`, e.g. `anthropic/claude-sonnet-4-5` |
| `ISSUEPILOT_API_KEY` | pi stored auth | API key for the model's provider |
| `ISSUEPILOT_BUDGET_USD` | `0.5` | Spend cap per run for models with catalog pricing; aborts the session when exceeded |
| `ISSUEPILOT_BUDGET_TOKENS` | `500000` | Token cap per run when the model has no catalog pricing (worker-computed fallback; counts cached prompt reads too, so multi-turn pi sessions need headroom) |
| `ISSUEPILOT_TIMEOUT_MINUTES` | `60` | Wall-clock cap per run |
| `ISSUEPILOT_SUITE_TIMEOUT_MINUTES` | `10` | Wall-clock cap for the worker's test-suite rerun before delivery |
| `ISSUEPILOT_TEST_COMMAND` | auto-detected | Explicit whitespace-separated suite command (e.g. `python -m pytest -q`); shell metacharacters are rejected. Auto-detection covers `package.json` `test`, pytest configs, and a Makefile `test` target |
| `ISSUEPILOT_SETUP_COMMAND` | unset | Optional setup/dependency command run in each evidence snapshot before the suite (e.g. `npm ci`); same whitespace/metacharacter rules as `ISSUEPILOT_TEST_COMMAND` |
| `ISSUEPILOT_COMMENT` | `1` (`0` disables) | Post progress comments to the issue |
| `ISSUEPILOT_RUNS_DIR` | `runs` | Directory for run records |
| `ISSUEPILOT_WORK_DIR` | `work` | Directory for task worktrees |
| `ISSUEPILOT_CLEANUP_WORKTREES` | `1` (`0` keeps them) | Remove worktrees of successful and budget-aborted runs; failed runs always keep theirs for inspection |
| `ISSUEPILOT_GIT_PROTOCOL` | `https` (`ssh` uses local keys) | Transport for clone and push |
| `ISSUEPILOT_EXEC_IMAGE` | required (`run`, and `serve` unless host-exec opted in) | Docker image for per-run full-session isolation: every agent tool (bash, read, edit, write, grep) and the repro/suite reruns execute inside a container with the worktree mounted. `run` and `serve` may opt out with `--allow-host-exec` |
| `ISSUEPILOT_ALLOW_HOST_EXEC` | unset | Set to `1` to allow `run`/`serve` without a container image; untrusted issue content then runs as the worker user. For `serve`, only opt in when the server itself runs in a container (see single-container deploy) |
| `ISSUEPILOT_SHELL_PATH` | auto-detected on Windows | Explicit `bash.exe` for host-mode commands; use when Git Bash lives in a custom location and pi would otherwise pick the WSL shim |
| `ISSUEPILOT_WEBHOOK_SECRET` | unset (required for `serve`) | Shared secret webhook deliveries are HMAC-verified against; the trust anchor of the trigger |
| `ISSUEPILOT_WEBHOOK_PORT` | `8080` | Port for `issuepilot serve` |
| `ISSUEPILOT_TRIGGER_LABEL` | `issuepilot` | Issue label that triggers a run in `serve` |
| `ISSUEPILOT_ALLOWED_REPOS` | unset (all) | Comma-separated `owner/repo` allowlist for `serve` deliveries |
| `ISSUEPILOT_GITHUB_TOKEN` | `GITHUB_TOKEN` | Worker-held GitHub token for comments, push, and PR creation; scrubbed from the agent environment |

CLI flags override the environment: `--model`, `--budget-usd`,
`--timeout-minutes`, `--exec-image`, `--allow-host-exec`, `--no-comment`, and
for `serve`: `--port`, `--label`, `--exec-image`, `--allow-host-exec`.

### Docker sandbox

Two isolation layers, strongest first (the third item below is the `serve`
deployment recipe):

1. **Per-run container isolation** — `ISSUEPILOT_EXEC_IMAGE` (or
   `--exec-image`) points at a Docker image that has a POSIX shell, git, and the
   repo's runtime dependencies; it is required for `run` and `serve`. Every run
   starts a dedicated container with
   the worktree mounted at `/work`; every tool the agent session runs — bash
   via `docker exec`, and read/edit/write/grep through container-backed
   operations (`cat`, stdin-piped writes, in-container `rg`/`grep`) —
   executes there, as do the worker's repro-script and test-suite reruns
   (untrusted code, so it must not touch the host). Commands the gate misses
   — or a `git push` — hit the container, not the host. File tool arguments
   travel as raw argv or positional shell parameters, never interpolated, so
   agent-controlled text cannot inject into the worker's commands; paths are
   translated host→`/work` and rejected outside the worktree. The gate stays
  on as a second layer. Worker credentials — the API key, GitHub token, and
  webhook secret — never enter the container: the session stays in the worker
  process, and every `docker exec` environment is filtered before it reaches
  argv. If a container command hits its timeout, the container is force-removed
  (killing the exec process inside it) and later commands are refused — a
  `docker exec` kill alone would leave the untrusted script writing to the
  mounted worktree.

2. **Whole-bot container** — run the entire bot in a container
   with no host access:

```bash
docker build -t issuepilot .
docker run --rm \
  -e GITHUB_TOKEN -e ISSUEPILOT_MODEL -e ISSUEPILOT_API_KEY \
  -e ISSUEPILOT_EXEC_IMAGE=node:24-slim \
  -v issuepilot-runs:/app/runs \
  -v /var/run/docker.sock:/var/run/docker.sock \
  issuepilot run owner/repo#42
```

Image requirements: POSIX shell, git, and the repo's runtime dependencies.
`rg` (ripgrep) is recommended for the grep tool — without it the container
falls back to plain `grep -rn`, which ignores `.gitignore`.

Per-run containers drop all capabilities, set `no-new-privileges`, and bound
process count and memory; on Linux they run as the worker's uid/gid so files in
the mounted worktree stay removable. Only `PI_*` session variables are passed
into `docker exec` — the image's own `PATH`/`HOME` are used, so a Windows host
driving a Linux container does not leak a Windows PATH.

The bot image runs as `pilot`. On Linux `/var/run/docker.sock` is
`root:docker` mode `0660`, so mounting it as-is is not enough: add
`--group-add "$(getent group docker | cut -d: -f3)"` to the `docker run` calls
below, or (stronger) front the socket with a proxy. Mounting the socket grants
the bot root-equivalent control of the host Docker daemon.

3. **Deploying `serve`** — the same image runs the webhook service as a
   long-lived container:

```bash
docker build -t issuepilot .
docker run -d --name issuepilot-serve \
  -p 8080:8080 \
  -e ISSUEPILOT_WEBHOOK_SECRET=... \
  -e GITHUB_TOKEN -e ISSUEPILOT_MODEL -e ISSUEPILOT_API_KEY \
  -e ISSUEPILOT_EXEC_IMAGE=node:24-slim \
  -v issuepilot-runs:/app/runs \
  -v /var/run/docker.sock:/var/run/docker.sock \
  issuepilot serve
```

Point the repository webhook at `http://<host>:8080/webhook` (content type
`application/json`, the same `ISSUEPILOT_WEBHOOK_SECRET`). In production,
terminate TLS in front of the service: the signature proves who sent the
payload, not that it was private in transit. `GET /healthz` serves liveness
checks and reports `{ status, active }` — a count only. The queue is in-process:
depth is capped at 100 (a full queue answers 503), and a restart drops queued
deliveries, so re-label or re-deliver an issue to retrigger it. `docker logs
issuepilot-serve` shows per-delivery decisions (triggered / ignored / rejected)
and run progress.

### Single container, one repository (`docker compose`)

For a simpler deployment where the bot container itself is the isolation
boundary — no Docker socket, no per-run sibling containers — use the included
compose file. It runs one long-lived `serve` service restricted to a single
repository via `ISSUEPILOT_ALLOWED_REPOS`:

```bash
cp .env.example .env   # fill GITHUB_TOKEN, ISSUEPILOT_API_KEY, MODEL, WEBHOOK_SECRET, REPO
docker compose up -d --build
docker compose logs -f issuepilot
```

Set `ISSUEPILOT_REPO=owner/repo` and `ISSUEPILOT_WEBHOOK_SECRET` in `.env`, and
point that repository's webhook at `http://<host>:8080/webhook`. `compose.yml`
sets `ISSUEPILOT_ALLOW_HOST_EXEC=1` and deliberately leaves the per-run image
unset: agent tools run inside this container as the unprivileged `pilot` user,
with no mount of the host Docker socket. This trades the stronger nested
container boundary for a single deployable unit — safe only because the whole
bot is already containerized and its credentials are filtered from every agent
tool environment. If you need the stronger boundary, use the socket-based
recipe above instead. `runs/` and `work/` are named volumes, so run records and
worktrees survive `docker compose down` (without `-v`).

## Run records

Every run writes one JSON file to `runs/` (gitignored): status
(`pr_opened` / `failed` / `budget_exceeded`), failure category, session
start/finish timestamps,
token usage and cost, blocked commands, the PR link, the worker-rerun
reproduction evidence, the worker-rerun test-suite evidence, the `git diff
--stat` of the delivered fix, and `baseCommit`
— the commit the clone started from, which `issuepilot replay` uses to
redo a historical run at its exact baseline.

## Replay

Re-run a historical run at its recorded base commit — a dry run for fair
A/B comparisons after changing the prompt, model, or budget:

```bash
issuepilot replay <run-id> [--model provider/model-id] [--budget-usd 0.5] [--timeout-minutes 60] [--exec-image image] [--allow-host-exec]
```

The replay fetches the original `baseCommit` by SHA (so it can be far behind
the default branch), runs the identical pipeline — same session, safety
gate, and repro/suite verification — and prints a side-by-side report
(verdict, diff stat, cost, tokens, model). It never comments, pushes, or
opens a PR; `pr_opened` on a replay record means "the gates passed and a PR
would have been opened", marked by `replayOf` and excluded from `eval` by
default (`--include-replay` inspects them). Model precedence is
`--model` > `ISSUEPILOT_MODEL` > the original run's model, so both "same
config, new prompt" and "swap the model" comparisons work. Two caveats: the
issue text is fetched live, so edits made after the original run are not
replayed, and records without a `baseCommit` (early runs) cannot be replayed.

## Eval

Aggregate run records into quality metrics — PR open rate, failure mix,
spend, per-model breakdown:

```bash
issuepilot eval [--repo owner/repo] [--model provider/model-id] [--since YYYY-MM-DD] [--include-replay]
```

`infra_error` runs are excluded from the rates (worker plumbing failures say
nothing about fix quality); an `other` share above 10% is flagged as a
missing failure category. Records written before run records carried a
`schemaVersion` are reclassified from canonical outcome prefixes on read
(e.g. `Worker error:` → `infra_error`, `Budget exceeded` → `budget`), so old
infrastructure failures no longer inflate the `other` share. `--since` keeps
runs started on or after the given local date. The report also prints token
totals (input/output/cache read/write) and the cache-read share; spend is
worker-computed, so unpriced models contribute `$0` — compare tokens when
pricing is missing.

## Architecture

```
src/
├── cli.ts            # `issuepilot run owner/repo#42` / `serve` / `eval` / `replay`
├── serve.ts          # webhook server: HMAC-verified deliveries -> serial queue -> runIssue
├── webhook.ts        # pure trigger logic: signature verification + labeled-issue decision
├── queue.ts          # in-process serial task queue with duplicate-trigger dedupe
├── replay.ts         # replay run-id validation + side-by-side comparison report
├── worker.ts         # pipeline: clone -> session -> delivery; budget, events, run record
├── config.ts         # env + flag resolution, `owner/repo#42` parsing
├── runs.ts           # run record data layer (run writes, eval reads)
├── command-run.ts    # shared runner contract: host execFile vs container docker-exec adapters
├── container.ts      # per-run container lifecycle (streaming exec, captured argv run, rg probe)
├── container-fs.ts   # container-backed read/edit/write operations + in-container grep tool
├── eval.ts           # aggregate run records into PR open rate / failure mix / spend
├── diffguard.ts      # change-surface caps (150 lines / 5 files) before push
├── suite.ts          # worker rerun of the project test suite before push
├── git.ts            # clone/branch/commit/push plumbing (token via env-scoped credential helper)
├── agent/
│   ├── prompt.ts     # six-phase system prompt + RESULT contract
│   └── session.ts    # AgentSession wiring: inline extensions, tool set, model runtime
├── safety/
│   ├── gate.ts       # pure bash-command blocklist rules
│   └── extension.ts  # tool_call interception registered as an inline extension
├── github/api.ts     # gh CLI wrapper: issue read, comments, draft PRs
└── web-tools/        # vendored fetch/search tools (SSRF-guarded, size-capped)
```

Built on pi (`@earendil-works/pi-coding-agent`): the session runs the built-in
`read`/`bash`/`edit`/`write`/`grep`/`todo` tools plus the vendored `fetch` and
`search` web tools. The safety gate and web tools are loaded as inline
extensions — no pi core code is modified. With `ISSUEPILOT_EXEC_IMAGE` set,
pi's own tool definitions are reused with container-backed operations
injected, so the agent sees identical tools while their I/O lands in the
container.

## Known limitations

- **Failure discipline is model-dependent.** When an issue cannot be
  reproduced, weaker models may still commit speculative fixes despite the
  fail-closed reproduction gate in the prompt. Measure per-model behavior with
  the eval harness (P3); stronger models follow the contract more reliably.
- **Container image and worktree dependencies.** The per-run image must hold
  the repo's toolchain (node/python, project dependencies). Evidence runs in a
  fresh snapshot of the clone, so dependencies must already be installed there
  or installable by the suite; otherwise the run ends as `suite_not_runnable`
  instead of opening a PR. Without `rg`, grep falls back to `.gitignore`-unaware
  `grep -rn`.

## Roadmap

- **P2** — done: webhook trigger + task queue (`issuepilot serve` listens for
  labeled issues; no full GitHub App needed — the webhook secret is the trust
  anchor).
- **P3**: scale up per-model eval measurements with the harness.

## Development

```bash
npm run check      # tsc --noEmit + biome lint
npm run test:fast  # pure-logic tests (gate, diffguard, usage, runs, ssrf, outcome, prompt, webhook, queue, serve) — seconds
npm test           # everything, including real-git/npm integration tests — minutes
```

CI (`.github/workflows/ci.yml`) runs `check` + `test` on Node 24, plus the
gated real-docker suite in a separate job.
