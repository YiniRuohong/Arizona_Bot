---
name: epic
description: "Orchestrate long-running engineering projects using a nanolize-inspired 4-phase deterministic loop: Freeze spec & baseline checks -> Build with Stay-Nano discipline -> Verify with real command evidence & bounded rework -> Converge. Progress animates live in the chat UI."
allowed-tools:
  - Bash
  - Read
  - Write
  - Task
description-zh: "长期大工程引擎：按 Freeze 冻结规范 → Nano 极简构建 → 确定性验证与自动返工 → Converge 收敛推进，并在聊天区实时动画展示进度"
description-ja: "長期大規模プロジェクト実行：仕様凍結 → Nano最小実装 → 決定的検証・自動リワーク → 収束の4フェーズで進行し、チャットUIにリアルタイム表示"
---

# Epic Skill (`/epic`)

Run complex, long-running engineering work using a **4-phase deterministic state machine** inspired by `NVlabs/nanolize` (`Freeze → Build → Verify → Converge`). All state persists under `<workspace>/.alma/epic/` so work survives restarts, stays auditable, and drives the animated Epic progress indicator live in the chat UI.

## Core Doctrine (Start Nano. Stay Nano. Verify Everything.)

1. **Freeze before coding**: Never write production code until the goal, invariants, non-goals, baseline regression checks, and milestone DAG are frozen (`alma epic freeze`).
2. **Stay Nano**: Keep every module minimal, focused, and free of speculative abstractions or dead code.
3. **Deterministic Verification**: Never claim a task is done from intuition. Run real commands (build, unit tests, typecheck, lint, or domain-specific simulation/inspection scripts) and record authentic pass/fail results via `alma epic verify`.
4. **Bounded Rework**: When a verification check fails, the engine automatically transitions the task to `rework` with the exact failure summary. Fix the root cause and re-verify until green (or escalate transparently to the user once `maxReworkCycles` is reached).

## Workflow

### Phase 1 — Freeze

1. Inspect the workspace and clarify any blocking ambiguities with the user.
2. Fetch the template if needed:
   ```bash
   alma epic template
   ```
3. Write an `epic.json` manifest (milestones, tasks with `deps`, `acceptance`, `nanoRules`, `baselineChecks`, and `maxReworkCycles`) and initialize:
   ```bash
   alma epic init --file epic.json
   ```
4. Write a concise frozen specification markdown (`spec.md` covering invariants, boundaries, and acceptance) and freeze it:
   ```bash
   alma epic freeze --spec spec.md
   ```
   This computes a SHA-256 `specHash`, locks the manifest, and transitions the Epic into `build`.

### Phase 2 — Build (Sequential or Parallel Fan-Out)

Claim the next ready (or rework) task:
```bash
alma epic claim --worker main
```
- You may claim multiple independent `ready` tasks concurrently and fan them out to `Task` subagents or isolated threads (`alma thread spawn` / `git worktree`).
- Implement the smallest clean change that satisfies the task's acceptance criteria and `nanoRules`.
- Submit an honest implementation report:
  ```bash
  alma epic submit T1 --report "Implemented X; changed files: ..."
  ```

### Phase 3 — Verify & Rework Loop

Run the real verification commands for the task, then record the structured JSON results:
```bash
alma epic verify T1 --checks '[{"name":"unit","command":"pnpm vitest run","passed":true,"exitCode":0,"durationMs":420,"summary":"12/12 passed"}]'
```
- **All passed**: Task becomes `done` and dependent tasks unlock automatically.
- **Any failed**: Task enters `rework` (or `escalated` at `maxReworkCycles`). Re-claim it (`alma epic claim --task T1`), fix the exact failure, resubmit, and re-verify.

### Phase 4 — Converge

Once every milestone is `done`, run the full `baselineChecks` suite and converge:
```bash
alma epic converge --checks '[{"name":"typecheck","command":"pnpm typecheck","passed":true,"exitCode":0}]' --summary "All milestones and baseline checks green."
```
Optionally archive a finished epic before starting a new one:
```bash
alma epic archive
```

## Steering & Mid-Flight Adjustments

Freezing prevents accidental AI drift, **not** intentional human course corrections. Whenever the user adjusts direction, reprioritizes, adds scope, or drops tasks mid-epic:

```bash
# Record a direction pivot (increments revision, updates specHash, injected into future claims)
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
