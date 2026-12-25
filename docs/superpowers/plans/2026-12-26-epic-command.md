# `/epic` Command Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `/epic` slash command to Arizona_Bot that orchestrates long-running engineering projects with a `nanolize`-inspired 4-phase state machine (`Freeze → Build → Verify → Converge`), file-backed durability, `alma epic` CLI, bundled `/epic` skill, and an intelligent animated MyGo progress indicator above the chat composer.

**Architecture:** A pure TypeScript engine (`electron/epic/`) persists manifests, frozen specs, runtime state, reports, and verification results under `<workspace>/.alma/epic/`. `electron/server.ts` exposes `/api/epic/*` REST routes and broadcasts `epic_update` over WebSocket. Agents drive it strictly via `alma epic` CLI (`bin/alma`) guided by `electron/skills/bundled/epic/SKILL.md` (skill-first), while `desktop-native/` renders a GPU-animated MyGo progress card above the chat composer (`epic_indicator.go`) that works on both native desktop and WASM Web UI.

**Tech Stack:** TypeScript (Node / Express / Vitest), Bash CLI (`bin/alma`), Go + MyGo (`desktop-native/`), JSON i18n (`shared/locales/` & `desktop-native/internal/i18n/locales/`).

**Spec:** `docs/superpowers/specs/2026-12-26-epic-command-design.md`

## Global Constraints

- **UI Surface:** Every UI change lives in `desktop-native/` (Go + MyGo); never add React/Electron UI code.
- **Skill-First:** Never add built-in AI tools; agents interact exclusively through `alma epic ...` CLI via `Bash` and `electron/skills/bundled/epic/SKILL.md`.
- **No DB Migrations:** Epic state is workspace file-backed under `<workspace>/.alma/epic/`; do not alter SQLite schema.
- **Scroll & Height Cap (`postmortem/484`):** Expanded Epic task/milestone drawers MUST use `ui.Scroll` capped at `cvIndListMax(c)` and auto-follow via `cvIndBring`.
- **Deterministic E2E:** All pulsing/shimmering animations MUST respect `cvIndPulseStill`.
- **Isolated Broadcasts:** Use dedicated `epic_update` WS events; never touch `ThreadLedger` or overload `thread_generating`.

## Review Focus

1. **Cross-thread ownership isolation:** An `epic_update` broadcast for `ownerThreadId: "A"` must never overwrite or appear on thread `"B"` (pinned in Task 1 & Task 4 tests).
2. **Spec immutability after freeze:** Attempting to re-init or mutate frozen milestones without explicit `--force` after `freeze` must fail with `409 Conflict` (pinned in Task 1 tests).
3. **Rework ceiling escalation:** Failing verification `maxReworkCycles` times (default `3`) must transition the task to `escalated` and surface the failure summary in the snapshot's smart ticker (pinned in Task 1 & Task 5 tests).
4. **Paused epic guard:** Calling `claim` while `paused === true` must be rejected with `409 Conflict` until `resume` is called (pinned in Task 1 tests).
5. **100-task UI overflow (`postmortem/484`):** Rendering an expanded Epic with 100 tasks must remain bounded by `cvIndListMax` inside `ui.Scroll` without panicking or pushing the composer off-screen (pinned in Task 5 tests).

---

### Task 1: Pure TypeScript Epic Engine & File Store

**Files:**
- Create: `electron/epic/types.ts`
- Create: `electron/epic/core.ts`
- Create: `electron/epic/core.test.ts`

**Interfaces:**
- Consumes: Node `fs`, `path`, `crypto`
- Produces:
  - `EpicError(message: string, statusCode?: number)`
  - `findEpicRoot(startDir: string): string | null`
  - `initEpic(rootDir: string, input: EpicInitInput, opts?: { force?: boolean; ownerThreadId?: string }): EpicSnapshot`
  - `freezeEpic(rootDir: string, specMarkdown: string, opts?: { ownerThreadId?: string }): EpicSnapshot`
  - `claimEpicTask(rootDir: string, opts?: { taskId?: string; workerLabel?: string }): EpicClaimResult`
  - `submitEpicTask(rootDir: string, taskId: string, report: string): EpicSnapshot`
  - `verifyEpicTask(rootDir: string, taskId: string, checks: EpicCheckResultInput[]): EpicSnapshot`
  - `pauseEpic(rootDir: string, reason?: string): EpicSnapshot`
  - `resumeEpic(rootDir: string): EpicSnapshot`
  - `convergeEpic(rootDir: string, baselineResults?: EpicCheckResultInput[], summary?: string): EpicSnapshot`
  - `archiveEpic(rootDir: string): { archivedTo: string }`
  - `deleteEpic(rootDir: string): { deleted: boolean }`
  - `getEpicSnapshot(rootDir: string): EpicSnapshot`
  - `getEpicSnapshotForThread(rootDir: string, threadId: string): EpicSnapshot`
  - `claimEpicOwnership(rootDir: string, threadId?: string): void`
  - `getEpicTemplate(): EpicInitInput`

- [ ] **Step 1: Write failing unit tests in `electron/epic/core.test.ts`**

Cover:
- `initEpic` validates milestone/task DAG (rejects cycles, duplicate IDs, unknown deps) and writes `.alma/epic/manifest.json` + `state.json` in phase `freeze`.
- `freezeEpic` writes `spec-freeze.md`, computes SHA-256 `specHash`, transitions phase to `build`, and blocks subsequent `initEpic` without `force: true` (`409`).
- `claimEpicTask` supports concurrent claims on independent ready tasks, tracks `activeWorkers`, and rejects claims when `paused === true` (`409`).
- `submitEpicTask` writes `reports/<taskId>.run-N.md` and moves task to `verifying`.
- `verifyEpicTask` writes `verifications/<taskId>.verify-N.json`; all-pass marks task `done` and unblocks dependents; failure transitions task to `rework` with `lastFailure` evidence; reaching `maxReworkCycles` transitions task to `escalated`.
- `pauseEpic` / `resumeEpic` toggle `paused` and preserve state across disk reload.
- `convergeEpic` rejects if tasks are incomplete, succeeds when all tasks are `done` (or `escalated` with explicit `allowEscalated`), transitions to `completed`.
- `getEpicSnapshotForThread` returns `{ exists: false }` when `ownerThreadId` belongs to a different thread.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run electron/epic/core.test.ts`
Expected: FAIL (module `./core` not found).

- [ ] **Step 3: Implement `electron/epic/types.ts` and `electron/epic/core.ts`**

Follow the exact pure-engine style of `electron/plan-weave.ts` (atomic JSON writes via temp file + rename, clean `EpicError` with HTTP status codes, computed `EpicSnapshot` with `phase`, `paused`, `specHash`, `progress: { done, total, verifying, rework, escalated, activeWorkers }`, `smartStatus: { kind, headline, detail }`, `milestones[]`, `recentChecks[]`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run electron/epic/core.test.ts`
Expected: PASS (all test cases green).

- [ ] **Step 5: Commit**

```bash
git add electron/epic/types.ts electron/epic/core.ts electron/epic/core.test.ts
git commit -m "feat(epic): add file-backed 4-phase epic state machine engine"
```

---

### Task 2: Express REST Routes & `epic_update` WebSocket Broadcast

**Files:**
- Modify: `electron/server.ts` (import `* as epicEngine from './epic/core'`, register `/api/epic/*` routes alongside `/api/plan/*` around line 9778, add `resolveEpicRoot`, `broadcastEpicUpdate`, `handleEpicApi`, and route handlers around line 46190)
- Create: `electron/epic/routes.test.ts`

**Interfaces:**
- Consumes: Task 1 exports from `electron/epic/core.ts`
- Produces:
  - REST endpoints: `GET /api/epic`, `GET /api/epic/template`, `POST /api/epic/init`, `POST /api/epic/freeze`, `POST /api/epic/claim`, `POST /api/epic/submit`, `POST /api/epic/verify`, `POST /api/epic/pause`, `POST /api/epic/resume`, `POST /api/epic/converge`, `POST /api/epic/archive`, `DELETE /api/epic`
  - WebSocket broadcast: `epic_update` with `{ threadId: string | null, workspacePath: string, snapshot: EpicSnapshot }`

- [ ] **Step 1: Write failing integration test in `electron/epic/routes.test.ts`**

Test that `handleEpicRequest` / engine-backed route handlers validate missing workspace (`400`), forward `EpicError` status codes (`409`, `404`), and emit `epic_update` broadcast payloads with the exact `{ threadId, workspacePath, snapshot }` contract.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/epic/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire `/api/epic/*` routes and `broadcastEpicUpdate` in `electron/server.ts`**

Mirror `resolvePlanRoot`, `broadcastPlanUpdate`, and `handlePlanApi` verbatim in structure so workspace resolution (`threadId` → `threadWorkspaceDir` → `findEpicRoot`) and error handling match Alma's server conventions.

- [ ] **Step 4: Run tests & typecheck**

Run: `pnpm exec vitest run electron/epic/ && pnpm typecheck`
Expected: PASS with zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add electron/server.ts electron/epic/routes.test.ts
git commit -m "feat(epic): expose /api/epic REST endpoints and epic_update WS events"
```

---

### Task 3: `alma epic` CLI Subcommands & Bundled `/epic` Skill

**Files:**
- Modify: `bin/alma` (add `epic` command dispatcher alongside `plan` around line 6520)
- Create: `electron/skills/bundled/epic/SKILL.md`

**Interfaces:**
- Consumes: Task 2 `/api/epic/*` endpoints
- Produces:
  - CLI: `alma epic template|init|freeze|status|claim|submit|verify|pause|resume|converge|archive|delete`
  - Slash command: `/epic` in chat composer via bundled skill `epic`

- [ ] **Step 1: Add `alma epic` CLI subcommands in `bin/alma`**

Support `--file`, `--spec`, `--task`, `--worker`, `--report` (including `-` for stdin), `--checks-file` / `--checks` JSON, `--force`, `--json`, and automatic `dir: process.cwd()` + `threadId: process.env.ALMA_THREAD_ID` context resolution matching `alma plan`.

- [ ] **Step 2: Create `electron/skills/bundled/epic/SKILL.md`**

Include YAML frontmatter:
- `name: epic`
- `description`, `description-zh`, `description-ja`
- `allowed-tools: [Bash, Read, Write, Task]`
Body instructs the agent in the complete `nanolize`-inspired protocol:
1. **Freeze**: Draft spec, baseline checks, nano rules, and milestone DAG; run `alma epic init --file ...` + `alma epic freeze --spec ...`.
2. **Build (Stay Nano)**: Claim ready tasks (`alma epic claim`), keep code minimal and scoped, optionally fan out independent tasks via `git worktree` / `alma thread spawn`, submit honest reports (`alma epic submit`).
3. **Verify & Rework**: Run real deterministic verification commands, record structured pass/fail evidence via `alma epic verify`; on failure, fix the exact failing checks and re-verify until green (or escalate clearly at `maxReworkCycles`).
4. **Converge**: Run full baseline checks, call `alma epic converge`, and summarize verified results for the user.

- [ ] **Step 3: Verify CLI syntax and bundled skill discovery**

Run: `node --check bin/alma && pnpm exec vitest run electron/skills/skillsManager.bundledState.test.ts`
Expected: PASS (no syntax errors; bundled skills loader recognizes `epic` cleanly).

- [ ] **Step 4: Commit**

```bash
git add bin/alma electron/skills/bundled/epic/SKILL.md
git commit -m "feat(epic): add alma epic CLI and bundled /epic skill"
```

---

### Task 4: Go API Client & WebSocket Event Wiring

**Files:**
- Create: `desktop-native/internal/api/epic.go`
- Modify: `desktop-native/internal/app/chatview_indicators.go` (add `epic`, `epicAt`, `epicBusy`, `epicOpen`, `epicAll`, `epicSeen`, `epicStep` to `cvIndT`; fetch on `cvIndMount`; render `a.cvEpicIndicator(...)` in `cvIndAbove`)
- Modify: `desktop-native/internal/app/chatview_banners.go` (handle `case "epic_update":` in `cvIndOnEvent`, enforcing `OwnerThreadID == d.ThreadID`)

**Interfaces:**
- Consumes: Task 2 `GET /api/epic`, `POST /api/epic/pause`, `POST /api/epic/resume`, and `epic_update` WS event
- Produces:
  - `api.CVIndEpic`, `api.CVIndEpicMilestone`, `api.CVIndEpicTask`, `api.CVIndEpicCheck`, `api.CVIndEpicUpdate`
  - `(*api.Client).CVIndEpic(ctx, threadID) (*CVIndEpic, error)`
  - `(*api.Client).CVIndEpicPause(ctx, threadID) (*CVIndEpic, error)`
  - `(*api.Client).CVIndEpicResume(ctx, threadID) (*CVIndEpic, error)`
  - `(*App).cvIndFetchEpic(id string, force bool)`

- [ ] **Step 1: Create `desktop-native/internal/api/epic.go`**

Define JSON-matching Go structs for `EpicSnapshot` and `epic_update`, plus `CVIndEpic`, `CVIndEpicPause`, and `CVIndEpicResume` client methods.

- [ ] **Step 2: Wire `epic_update` and `cvIndMount` in `chatview_banners.go` and `chatview_indicators.go`**

Ensure `epic_update` ignores broadcasts whose `OwnerThreadID != d.ThreadID` (matching `plan_update`), and `cvIndMount` resets `epicSeen`/`epicStep` and calls `a.cvIndFetchEpic(id, false)`.

- [ ] **Step 3: Verify Go compilation**

Run: `cd desktop-native && go test ./internal/api/...`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add desktop-native/internal/api/epic.go desktop-native/internal/app/chatview_indicators.go desktop-native/internal/app/chatview_banners.go
git commit -m "feat(epic): add Go API types and epic_update WebSocket wiring"
```

---

### Task 5: MyGo Intelligent Animated Progress Panel (`epic_indicator.go`)

**Files:**
- Create: `desktop-native/internal/app/epic_indicator.go`
- Create: `desktop-native/internal/app/epic_indicator_test.go`

**Interfaces:**
- Consumes: `api.CVIndEpic`, `cvIndT`, `cvIndCard`, `cvIndCollapse`, `cvIndListMax`, `cvIndBring`, `cvIndPulseEase`, `cvIndPulseStill`, `mcBlurSettle`, `mgRoll`, `mcProgressRing`, `cvIndChevron`
- Produces:
  - `(*App).cvEpicIndicator(c *ui.Context, p *theme.Palette, id string, t *cvIndT, generating bool)`

- [ ] **Step 1: Write failing Go tests in `desktop-native/internal/app/epic_indicator_test.go`**

Test:
1. `TestEpicIndicatorCrossThreadIsolation`: `epic_update` for another `ownerThreadId` is ignored.
2. `TestEpicIndicatorPhasesAndSmartStatus`: verifies phase index mapping (`freeze=0`, `build=1`, `verify=2`, `converge/completed=3`) and smart status priority (`escalated > rework > paused > active > completed`).
3. `TestEpicIndicatorHundredTasksBoundedScroll`: constructs an expanded `CVIndEpic` with 100 tasks across 10 milestones and verifies it renders cleanly under `cvIndPulseStill = true` with bounded scroll container (`postmortem/484` regression fence).

- [ ] **Step 2: Run Go tests to verify they fail**

Run: `cd desktop-native && go test ./internal/app -run TestEpicIndicator`
Expected: FAIL (`cvEpicIndicator` / helpers undefined).

- [ ] **Step 3: Implement `desktop-native/internal/app/epic_indicator.go`**

Implement the GPU-animated MyGo panel:
- **Header row**: animated phase emblem (rotating/pulsing ring when active, gated by `cvIndPulseStill`), `EPIC · <Title>` or blur-settled active task title (`mcBlurSettle`), phase pill badge, rolling counters (`mgRoll` for `done/total`, verify pass count, rework count), `mcProgressRing` with semantic coloring (accent / green / amber / red), and `cvIndChevron`.
- **4-Stage Animated Phase Track**: `Freeze → Build → Verify → Converge` horizontal nodes + smooth cubic-bezier animated progress fill bar + active-node breathing halo (`cvIndPulseEase`, steady when `cvIndPulseStill`) + subtle shimmer sweep while `generating` or tasks are running.
- **Smart Status Ticker**: single-line context-aware strip showing highest-priority signal (escalated warning, rework failure summary, active worker count + last check badge, or converged summary).
- **Expandable Drawer**: `cvIndCollapse` → `ui.Scroll` capped at `cvIndListMax(c)` with `cvIndBring` auto-following the active task, grouped by milestones, showing per-task status icons, verification chips (`passed`/`failed`/`rework N/M`), and footer Pause/Resume button calling `CVIndEpicPause`/`CVIndEpicResume`.

- [ ] **Step 4: Run Go tests (including existing fences)**

Run: `cd desktop-native && go test ./internal/app -run "TestEpicIndicator|TestSentFloatOnce|TestChatViewInd"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add desktop-native/internal/app/epic_indicator.go desktop-native/internal/app/epic_indicator_test.go
git commit -m "feat(epic): add GPU-animated MyGo Epic progress indicator"
```

---

### Task 6: Localization & Full End-to-End Verification

**Files:**
- Modify: `shared/locales/en.json`
- Modify: `shared/locales/zh.json`
- Modify: `shared/locales/ja.json`
- Modify: `shared/locales/ru.json`
- Modify: `desktop-native/internal/i18n/locales/en.json`
- Modify: `desktop-native/internal/i18n/locales/zh.json`
- Modify: `desktop-native/internal/i18n/locales/ja.json`
- Modify: `desktop-native/internal/i18n/locales/ru.json`

**Interfaces:**
- Consumes: i18n keys referenced in `epic_indicator.go` (`chat.epic.*`)
- Produces: Synchronized translations in all 4 locales across `shared/` and `desktop-native/`.

- [ ] **Step 1: Add `chat.epic.*` translation keys to all 4 locale files in `shared/locales/` and `desktop-native/internal/i18n/locales/`**

Keys: `badge`, `phase.freeze`, `phase.build`, `phase.verify`, `phase.converge`, `phase.completed`, `paused`, `pause`, `resume`, `workers`, `rework`, `escalated`, `lastCheckPass`, `lastCheckFail`, `checksPassed`, `activeTask`, `convergedSummary`.

- [ ] **Step 2: Run full verification suite**

Run:
```bash
pnpm typecheck && pnpm lint && pnpm exec vitest run electron/epic/ shared/lib/threadStateLedger.test.ts && (cd desktop-native && go test ./...)
```
Expected: All suites exit 0 with zero errors.

- [ ] **Step 3: Commit**

```bash
git add shared/locales/ desktop-native/internal/i18n/locales/
git commit -m "feat(epic): add i18n translations for Epic progress indicator"
```
