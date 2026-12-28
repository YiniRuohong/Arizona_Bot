---
name: epic
description: "Orchestrate long-running engineering projects or deep technical investigations using a nanolize-inspired 4-phase deterministic loop: Freeze spec & baseline checks -> Parallel DAG Build with Stay-Nano discipline -> Evidence-backed Verify & iterative rework -> Converge. Progress animates live in the chat UI."
allowed-tools:
  - Bash
  - Read
  - Write
description-zh: "长期大工程引擎：按 Freeze 冻结规范 → 并行 DAG Nano 构建 → 真实证据验证与自动返工 → Converge 收敛推进，并在聊天区以 GPU 动效实时展示进度"
description-ja: "長期大規模プロジェクト実行：仕様凍結 → 並列DAG Nano実装 → 実証ベース検証・自動リワーク → 収束の4フェーズで進行し、チャットUIにリアルタイム表示"
---

# Epic Skill (`/epic`)

Run complex, long-running engineering builds, migrations, or deep technical investigations (architecture audits, reverse engineering, multi-module features, simulation pipelines) using a **4-phase deterministic state machine** (`Freeze → Build → Verify → Converge`). All state persists under `<workspace>/.alma/epic/` so work survives restarts, stays auditable, and drives the live GPU-animated Epic dashboard above the chat composer.

## Automatic runs

For explicitly scoped writes the server runs two builders in separate project copies. Equal contents skip voting. Otherwise fresh judges compare anonymous candidates with the original. Two votes select a winner, a split keeps the original and sends the findings back. Inspect .alma/epic/ballots for receipts. The auditor must run each frozen command exactly with Bash in the foreground, printing a single numeric value. The server reads the tool output and exit code directly.

When the server injects <automatic_epic>, the scheduler is already running. Report the current stage, frozen numeric targets, measured values and outstanding findings. Let the server run the independent planner, builders, reviewers and final auditor. Do not execute the manual commands below. Repairs have no round limit. A paused run needs its blocker resolved and explicit resume. A successful audit is required for completion.

## Manual runs only

## Four Signature Pillars (What Makes Epic Mode Different)

1. **Freeze First — Activate the Live Dashboard Immediately**: Never dive straight into 50 ad-hoc commands. After a brief reconnaissance (≤2 quick inspection commands if needed), initialize the DAG (`alma epic init`) and freeze the spec (`alma epic freeze`) so the live animated progress panel lights up immediately and scope cannot drift.
2. **Lead → builders → integration → fresh review**: The owner thread runs the scheduler. Only the owner submits and verifies results. Use the Lead children returned by dispatch, and keep the number of concurrent jobs within workspace limits.
3. **Evidence-Backed Verification Gate & Bounded Rework**: Never mark a task `done` from intuition. Every `alma epic verify` check MUST include real evidence (`command`, `exitCode`, `durationMs`, `summary` — rubber-stamp checks without evidence are rejected). Any failed check automatically opens a scoped `rework` cycle with the exact failure summary injected into the next claim (escalating transparently at `maxReworkCycles`).
4. **Live Mid-Flight Steering**: Freezing stops AI drift, never human course corrections. Always honor `USER STEERING DIRECTIVES` injected via `<active_epic>` (from the UI's Steer/Prioritize/Skip/Pause controls or `alma epic steer` / `amend`).

## Workflow

### Phase 1 — Freeze

1. Do at most a quick workspace peek (if needed) to ground milestones in real files/artifacts.
2. Write an `epic.json` manifest (milestones, tasks with `deps`, `acceptance`, `nanoRules`, `baselineChecks`, and `maxReworkCycles`) and initialize:
   ```bash
   alma epic init --file epic.json
   ```
   (Use `alma epic template` if you want a starter JSON, or `alma epic archive` first if a previous completed epic exists.)
3. Write a concise frozen specification markdown (`spec.md` covering invariants, non-goals, boundaries, and acceptance) and freeze it:
   ```bash
   alma epic freeze --spec spec.md
   ```
   This computes a SHA-256 `specHash`, locks the manifest, and transitions the live UI from `Freeze` into `Build`.

Give each task a concrete acceptance contract and `writes` (literal workspace-relative files/directories, e.g. `["src/parser", "tests/parser.test.ts"]`). Use `[]` for read-only research. Omitted scope reserves the whole workspace. Exact file entries are fingerprinted at submit and checked again at verification. Directory entries only reserve write scope. Use dependencies for shared inputs and a separate integration task for cross-component changes. For `worktree: true` use manual `alma epic claim --task T1`, create an isolated checkout yourself and integrate before submission.

### Phase 2 — Dispatch and integrate

Run `alma epic dispatch --limit 3 --json` from the owner chat. Set a lower limit if required. This starts real Lead child threads, prioritizing reviews, repairs and then ready tasks. Use `alma lead wait '#1' '#2'` with the returned numbers, then inspect each report against its contract and integrate the changes. Check `alma epic status --json` on resume and after steering. Join existing assignments before starting more work. If startup is interrupted, inspect `alma lead status` and resolve the old child before reopening its task. A paused scheduler prevents further progress, running children need separate coordination.

```bash
alma epic submit T1 --attempt BUILDER_ATTEMPT --report report.md
alma epic dispatch --limit 3 --json
```

### Phase 3 — Independent verification and bounded repair

The second dispatch starts fresh isolated reviewers for submitted builds. Wait for their replies. Inspect the actual evidence and run missing checks yourself. Record the reviewer attempt returned by dispatch, distinct from the builder attempt. Manual claims omit both attempt flags and need direct verification by the lead.

```bash
alma epic verify T1 --attempt REVIEWER_ATTEMPT --checks '[{"name":"unit","command":"pnpm vitest run","passed":true,"exitCode":0,"durationMs":420,"summary":"12/12 passed"}]'
```

Include every declared milestone `verifyGates` name and exact command when closing its last task. A failure routes the finding back into the next build contract. Repeat dispatch, integration and verification until finished. On escalation, surface the failed checks and get a decision. For final convergence supply every declared `baselineChecks` name and exact command. Never invent an exit code.

### Phase 4 — Converge

Once every milestone is `done`, run the full `baselineChecks` suite and converge:
```bash
alma epic converge --checks '[{"name":"typecheck","command":"pnpm typecheck","passed":true,"exitCode":0,"summary":"0 errors"}]' --summary "All milestones and baseline checks green."
```
Optionally archive a finished epic before starting a new one:
```bash
alma epic archive
```

## Steering & Mid-Flight Adjustments

Whenever the user adjusts direction, reprioritizes, adds scope, or drops tasks mid-epic:

```bash
# Record a direction pivot (increments revision, updates specHash, injected into every future turn)
alma epic steer "Switch caching layer to Redis and prioritize auth middleware first"

# Atomically amend milestones/tasks (validated for DAG acyclicity before saving)
alma epic amend --reason "Pivot to Redis" --ops '[
  {"op":"skip_task","taskId":"T1","reason":"Replaced by Redis"},
  {"op":"prioritize_task","taskId":"T2"},
  {"op":"update_task","taskId":"T3","title":"Wire Redis middleware"},
  {"op":"add_task","milestoneId":"M2","task":{"id":"T4","title":"Redis health check","instructions":"Add ping check"}}
]'

# Quick single-task adjustments
alma epic prioritize T2
alma epic skip T1 --reason "No longer needed"
alma epic reopen T1
```

## Inspection & Controls

```bash
alma epic status                 # Pretty phase & milestone tree (add --json for raw snapshot)
alma epic pause --reason "..."   # Pause progression safely
alma epic resume                 # Resume progression
```
