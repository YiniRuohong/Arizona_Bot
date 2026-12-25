# Agent Conversation Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable Alma desktop users to browse, search, and import local conversations from Claude Code, Codex, Antigravity, MiniMax Code, and ZCode into native Alma threads and immediately continue the conversation.

**Architecture:** A pluggable `AgentSessionAdapter` registry in `electron/agent-import/` scans and parses local agent stores read-only, normalizes turns into model-safe Alma `UIMessage`s with concise tool-activity summaries, and imports threads atomically via loopback-only `/api/agent-import/*` routes (automatically proxied by `server-go`). The native MyGo desktop app (`desktop-native/`) adds an `agent_import_dialog.go` modal reachable from Settings → Data Management and the sidebar More menu (gated to `!webBuild && !a.rcRemote()`).

**Tech Stack:** TypeScript / Node.js (`electron/`, `better-sqlite3`, Drizzle ORM, Express, Vitest), Go + MyGo (`desktop-native/`, `go test`), shared i18n JSON locales (`shared/locales/*.json` + `desktop-native/internal/i18n/locales/*.json`).

**Spec:** `docs/superpowers/specs/2026-12-26-agent-conversation-import-design.md`

## Global Constraints

- All external agent files and SQLite databases are opened strictly **read-only** (`{ readonly: true, fileMustExist: true }` for `better-sqlite3`); never create WAL/SHM side effects or mutate external stores.
- Every UI change lives in `desktop-native/` (Go + MyGo); never add React/Electron UI.
- Gate UI entry points to local desktop only: `!webBuild && !a.rcRemote()`.
- All `/api/agent-import/*` routes must reject non-loopback requests (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) with HTTP `403`.
- Imported threads are strictly non-destructive: no `'replace'` mode; `POST /api/agent-import/import` supports `mode?: 'skip' | 'duplicate'` (default `'duplicate'`).
- Never emit raw foreign `tool-*` UIMessage parts; embed concise tool activity summaries inside `text` parts so continuation works with any Alma provider/model.
- Tool output budget: max 500 chars per tool output, max 4,000 chars total tool summary per turn, max 4,000 chars per reasoning block.
- Workspace matching ignores non-existent paths, non-directories, `/`, `$HOME`, OS temp dirs, internal agent scratch dirs (e.g. `~/.minimax/sessions/...`), and archived Alma workspaces (`archivedAt != null`).
- Persist `chat_threads` + `chat_messages` + `metadata.activePath` inside a single SQLite transaction before broadcasting `thread_created` (`postmortem/011`, `postmortem/364`).
- No SQLite schema migration: store import provenance in `chat_threads.metadata.importedFrom`.

## Review Focus

1. **Corrupt or half-written JSONL lines / locked external SQLite DB**: An active external agent may be mid-write when Alma scans. Adapters must skip malformed JSONL lines gracefully and return empty/error-free source status if a DB is missing or transiently locked, without failing other agents. (Tested in Tasks 2, 3, 4.)
2. **Non-loopback / remote HTTP access to `/api/agent-import/*`**: A LAN or proxied client attempting to enumerate local agent transcripts must receive HTTP `403`. (Tested in Task 5.)
3. **Archived or scratch `cwd` during workspace matching**: Importing a session whose `cwd` matches an archived Alma workspace, `$HOME`, `/tmp/...`, or `~/.minimax/sessions/...` must leave `workspaceId = null` (never hiding the thread in an archived project or polluting the sidebar). (Tested in Task 5.)
4. **Consecutive same-role messages & empty turns**: External logs often emit multiple assistant tool-step lines in a row or system-only turns. Normalizer must merge consecutive same-role turns, drop empty turns, and produce valid linear `parentId`/`slotId`/`depth` links. (Tested in Task 1.)
5. **Re-importing an already-imported session**: Picker shows "Imported" badge + "Open" button; explicitly selecting and clicking Import creates a new non-destructive copy while `mode: 'skip'` skips it cleanly. (Tested in Tasks 5 and 7.)

---

### Task 1: Core Types & Message Normalizer

**Files:**
- Create: `electron/agent-import/types.ts`
- Create: `electron/agent-import/normalize.ts`
- Test: `electron/agent-import/normalize.test.ts`

**Interfaces:**
- Produces in `types.ts`:
  - `export type AgentId = 'claude-code' | 'codex' | 'antigravity' | 'minimax-code' | 'zcode'`
  - `export interface AgentSourceInfo { id: AgentId; name: string; detected: boolean; sessionCount: number; dataPath: string }`
  - `export interface ExternalToolCall { name: string; inputSummary?: string; outputSummary?: string; isError?: boolean }`
  - `export interface ExternalTurnItem { role: 'user' | 'assistant'; text: string; reasoning?: string; toolCalls?: ExternalToolCall[]; timestamp: string }`
  - `export interface ExternalSessionSummary { agent: AgentId; sessionId: string; title: string; cwd?: string; model?: string; createdAt: string; updatedAt: string; messageCount?: number; sourcePath: string; importedThreadId?: string }`
  - `export interface ExternalSessionDetail extends ExternalSessionSummary { messages: ExternalTurnItem[] }`
  - `export interface AgentSessionAdapter { readonly id: AgentId; readonly name: string; readonly defaultDataPath: string; isAvailable(): Promise<boolean>; listSessions(): Promise<ExternalSessionSummary[]>; readSession(sessionId: string): Promise<ExternalSessionDetail | null> }`
  - `export interface ImportedFromMetadata { agent: AgentId; sessionId: string; sourcePath: string; importedAt: string; originalModel?: string; cwd?: string }`
- Produces in `normalize.ts`:
  - `export interface NormalizedAlmaMessage { id: string; parentId: string | null; slotId: string; depth: number; timestamp: string; message: UIMessage }`
  - `export function normalizeExternalMessages(items: ExternalTurnItem[], idFactory?: () => string): NormalizedAlmaMessage[]`
  - `export function truncateText(text: string, maxChars: number): string`
  - `export function formatToolSummaryBlock(toolCalls: ExternalToolCall[]): string`

- [ ] **Step 1: Write the failing tests in `electron/agent-import/normalize.test.ts`**

Cover:
1. Merges consecutive assistant turns (text + reasoning + toolCalls) into a single assistant `UIMessage` and drops empty/whitespace-only turns.
2. Formats `toolCalls` into a readable `<details>` Markdown summary embedded in the `text` part (never emitting raw `tool-*` parts) and enforces truncation budgets (500 chars per tool output, 4,000 chars per turn tool summary, 4,000 chars per reasoning block).
3. Builds linear `parentId`, unique `slotId`, and `depth = 0..N-1` across alternating user/assistant messages.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/agent-import/normalize.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `electron/agent-import/types.ts` and `electron/agent-import/normalize.ts`**

Implement the exported types and `normalizeExternalMessages` / `formatToolSummaryBlock` / `truncateText` matching the exact truncation limits (500 / 4,000 / 4,000) and `UIMessage` shape (`{ id, role, parts }`).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/agent-import/normalize.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/agent-import/types.ts electron/agent-import/normalize.ts electron/agent-import/normalize.test.ts
git commit -m "feat(agent-import): add core types and model-safe message normalizer"
```

---

### Task 2: JSONL Adapters (Claude Code, Codex, Antigravity)

**Files:**
- Create: `electron/agent-import/adapters/claude-code.ts`
- Create: `electron/agent-import/adapters/codex.ts`
- Create: `electron/agent-import/adapters/antigravity.ts`
- Test: `electron/agent-import/adapters/jsonl-adapters.test.ts`

**Interfaces:**
- Consumes: `AgentSessionAdapter`, `ExternalSessionSummary`, `ExternalSessionDetail`, `ExternalTurnItem` from `../types`
- Produces:
  - `export function createClaudeCodeAdapter(rootDir?: string): AgentSessionAdapter` (default `~/.claude/projects`)
  - `export function createCodexAdapter(rootDir?: string): AgentSessionAdapter` (default `~/.codex/sessions`)
  - `export function createAntigravityAdapter(rootDir?: string): AgentSessionAdapter` (default `~/.gemini/antigravity/brain`)

- [ ] **Step 1: Write failing tests in `electron/agent-import/adapters/jsonl-adapters.test.ts`**

Use temporary fixture directories (`fs.mkdtempSync`) to test all three adapters:
1. **Claude Code**: parses `user` + `assistant` (`thinking`, `text`, `tool_use`, `tool_result` matched by `tool_use_id`), skips `isSidechain: true` and `api-request`/`cost-state` lines, tolerates malformed JSON lines, extracts `cwd` and title.
2. **Codex**: parses `session_meta` (`session_id`, `cwd`), `response_item` `message` (`user`/`assistant`, skipping `developer` and `<environment_context>`/`<app-context>` wrappers), `reasoning`, `custom_tool_call`/`function_call` + `*_output`, and legacy `rollout-*.json`; tolerates malformed JSONL lines.
3. **Antigravity**: prefers `transcript.jsonl` (falls back to `transcript_full.jsonl`), strips `<USER_REQUEST>`/`<ADDITIONAL_METADATA>` tags on `USER_EXPLICIT:USER_INPUT`, skips `SYSTEM_SDK:SYSTEM_MESSAGE`, extracts `MODEL:PLANNER_RESPONSE` text and `MODEL:GENERIC` tool call summaries; tolerates malformed JSONL lines.
4. **Fast scan**: `listSessions()` returns sorted summaries (`updatedAt DESC`) without reading full huge files (bounded head scan ~32KB).

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/agent-import/adapters/jsonl-adapters.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the three JSONL adapters**

Implement `createClaudeCodeAdapter`, `createCodexAdapter`, and `createAntigravityAdapter`. Use bounded head reading (~32KB) + `stat.mtime` in `listSessions()` and full line-by-line streaming/parsing in `readSession()`. Never throw on malformed JSON lines or missing directories.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/agent-import/adapters/jsonl-adapters.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/agent-import/adapters/claude-code.ts electron/agent-import/adapters/codex.ts electron/agent-import/adapters/antigravity.ts electron/agent-import/adapters/jsonl-adapters.test.ts
git commit -m "feat(agent-import): add Claude Code, Codex, and Antigravity adapters"
```

---

### Task 3: SQLite Read-Only Adapters (MiniMax Code & ZCode)

**Files:**
- Create: `electron/agent-import/adapters/minimax-code.ts`
- Create: `electron/agent-import/adapters/zcode.ts`
- Test: `electron/agent-import/adapters/sqlite-adapters.test.ts`

**Interfaces:**
- Consumes: `AgentSessionAdapter`, `ExternalSessionSummary`, `ExternalSessionDetail`, `ExternalTurnItem` from `../types`
- Produces:
  - `export function createMinimaxCodeAdapter(dbPath?: string): AgentSessionAdapter` (default `~/.minimax/v2/sqlite/runtime-state.sqlite`)
  - `export function createZCodeAdapter(dbPath?: string): AgentSessionAdapter` (default `~/.zcode/cli/db/db.sqlite`)

- [ ] **Step 1: Write failing tests in `electron/agent-import/adapters/sqlite-adapters.test.ts`**

Create real temporary SQLite fixture DBs via `better-sqlite3` matching the exact schemas verified on disk:
1. **MiniMax Code**: `local_runtime_sessions` (filters out `archived = 1`, `visibility = 'hidden'`, `session_kind IN ('peek','cron')`), reads `local_runtime_message_rows` (`data_json` with `msg_content`, `role`, tool/reasoning blocks if present), extracts `project_workspace_dir || workspace_dir`.
2. **ZCode**: `session` (filters `time_deleted IS NULL`), joins `message` + `part` ordered by `sequence, time_created`, parses `message.data` JSON (`role`) and `part.data` JSON (`type: 'text' | 'reasoning' | 'tool' | 'tool-invocation'`), extracts `directory || path || owner_project_path`.
3. **Read-only & missing DB safety**: returns `isAvailable() === false` and `listSessions() === []` when DB does not exist, and opens existing DBs with `{ readonly: true, fileMustExist: true }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/agent-import/adapters/sqlite-adapters.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `minimax-code.ts` and `zcode.ts`**

Open SQLite connections strictly with `new Database(path, { readonly: true, fileMustExist: true })` and close in `finally`. Handle missing tables/corrupt JSON gracefully.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/agent-import/adapters/sqlite-adapters.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/agent-import/adapters/minimax-code.ts electron/agent-import/adapters/zcode.ts electron/agent-import/adapters/sqlite-adapters.test.ts
git commit -m "feat(agent-import): add read-only MiniMax Code and ZCode SQLite adapters"
```

---

### Task 4: Adapter Registry, Caching & Deduplication Index

**Files:**
- Create: `electron/agent-import/registry.ts`
- Test: `electron/agent-import/registry.test.ts`

**Interfaces:**
- Consumes: `AgentId`, `AgentSessionAdapter`, `AgentSourceInfo`, `ExternalSessionSummary`, `ExternalSessionDetail` from `./types`; adapter factories from `./adapters/*`
- Produces:
  - `export class AgentImportRegistry`
    - `constructor(adapters?: AgentSessionAdapter[], cacheTtlMs?: number)` (defaults to all 5 built-in adapters, 15,000ms TTL)
    - `listSources(opts?: { refresh?: boolean }): Promise<AgentSourceInfo[]>`
    - `listSessions(opts?: { agent?: AgentId | 'all'; query?: string; limit?: number; refresh?: boolean; importedMap?: Map<string, string> }): Promise<ExternalSessionSummary[]>`
    - `readSession(agent: AgentId, sessionId: string): Promise<ExternalSessionDetail | null>`
    - `static importKey(agent: AgentId, sessionId: string): string` (`${agent}:${sessionId}`)

- [ ] **Step 1: Write failing tests in `electron/agent-import/registry.test.ts`**

Cover:
1. Parallel scan across adapters; if one adapter throws, other adapters still return results cleanly.
2. 15s cache hit avoids re-calling `adapter.listSessions()`, while `refresh: true` busts cache.
3. Filters by `agent`, case-insensitive `query` (matches `title` or `cwd`), sorts by `updatedAt DESC`, applies `limit`, and annotates `importedThreadId` from `importedMap`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/agent-import/registry.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `electron/agent-import/registry.ts`**

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/agent-import/registry.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/agent-import/registry.ts electron/agent-import/registry.test.ts
git commit -m "feat(agent-import): add adapter registry with caching and search"
```

---

### Task 5: Atomic Thread Importer & Loopback REST API Routes

**Files:**
- Create: `electron/agent-import/importer.ts`
- Create: `electron/agent-import/routes.ts`
- Modify: `electron/server.ts` (register `registerAgentImportRoutes(...)` alongside existing data routes)
- Test: `electron/agent-import/importer.test.ts`

**Interfaces:**
- Consumes: `AgentImportRegistry`, `normalizeExternalMessages`, `ImportedFromMetadata`, `pickAutomatedTurnModel`, `databaseService`
- Produces in `importer.ts`:
  - `export function isSafeProjectWorkspacePath(rawPath: string | undefined, homeDir?: string): string | null`
  - `export interface ImportBatchItem { agent: AgentId; sessionId: string }`
  - `export interface ImportBatchResult { imported: Array<{ agent: AgentId; sessionId: string; threadId: string; title: string; messageCount: number; workspaceId: string | null }>; skipped: Array<{ agent: AgentId; sessionId: string; existingThreadId: string }>; errors: Array<{ agent: AgentId; sessionId: string; error: string }> }`
  - `export async function importAgentSessions(deps: ImporterDeps, items: ImportBatchItem[], mode?: 'skip' | 'duplicate'): Promise<ImportBatchResult>`
- Produces in `routes.ts`:
  - `export function isLoopbackAddress(addr: string | undefined): boolean`
  - `export function registerAgentImportRoutes(app: express.Express, deps: AgentImportRouteDeps): void`
    - `GET /api/agent-import/sources`
    - `GET /api/agent-import/sessions`
    - `GET /api/agent-import/sessions/:agent/:sessionId/preview`
    - `POST /api/agent-import/import`

- [ ] **Step 1: Write failing tests in `electron/agent-import/importer.test.ts`**

Cover:
1. `isSafeProjectWorkspacePath`: rejects missing path, file (not dir), `/`, `$HOME`, `/tmp/...`, `~/.minimax/sessions/...`; accepts valid existing project directory.
2. Workspace matching: attaches to active non-temporary workspace; leaves `workspaceId = null` when matching workspace is archived (`archivedAt != null`); creates workspace and calls `broadcast('workspace_created', ...)` when no workspace exists for a valid directory.
3. Atomic import: creates thread with `tools: '__auto__'`, `skillIds: '__auto_skill__'`, resolved model via fallback chain, `metadata.importedFrom` + `metadata.activePath`, and all normalized messages inside one transaction, then broadcasts `thread_created`.
4. `mode: 'skip'` skips already-imported sessions while `mode: 'duplicate'` (default) creates a new copy non-destructively.
5. `isLoopbackAddress` + Express route test: returns `403` for non-loopback `remoteAddress` (e.g. `192.168.1.50`), returns `200` for `127.0.0.1` / `::1` / `::ffff:127.0.0.1`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/agent-import/importer.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `importer.ts`, `routes.ts`, and wire `registerAgentImportRoutes` in `electron/server.ts`**

Wire `registerAgentImportRoutes(this.app, ...)` in `electron/server.ts` right next to `this.app.post('/api/data/import', ...)` around line 9733.

- [ ] **Step 4: Run backend tests & typecheck**

Run: `pnpm exec vitest run electron/agent-import/ && pnpm typecheck`
Expected: All tests PASS and zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add electron/agent-import/importer.ts electron/agent-import/routes.ts electron/agent-import/importer.test.ts electron/server.ts
git commit -m "feat(agent-import): add atomic thread importer and loopback REST routes"
```

---

### Task 6: Localization Strings & Go API Client

**Files:**
- Modify: `shared/locales/en.json`
- Modify: `shared/locales/zh.json`
- Modify: `shared/locales/ja.json`
- Modify: `desktop-native/internal/i18n/locales/en.json`
- Modify: `desktop-native/internal/i18n/locales/zh.json`
- Modify: `desktop-native/internal/i18n/locales/ja.json`
- Create: `desktop-native/internal/api/agent_import.go`
- Test: `desktop-native/internal/api/agent_import_test.go`

**Interfaces:**
- Produces in `desktop-native/internal/api/agent_import.go`:
  - `type AgentImportSource struct { ID, Name, DataPath string; Detected bool; SessionCount int }`
  - `type AgentImportSession struct { Agent, SessionID, Title, CWD, Model, CreatedAt, UpdatedAt, SourcePath, ImportedThreadID string; MessageCount int }`
  - `type AgentImportItem struct { Agent, SessionID string }`
  - `type AgentImportResult struct { Imported []AgentImportImportedItem; Skipped []AgentImportSkippedItem; Errors []AgentImportErrorItem }`
  - `func (c *Client) AgentImportSources(ctx context.Context, refresh bool) ([]AgentImportSource, error)`
  - `func (c *Client) AgentImportSessions(ctx context.Context, agent, query string, limit int, refresh bool) ([]AgentImportSession, error)`
  - `func (c *Client) AgentImportRun(ctx context.Context, items []AgentImportItem, mode string) (*AgentImportResult, error)`

- [ ] **Step 1: Write failing Go API client test in `desktop-native/internal/api/agent_import_test.go`**

Use `httptest.NewServer` to verify query params, JSON decoding, and POST body for `AgentImportSources`, `AgentImportSessions`, and `AgentImportRun`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd desktop-native && go test ./internal/api -run TestAgentImport`
Expected: FAIL.

- [ ] **Step 3: Implement `agent_import.go` and add `agentImport.*` locale keys to EN/ZH/JA in both `shared/locales/` and `desktop-native/internal/i18n/locales/`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd desktop-native && go test ./internal/api -run TestAgentImport && go test ./internal/i18n/...`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add shared/locales/ desktop-native/internal/i18n/locales/ desktop-native/internal/api/agent_import.go desktop-native/internal/api/agent_import_test.go
git commit -m "feat(agent-import): add i18n strings and desktop-native API client"
```

---

### Task 7: Native MyGo Import Dialog & Entry Points

**Files:**
- Create: `desktop-native/internal/app/agent_import_dialog.go`
- Test: `desktop-native/internal/app/agent_import_dialog_test.go`
- Modify: `desktop-native/internal/app/app.go` (add `agentImport *agentImportState` field on `App` and render `a.agentImportDialog(c, p)` in root overlays)
- Modify: `desktop-native/internal/app/settings_data.go` (add "Import from Agents" button in `dataSManageCard`, gated on `!webBuild && !a.rcRemote()`)
- Modify: `desktop-native/internal/app/menus_more.go` (add "Import from Agents..." item in sidebar More menu, gated on `!webBuild && !a.rcRemote()`)

**Interfaces:**
- Consumes: `api.Client.AgentImportSources`, `AgentImportSessions`, `AgentImportRun`, `a.openThread(id)`, `a.refreshThreads()`, `a.toast(...)`, `dataSDialog` styling helpers
- Produces:
  - `func (a *App) openAgentImportDialog()`
  - `func (a *App) agentImportDialog(c *ui.Context, p *theme.Palette)`

- [ ] **Step 1: Write failing Go UI test in `desktop-native/internal/app/agent_import_dialog_test.go`**

Test with a stub HTTP server:
1. Opening dialog loads sources & sessions and renders source filter pills + session titles + "Imported" badge with "Open" action.
2. Filtering by agent tab and search query narrows visible rows.
3. Selecting a session and clicking Import calls `POST /api/agent-import/import`, closes the dialog, and navigates to the imported thread ID.
4. Entry points are hidden when `rcRemote()` is true.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd desktop-native && go test ./internal/app -run TestAgentImport`
Expected: FAIL.

- [ ] **Step 3: Implement `agent_import_dialog.go` and wire into `app.go`, `settings_data.go`, and `menus_more.go`**

Match existing dialog visual language (`dataSDialog` / palette tokens / `ui.Scroll` / search input / filter pills / multi-select checkboxes / "Imported" badge + "Open" button / loading spinner / error state).

- [ ] **Step 4: Run full verification suite**

Run:
```bash
pnpm exec vitest run electron/agent-import/
pnpm typecheck
pnpm build:server
cd desktop-native && go test ./internal/api/... ./internal/i18n/... && go test ./internal/app -run "TestAgentImport|TestSentFloatOnce"
```
Expected: All unit tests, typecheck, server build, and fence tests PASS.

- [ ] **Step 5: Commit**

```bash
git add desktop-native/internal/app/agent_import_dialog.go desktop-native/internal/app/agent_import_dialog_test.go desktop-native/internal/app/app.go desktop-native/internal/app/settings_data.go desktop-native/internal/app/menus_more.go
git commit -m "feat(agent-import): add native MyGo agent conversation import dialog"
```
