# Muse Proactivity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Muse-style proactivity to Alma — end-of-task follow-up proposals, a lightweight follow-up ledger for casually mentioned commitments, and silent periodic Chrome webmail patrol — fully wired into Personal Agent Check-ins.

**Architecture:** Skill-first CLI + state layer in `bin/alma` (`alma proactive`) backed by atomic JSON files under `~/.config/alma/proactive/` (respecting `ALMA_USER_DATA_DIR`), managing a `--mode isolated --via-agent` cron job that runs `alma browser task` against local Chrome webmail, paired with word-for-word identical prompt upgrades in Node (`electron/personal/`) and Go (`server-go/internal/personal/`) plus a bundled `proactive` skill.

**Tech Stack:** Node ESM (`bin/alma`), TypeScript + Vitest (`electron/`), Go (`server-go/internal/personal/`), Markdown Skills (`electron/skills/bundled/`).

**Spec:** `docs/superpowers/specs/2026-12-27-muse-proactivity-design.md`

## Global Constraints

- Skill-first architecture: never add any built-in AI tools.
- `bin/alma` must stay self-contained using only Node built-in modules (`fs`, `path`, `os`, `crypto`, `http`/`fetch`), with zero external or `electron/` imports so packaged apps keep working.
- State directory: `$ALMA_USER_DATA_DIR/proactive` when `ALMA_USER_DATA_DIR` is set, else `~/.config/alma/proactive`. Atomic writes (temp file + rename).
- No auto-sending email, paying, or deleting: webmail patrol only reads, researches, drafts, or proposes via `--via-agent`.
- Word-for-word parity between `electron/personal/` (TS) and `server-go/internal/personal/` (Go) for `MainThreadContextText`, `CheckInPrompt`, and legacy Check-in prompt migration.

## Review Focus

- Relative `--due` values (`2h`, `1d`, `tomorrow`, ISO timestamps) and invalid `--due` strings: valid formats parse deterministically into ISO timestamps; invalid `--due` exits non-zero with a clear error instead of writing `Invalid Date`.
- Corrupted or missing JSON files (`followups.json`, `mail-seen.json`, `config.json`): missing files initialize cleanly without throwing; corrupted JSON fails safely or recovers without crashing unrelated subcommands.
- `mail-seen.json` growth and deduplication: repeated `seen mark` calls update `lastSeenAt` in place without duplicates, and entries are pruned to at most 500 entries / 30 days.
- `alma proactive followup done <id>` when linked to a `cronJobId`: disables the associated cron job via API (tolerating 404 if the user already deleted the cron job) and still marks the follow-up `done`.
- Existing users' auto-created `"Check in"` cron job (both pre-0.4.2987 and 0.4.2987 prompts) automatically upgrades to the new `CheckInPrompt`, while any user-edited custom prompt is preserved untouched in both Node and Go.

---

### Task 1: `alma proactive` Follow-up Ledger & Digest CLI (`bin/alma`)

**Files:**
- Modify: `bin/alma` (add `proactive` command dispatch, help text, atomic JSON store, `followup` / `followups` / `digest` subcommands)
- Test: `electron/alma-cli-proactive.test.ts`

**Interfaces:**
- Consumes: `api(method, path, body)` helper in `bin/alma`, `process.env.ALMA_USER_DATA_DIR`, `process.env.ALMA_THREAD_ID`, `process.env.ALMA_API_URL`.
- Produces:
  - `alma proactive digest [--json]`
  - `alma proactive followups [--due] [--all] [--json]`
  - `alma proactive followup add "<title>" [--due <2h|1d|tomorrow|ISO>] [--context "..."] [--source chat|mail|memory|task] [--cron <schedule>] [--schedule-type at|every|cron]`
  - `alma proactive followup done <id> [--note "..."]`
  - `alma proactive followup dismiss <id>`
  - `alma proactive followup snooze <id> <2h|1d|tomorrow|ISO>`
  - `alma proactive followup nudge <id>`

- [ ] **Step 1: Write failing CLI tests for follow-up ledger & digest**

Create `electron/alma-cli-proactive.test.ts` using a temporary `ALMA_USER_DATA_DIR` and stand-in HTTP server (same pattern as `electron/alma-cli-browser.test.ts`) covering:
- `followup add` with relative `--due 2h` and `--due tomorrow` and `--context` and `--source chat`
- `followup add` with invalid `--due not-a-date` returns non-zero exit code
- `followup add` with `--cron "0 10 * * *"` calls `POST /api/cron/jobs` with `executionMode: 'isolated'` and `payload.viaAgent: true` and stores `cronJobId`
- `followups --json` and `followups --due --json` filter correctly
- `followup nudge <id>` increments `nudgeCount` and sets `lastNudgedAt`; `digest --json` flags recently nudged (< 4h) items as `recentlyNudged: true`
- `followup snooze <id> 1d` updates `dueAt` and sets `status: 'snoozed'`
- `followup done <id>` marks `status: 'done'` and disables linked `cronJobId` via `PUT /api/cron/jobs/:id` (and still succeeds if cron API returns 404)
- `followup dismiss <id>` marks `status: 'dismissed'`

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/alma-cli-proactive.test.ts`
Expected: FAIL (unknown command `proactive`).

- [ ] **Step 3: Implement `proactive` storage helpers and `followup` / `followups` / `digest` in `bin/alma`**

Add `proactiveDir()`, atomic `readJsonFile`/`writeJsonFile`, `parseDueInput(raw, now)` supporting `<N>(m|h|d)`, `tomorrow` (09:00 local next day), and ISO dates, plus `proactiveCommand(args)` handling `followups`, `followup` (`add`, `done`, `dismiss`, `snooze`, `nudge`), and `digest`. Add help lines to `bin/alma`'s usage output.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/alma-cli-proactive.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add bin/alma electron/alma-cli-proactive.test.ts
git commit -m "feat(cli): add alma proactive follow-up ledger and digest commands"
```

---

### Task 2: `alma proactive mail-watch` & Webmail Dedup CLI (`bin/alma`)

**Files:**
- Modify: `bin/alma` (add `mail-watch` subcommands: `status`, `enable`, `disable`, `seen check|mark|list` and managed webmail patrol prompt builder)
- Test: `electron/alma-cli-proactive.test.ts` (extend with mail-watch & seen dedup tests)

**Interfaces:**
- Consumes: `proactiveDir()`, `readJsonFile`, `writeJsonFile`, `api()` from Task 1, and `/api/cron/jobs` endpoints.
- Produces:
  - `alma proactive mail-watch status [--json]`
  - `alma proactive mail-watch enable [--url <url>] [--every <interval> | --cron <expr>] [--max-items <n>]`
  - `alma proactive mail-watch disable`
  - `alma proactive mail-watch seen list [--limit <n>] [--json]`
  - `alma proactive mail-watch seen check <fingerprint> [--json]`
  - `alma proactive mail-watch seen mark <fingerprint> --action ignored|notified|dispatched|followup [--from "..."] [--subject "..."] [--summary "..."]`

- [ ] **Step 1: Write failing tests for `mail-watch` and `seen` dedup**

Extend `electron/alma-cli-proactive.test.ts` to assert:
- `mail-watch enable` defaults to `url: "https://mail.google.com"`, `scheduleType: "every"`, `schedule: "1h"`, `maxItems: 15`, creates a managed cron job via `POST /api/cron/jobs` with `name: "Webmail patrol"`, `executionMode: "isolated"`, `payload.viaAgent: true`, and prompt referencing `alma browser task` and `alma proactive mail-watch seen`.
- Re-running `mail-watch enable --url https://outlook.live.com --every 2h` updates the existing cron job (`PUT /api/cron/jobs/:id`) instead of creating a duplicate.
- `mail-watch disable` disables the managed cron job (`PUT /api/cron/jobs/:id` with `enabled: false`) and sets `config.mailWatch.enabled = false`.
- `mail-watch status --json` and `digest --json` reflect enabled/url/schedule/cronJobId.
- `mail-watch seen check <fp>` prints `new` before marking and `seen` after `seen mark <fp> --action notified --from ... --subject ...`.
- Re-marking the same `<fp>` updates `lastSeenAt` and `action` without duplicating; pruning caps `mail-seen.json` at 500 entries and drops entries older than 30 days.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/alma-cli-proactive.test.ts`
Expected: FAIL on new `mail-watch` assertions.

- [ ] **Step 3: Implement `mail-watch` (`status`, `enable`, `disable`, `seen`) in `bin/alma`**

Build `buildWebmailPatrolPrompt({ url, maxItems })` implementing the exact 4-step silent Chrome patrol workflow from spec §4.3 (read `seen list`, scan inbox via `alma browser task` without stealing focus, filter/associate with memory & follow-ups, mark seen and never auto-send/spend, reply `(no output)` when quiet). Wire `enable` to create or update the managed cron job via `/api/cron/jobs`, `disable` to disable it, and `seen` helpers with 30-day / 500-entry pruning. Include `mailWatch` status inside `alma proactive digest`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/alma-cli-proactive.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add bin/alma electron/alma-cli-proactive.test.ts
git commit -m "feat(cli): add alma proactive mail-watch and webmail dedup helpers"
```

---

### Task 3: Node + Go `personalAgent` Prompt Parity & Legacy Check-in Upgrade

**Files:**
- Modify: `electron/personal/policy.ts` (`mainThreadContextText`)
- Modify: `electron/personal/personalAgent.ts` (`CHECK_IN_PROMPT`, `CHECK_IN_PROMPT_BEFORE`, `CHECK_IN_PROMPTS_LEGACY`, `checkInSteps`)
- Modify: `server-go/internal/personal/texts.go` (`MainThreadContextText`, `CheckInPrompt`, `checkInPromptBefore`, `checkInLegacyPrompts`)
- Modify: `server-go/internal/personal/turns.go` (`syncCheckIn` legacy prompt upgrade check)
- Test: `electron/personal/personalAgent.test.ts`, `server-go/internal/personal/turns_test.go`, `server-go/internal/personal/g38_test.go`

**Interfaces:**
- Consumes: `alma proactive digest`, `alma proactive followup add`, `alma proactive followup nudge`, `alma memory list` / `alma memory search`.
- Produces: Word-for-word identical `MainThreadContextText` and `CheckInPrompt` across TS and Go, plus automatic migration of both pre-0.4.2987 and 0.4.2987 default Check-in prompts.

- [ ] **Step 1: Write failing tests in TS and Go for the upgraded prompts & legacy migration**

In `electron/personal/personalAgent.test.ts`:
- Assert `CHECK_IN_PROMPT` includes `alma proactive digest` and `alma memory`.
- Assert `syncCheckIn()` upgrades BOTH pre-0.4.2987 (`CHECK_IN_PROMPT_BEFORE`) AND the 0.4.2987 prompt (`CHECK_IN_PROMPT_042987`) to `CHECK_IN_PROMPT`, while leaving a custom user-written prompt untouched.
- Assert `mainThreadContextText` includes end-of-task follow-up proposal guidance and `alma proactive followup add`.

In `server-go/internal/personal/turns_test.go`:
- Extend `TestCheckInPromptBroughtUpToDate` to verify both legacy prompts upgrade to `CheckInPrompt`, and a custom prompt is untouched.
- Assert `MainThreadContextText` includes `alma proactive followup add` and matches TS wording.

- [ ] **Step 2: Run TS and Go tests to verify they fail**

Run: `pnpm exec vitest run electron/personal/personalAgent.test.ts && (cd server-go && go test ./internal/personal/...)`
Expected: FAIL on new prompt/migration assertions.

- [ ] **Step 3: Update `electron/personal/policy.ts`, `electron/personal/personalAgent.ts`, `server-go/internal/personal/texts.go`, and `server-go/internal/personal/turns.go`**

Keep every character identical between TS and Go:
- In `MainThreadContextText`, add one concise bullet covering:
  - End-of-task natural follow-up offer when there is an open loop (waiting for a reply, upcoming deadline, status worth re-checking), never forcing it on closed/trivial turns;
  - Capturing agreed follow-ups or casually mentioned plans/commitments via `alma proactive followup add` (with `--cron` when a timed check makes sense).
- In `CheckInPrompt`, add:
  - ``- `alma proactive digest` for due follow-ups and open commitments from earlier chats (skip items nudged in the last few hours unless urgent, and run `alma proactive followup nudge <id>` if you bring one up);``
  - ``- recent memories (`alma memory list` / `alma memory search`) if something the user casually mentioned earlier is now timely;``
- Update legacy upgrade check in both TS (`CHECK_IN_PROMPTS_LEGACY.has(...)`) and Go (`isLegacyCheckInPrompt(...)`).

- [ ] **Step 4: Run TS and Go tests to verify parity and green suite**

Run: `pnpm exec vitest run electron/personal/ && (cd server-go && go test ./internal/personal/...)`
Expected: PASS (all existing + new tests green, zero parity drift).

- [ ] **Step 5: Commit**

```bash
git add electron/personal/policy.ts electron/personal/personalAgent.ts electron/personal/personalAgent.test.ts server-go/internal/personal/texts.go server-go/internal/personal/turns.go server-go/internal/personal/turns_test.go
git commit -m "feat(personal): wire proactive follow-ups and memory into main thread and check-in prompts"
```

---

### Task 4: Bundled `proactive` Skill & Cross-References

**Files:**
- Create: `electron/skills/bundled/proactive/SKILL.md`
- Modify: `electron/skills/bundled/personal-agent/SKILL.md`
- Modify: `electron/skills/bundled/scheduler/SKILL.md`

**Interfaces:**
- Consumes: `alma proactive` CLI commands from Tasks 1–2 and `alma browser task` / `alma cron` / `alma memory`.
- Produces: Discoverable bundled skill `proactive` with EN/ZH/JA descriptions and clear operating doctrine.

- [ ] **Step 1: Create `electron/skills/bundled/proactive/SKILL.md`**

Include YAML frontmatter (`name: proactive`, `description`, `description-zh`, `description-ja`, `allowed-tools: [Bash, Read]`) and concise operational sections:
1. When to propose a follow-up at task end (and when NOT to).
2. Capturing casual mentions & commitments (`alma proactive followup add` / `done` / `snooze` / `dismiss`).
3. Setting up and managing silent Chrome webmail patrol (`alma proactive mail-watch enable|disable|status`, handling `HANDOFF` login cleanly, never auto-sending).
4. Check-in consumption (`alma proactive digest`, `nudge`, quiet-by-default rule).

- [ ] **Step 2: Add one-line pointers in `personal-agent/SKILL.md` and `scheduler/SKILL.md`**

Point agents working in the main conversation or scheduling recurring checks to the `proactive` skill for follow-up tracking and Chrome webmail patrol.

- [ ] **Step 3: Run full verification suite**

Run:
- `pnpm exec vitest run electron/alma-cli-proactive.test.ts electron/personal/`
- `cd server-go && go test ./internal/personal/...`
- `pnpm typecheck`
- `pnpm lint`

Expected: All pass with zero errors.

- [ ] **Step 4: Commit**

```bash
git add electron/skills/bundled/proactive/SKILL.md electron/skills/bundled/personal-agent/SKILL.md electron/skills/bundled/scheduler/SKILL.md
git commit -m "feat(skills): add bundled proactive skill for follow-ups and Chrome webmail patrol"
```
