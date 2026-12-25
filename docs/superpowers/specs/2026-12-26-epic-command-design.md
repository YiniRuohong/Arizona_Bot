# `/epic` Command — Long-Running Engineering Orchestrator & Animated Progress UI

**Date:** 2026-12-26
**Status:** Draft (awaiting approval)
**Repository:** Arizona_Bot (Alma)

---

## 1. Intent & Why

Bring the core engineering methodology of `NVlabs/nanolize` (and its `code2video-rally` production workflow) directly into Arizona_Bot's regular chat via a new `/epic` slash command.

Long-running engineering tasks (multi-module features, large migrations, infrastructure rewrites, procedural/simulation pipelines) frequently fail in ordinary chat sessions because:
1. Requirements and invariants drift over dozens of turns;
2. Agents accumulate bloated, over-abstracted code instead of staying lean (*Stay Nano*);
3. Verification is ad-hoc rather than a deterministic, evidence-backed gate;
4. Users lose visibility into which phase the project is in, what just failed verification, and how close the overall effort is to convergence.

`/epic` solves this by pairing a **file-backed 4-phase deterministic state machine** (`Freeze → Build → Verify → Converge`, with bounded `Rework` loops) with an **intelligent, GPU-accelerated animated progress panel** rendered directly above the chat composer.

---

## 2. Goals, Non-Goals, Anti-Goals

### Goals
- **Chat-native trigger**: Typing `/epic <goal>` in regular Alma chat invokes the bundled `epic` skill through the existing composer slash picker (`desktop-native/internal/app/composer_slash.go`).
- **Faithful `nanolize` 4-phase lifecycle**:
  1. **Freeze**: Lock down scope, non-goals, acceptance criteria, baseline checks, and file/contract boundaries before writing implementation code.
  2. **Build**: Decompose into contract-bounded milestones/tasks with explicit *Stay Nano* constraints; support both sequential execution and optional parallel fan-out (`git worktree` / `alma thread spawn`).
  3. **Verify**: Run deterministic verification commands (builds, tests, linters, artifact/visual inspections) and store structured pass/fail evidence; failed gates automatically open a scoped **Rework** cycle.
  4. **Converge**: Confirm all acceptance criteria and baseline checks are green, summarize evidence, and archive cleanly.
- **Durable across restarts**: All state lives as human-inspectable files under `<workspace>/.alma/epic/`, owned by the creating thread.
- **Intelligent animated progress UI**: A dedicated MyGo indicator (`desktop-native/internal/app/epic_indicator.go`) stacked above the composer (automatically working on both native desktop and WASM Web UI) with smooth phase-track animation, rolling counters, smart status ticker, and an expandable milestone/verification drawer.
- **Skill-first compliance**: Zero new built-in AI tools; agents interact exclusively via `alma epic ...` CLI commands through `Bash`.

### Non-Goals
- Replacing or breaking `plan-weave` (`alma plan`) or `/swarm` (`electron/swarm/`). `/epic` is an independent engine that coexists cleanly.
- Adding new SQLite tables or migrations (workspace file storage under `.alma/epic/` avoids schema migration risk and keeps artifacts auditable in Git/filesystem).
- Building a separate full-screen page (like `/agents/legion`) in v1; v1 focuses on the in-chat animated progress panel above the composer.
- Adding React/Electron UI code (retired per `AGENTS.md` / `CLAUDE.md`).

### Anti-Goals (What Would Make This a Failure)
- **Pushing the chat away** (`postmortem/484`): An expanded Epic with 50–100 tasks overflowing the window without a height cap or scroll container.
- **Animation jank or flaky E2E screenshots**: Ignoring `cvIndPulseStill` or running unbounded timers when the indicator is hidden.
- **Fake completion**: Allowing a milestone to be marked `done` when required deterministic verify checks have not passed (unless explicitly bounded by `maxReworkCycles` and flagged as `escalated`).
- **Polluting thread message state**: Never touching `ThreadLedger` or overloading `thread_generating:false` (`CLAUDE.md` P0 rules).

---

## 3. Constraints & Historical Lessons

- **UI Surface**: `desktop-native/` (MyGo, GPU-drawn) only. Shared i18n keys live in `shared/locales/*.json` and `desktop-native/internal/i18n/locales/*.json`.
- **Skill-First**: Driven by `electron/skills/bundled/epic/SKILL.md` + `bin/alma` CLI + `electron/server.ts` REST routes.
- **Scroll & Height Cap (`postmortem/484`)**: Expanded task/milestone lists MUST use `ui.Scroll` capped at `cvIndListMax(c)` (≤ 1/3 window height) and auto-follow the active item via `cvIndBring` without fighting user scroll.
- **Deterministic E2E**: Respect `cvIndPulseStill` for all pulsing/shimmering animations so visual snapshot tests remain deterministic.
- **Dedicated Broadcast Event**: Server pushes `epic_update` over WebSocket (paralleling `plan_update`), never piggybacking on `thread_generating`.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs |
| --- | --- | --- |
| **A (Selected): Dedicated `epic` Engine + `/epic` Skill + Custom MyGo Animated Panel** | Pure TS engine (`electron/epic/`), `alma epic` CLI, bundled `epic` skill, `/api/epic/*` + `epic_update` WS event, and dedicated `epic_indicator.go` MyGo UI. | Cleanly models `Freeze → Build → Verify → Converge` + verification evidence + rework loops without polluting `plan-weave`; enables bespoke animated UI. Moderate surface area across backend, CLI, and Go UI. |
| **B: Extend `plan-weave`** | Add `mode: "epic"` fields to `plan.json` and upgrade `cvPlanWeave` animations. | Faster initially, but `plan-weave` is a single-item `claim → submit → review` loop; shoehorning Spec Freeze, multi-check verification evidence, and phase tracks muddies its semantics. |
| **C: Skill-only** | Add only `bundled/epic/SKILL.md` and reuse existing `todo`/`plan-weave` cards. | Minimal effort, but lacks deterministic state enforcement and cannot deliver the requested intelligent animated progress UI. |

**Why A was chosen**: Long-running engineering tasks need hard phase gates, structured verification evidence, and a dedicated progress visualization that surfaces phase transitions, active parallel work, and rework loops at a glance.

---

## 5. Architecture & Data Model

### 5.1 On-Disk Layout (`<workspace>/.alma/epic/`)

```text
<workspace>/.alma/epic/
├── manifest.json                 # Immutable-after-freeze spec, milestones, tasks, verify gates, nano rules
├── state.json                    # Live runtime state (phase, task statuses, rework counts, metrics, paused)
├── spec-freeze.md                # Human-readable frozen spec & baseline invariants
├── reports/
│   └── <taskId>.run-N.md         # Implementation & rework reports
└── verifications/
    └── <taskId>.verify-N.json    # Structured command exit codes, durations, stdout/stderr tails, pass/fail
```

### 5.2 State Machine (`electron/epic/core.ts` & `electron/epic/store.ts`)

- **Phases**: `freeze` → `build` → `verify` → `converge` (plus `completed` terminal state and `paused` boolean flag).
- **Manifest (`version: "alma-epic/v1"`)**:
  - `id`, `title`, `goal`, `ownerThreadId`, `createdAt`, `updatedAt`
  - `frozenAt?: string`, `specHash?: string` (SHA-256 of `spec-freeze.md` + frozen acceptance criteria)
  - `nanoRules: string[]` (e.g., avoid speculative abstractions, keep diffs scoped, verify before claiming done)
  - `baselineChecks: EpicCheckDef[]` (commands that must remain green throughout the epic)
  - `milestones: EpicMilestone[]`, where each milestone contains `id`, `title`, `deps[]`, `tasks[]`, and `verifyGates: EpicCheckDef[]`.
  - Each `EpicTask` has `id`, `title`, `instructions`, `acceptance[]`, `deps[]`, `worktree?: boolean`, `maxReworkCycles` (default `3`).
- **Task Statuses**: `pending | ready | in_progress | verifying | rework | done | blocked | escalated`.
- **Key Transitions**:
  - `init`: Creates draft manifest in phase `freeze`.
  - `freeze`: Writes `spec-freeze.md`, computes `specHash`, validates DAG (no cycles, valid refs), transitions phase to `build`.
  - `claim`: Claims one or more `ready` tasks (supports concurrent claims for parallel worktree/sub-thread execution; tracks `activeWorkers`).
  - `submit`: Records implementation report for a claimed task, transitions task to `verifying`.
  - `verify`: Records deterministic verification results (`checks[]` with `name`, `command`, `passed`, `exitCode`, `durationMs`, `summary`).
    - All checks pass → task becomes `done`; when all tasks in a milestone are `done`, milestone verify gates run.
    - Any check fails → increments `reworkCycles`, records failure evidence, transitions task to `rework` (if `reworkCycles >= maxReworkCycles`, marks `escalated` and surfaces an alert to the user).
  - `rework`: Re-claims a `rework` task with the exact failing verification evidence inlined.
  - `pause` / `resume`: Freezes or resumes progression without losing state.
  - `converge`: Validates all milestones are `done` (or explicitly acknowledged) and `baselineChecks` passed, transitions phase to `converge` → `completed`.
  - `archive`: Moves `.alma/epic/` to `.alma/epic-archive/<timestamp>-<slug>/`.

### 5.3 Backend API & WebSocket (`electron/server.ts`)

Mirroring `/api/plan/*`:
- `GET /api/epic?threadId=<id>` — Returns `EpicSnapshot` (`{ exists: false }` if none).
- `POST /api/epic/init` — Initialize draft epic (binds `ownerThreadId`).
- `POST /api/epic/freeze` — Freeze spec and enter `build` phase.
- `POST /api/epic/claim` — Claim next ready task(s) (optional `taskId` / `workerLabel`).
- `POST /api/epic/submit` — Submit task report.
- `POST /api/epic/verify` — Submit verification check results.
- `POST /api/epic/pause` / `POST /api/epic/resume` — Pause or resume.
- `POST /api/epic/converge` — Finalize epic.
- `POST /api/epic/archive` / `DELETE /api/epic` — Archive or clear.

Every state-mutating endpoint broadcasts:
```json
{
  "type": "epic_update",
  "threadId": "<ownerThreadId>",
  "snapshot": { ... }
}
```

### 5.4 CLI (`bin/alma`) & Bundled Skill (`electron/skills/bundled/epic/SKILL.md`)

- **CLI subcommands**: `alma epic template|init|freeze|status|claim|submit|verify|pause|resume|converge|archive`
- **Bundled Skill (`name: epic`)**:
  - Automatically appears in the chat composer `/` menu as `/epic` with localized descriptions (`description`, `description-zh`, `description-ja`).
  - Instructs the agent to follow the strict 4-phase protocol:
    1. Clarify/draft spec and run `alma epic init` + `alma epic freeze`;
    2. Execute tasks with *Stay Nano* discipline (minimal surface, no dead abstractions), optionally fanning out independent tasks via `alma thread spawn` / isolated git worktrees;
    3. Run real commands (`go test`, `vitest`, build, lint, or domain-specific scripts) and record authentic results via `alma epic verify`;
    4. Loop on `rework` automatically until green (or escalate clearly to the user if blocked);
    5. Run baseline regression checks and `alma epic converge`.

---

## 6. Intelligent Animated Progress UI (`desktop-native/`)

### 6.1 Integration Points
- **API client**: `desktop-native/internal/api/epic.go` (`CVIndEpic`, `CVIndEpicMilestone`, `CVIndEpicTask`, `CVIndEpicCheck`, `CVIndEpicUpdate`, plus `Client.CVIndEpic`, `Client.CVIndEpicPause`, `Client.CVIndEpicResume`).
- **Indicator stack**: Rendered in `cvIndAbove` (`desktop-native/internal/app/chatview_indicators.go`) directly above `cvPlanWeave` / `cvTodoList`, with its own file `desktop-native/internal/app/epic_indicator.go`.
- **Realtime updates**: Wired to `epic_update` WebSocket events (matching `plan_update`) plus thread-entry fetch with 5s dedupe.

### 6.2 Visual & Motion Design

```text
╭──────────────────────────────────────────────────────────────────────────╮
│ [◉] EPIC · <Title>              [Build]  (4/12)  ✓3  ↻1   [◎ 33%]  [▾]  │
│  ● Freeze ━━━ ● Build ━━━▶ ○ Verify ─── ○ Converge      [shimmer bar]   │
│  ⚡ Active: Implement auth token refresh · 2 workers · Last check: PASS  │
├──────────────────────────────────────────────────────────────────────────┤
│  (Expanded drawer — ui.Scroll, maxHeight = cvIndListMax(c))              │
│  ▾ M1 · Core Engine                                            2/2 ✓     │
│      ✓ T1  Freeze schema & baseline checks           [verify: 2/2 ✓]     │
│      ✓ T2  Pure state machine + DAG validator        [verify: 4/4 ✓]     │
│  ▾ M2 · Pipeline & UI                                          2/5 ●     │
│      ◉ T3  API routes & WS epic_update         [running · 12s]           │
│      ↻ T4  MyGo animated progress strip        [rework 1/3 · test fail]  │
│      ○ T5  i18n & E2E verification                                       │
│                                                  [⏸ Pause]  [↻ Refresh]  │
╰──────────────────────────────────────────────────────────────────────────╯
```

**Intelligent Animation Details (MyGo GPU-native)**:
1. **4-Stage Phase Track (`Freeze → Build → Verify → Converge`)**:
   - Smooth cubic-bezier (`ui.CubicBezier(.33, 1, .68, 1)`) progress bar interpolation whenever progress advances.
   - Active phase node renders a gentle breathing halo pulse (`cvIndPulseEase`, frozen at steady opacity when `cvIndPulseStill == true`).
   - While `generating` is active (or a task is `in_progress`/`verifying`), a subtle translucent shimmer sweep glides along the active progress segment.
2. **Rolling Metrics & Blur-Settle Title**:
   - Task ratio `(done/total)`, active worker count, and rework cycle count animate via `mgRoll`.
   - Active task title transitions smoothly via `mcBlurSettle` when switching tasks.
   - Circular completion ring (`mcProgressRing`) shifts smoothly from foreground accent to semantic green on `completed`, amber on `rework`/`paused`, and muted red on `escalated`.
3. **Context-Aware Smart Status Ticker**:
   - Automatically surfaces the single highest-signal status line:
     - Escalated / blocked warning (highest priority)
     - Active rework reason (which check failed and attempt `N/M`)
     - Active build/verify task + parallel worker badge + last verify result chip
     - Ready-to-converge or completed summary
4. **Bounded Expandable Drawer (`postmortem/484` safe)**:
   - Smooth height + opacity collapse (`cvIndCollapse`, 200ms).
   - Inside `ui.Scroll` capped at `cvIndListMax(c)` with `cvIndBring` auto-following the currently executing task (yielding immediately if the user scrolls/hovers).
   - Quick **Pause / Resume** button right in the drawer footer.

---

## 7. Verification Strategy

1. **Backend unit tests** (`electron/epic/core.test.ts`): DAG validation, `freeze` immutability & hash, concurrent `claim`, `verify` pass/fail → `rework` → `escalated` transitions, `pause`/`resume`, `converge`, and disk persistence reload.
2. **CLI & API integration tests**: Round-trip `/api/epic/*` endpoints and `epic_update` WS broadcast payload shape.
3. **Go UI & fence tests** (`desktop-native/internal/app/epic_indicator_test.go`):
   - Renders cleanly across all phases (`freeze`, `build`, `verify`, `rework`, `paused`, `escalated`, `completed`);
   - Stress-tested with **100 tasks** to verify height cap (`cvIndListMax`) and `ui.Scroll` compliance (`postmortem/484`);
   - Deterministic rendering under `cvIndPulseStill = true`;
   - Existing `sent_float_once_test.go` and `shared/lib/threadStateLedger.test.ts` remain green.
4. **Lint & Typecheck**: `pnpm typecheck`, `pnpm lint`, `pnpm exec vitest run`, `cd desktop-native && go test ./...`.

---

## 8. Left to the Builder

- Exact color alpha tuning for light/dark themes in `epic_indicator.go` (matching existing `theme.Palette` tokens in `chatview_indicators.go`).
- Exact `bin/alma` CLI help text formatting and error messages.
- Localization copy phrasing for `ja.json` and `ru.json` (alongside `en.json` and `zh.json`).
