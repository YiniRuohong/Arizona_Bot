---
name: epic
description: "Orchestrate long-running engineering projects or deep technical investigations using a nanolize-inspired 4-phase deterministic loop: Freeze spec & baseline checks -> Parallel DAG Build with Stay-Nano discipline -> Evidence-backed Verify & bounded rework -> Converge. Progress animates live in the chat UI."
allowed-tools:
  - Bash
  - Read
  - Write
  - Task
description-zh: "长期大工程引擎：按 Freeze 冻结规范 → 并行 DAG Nano 构建 → 真实证据验证与自动返工 → Converge 收敛推进，并在聊天区以 GPU 动效实时展示进度"
description-ja: "長期大規模プロジェクト実行：仕様凍結 → 並列DAG Nano実装 → 実証ベース検証・自動リワーク → 収束の4フェーズで進行し、チャットUIにリアルタイム表示"
---

# Epic Skill (`/epic`)

Run complex, long-running engineering builds, migrations, or deep technical investigations (architecture audits, reverse engineering, multi-module features, simulation pipelines) using a **4-phase deterministic state machine** (`Freeze → Build → Verify → Converge`). All state persists under `<workspace>/.alma/epic/` so work survives restarts, stays auditable, and drives the live GPU-animated Epic dashboard above the chat composer.

## Four Signature Pillars (What Makes Epic Mode Different)

1. **Freeze First — Activate the Live Dashboard Immediately**: Never dive straight into 50 ad-hoc commands. After a brief reconnaissance (≤2 quick inspection commands if needed), initialize the DAG (`alma epic init`) and freeze the spec (`alma epic freeze`) so the live animated progress panel lights up immediately and scope cannot drift.
2. **DAG Parallel Wave Fan-Out**: Whenever `alma epic claim` or `<active_epic>` reports multiple independent `ready` tasks (`parallelReadyTaskIds`), claim them concurrently with distinct `--worker <label>` names (e.g., `--worker parser`, `--worker ui`, `--worker tests`) and fan them out in parallel via `Task` subagents (or isolated git worktrees). The live UI displays all active parallel workers simultaneously.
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

### Phase 2 — Build (Parallel Wave Fan-Out or Sequential)

Claim the next ready (or rework) task with a descriptive worker label:
```bash
alma epic claim --worker main
```
- **Parallel Waves**: If `parallelReadyTaskIds` is non-empty, claim each independent task with its own `--worker <role>` and dispatch concurrent `Task` subagents so independent milestones/tasks run in parallel.
- **Stay Nano**: Keep every deliverable minimal, focused, and free of speculative abstractions or dead code.
- Submit an honest implementation/findings report as soon as a task finishes:
  ```bash
  alma epic submit T1 --report "Implemented X; changed files: ..."
  ```

### Phase 3 — Verify & Bounded Rework Loop

Run real verification commands (builds, unit tests, typecheck, lint, or domain-specific inspection/validation scripts), then record structured JSON evidence:
```bash
alma epic verify T1 --checks '[{"name":"unit","command":"pnpm vitest run","passed":true,"exitCode":0,"durationMs":420,"summary":"12/12 passed"}]'
```
- **All passed**: Task becomes `done`, verified check counters increment live, and dependent tasks unlock automatically.
- **Any failed**: Task enters `rework` (or `escalated` at `maxReworkCycles`). Re-claim it (`alma epic claim --task T1 --worker fix-T1`), fix the exact root cause, resubmit, and re-verify.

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
