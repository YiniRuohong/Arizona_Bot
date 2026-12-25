# Agent Conversation Import Design

Date: 2026-12-26
Status: Proposed (awaiting approval)

## 1. Intent & Why

Users often work across multiple local coding agents on the same machine (Claude Code, Codex, Antigravity, MiniMax Code, ZCode, etc.) and want to bring an existing conversation into Alma and **continue the conversation seamlessly** using Alma's models, workspace tools, and UI.

Today, Alma only supports exporting/importing its own full backup archive (`GET /api/data/export`, `POST /api/data/import`) and exporting a single thread. There is no way to browse local sessions from other agents and import them as native, resumable Alma threads.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Seamless continuation in Alma**: Imported sessions become first-class Alma `chat_threads` + `chat_messages` (with valid `parentId`/`slotId`/`depth` message graph and `UIMessage` parts) so users can immediately send follow-up turns with any model configured in Alma.
- **5 built-in local agent adapters (extensible architecture)**:
  1. **Claude Code** (`~/.claude/projects/*/*.jsonl`)
  2. **Codex** (`~/.codex/sessions/**/rollout-*.jsonl` and legacy `rollout-*.json`)
  3. **Antigravity** (`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`)
  4. **MiniMax Code** (`~/.minimax/v2/sqlite/runtime-state.sqlite`)
  5. **ZCode** (`~/.zcode/cli/db/db.sqlite`)
- **Workspace continuity**: If the external session has a valid local working directory (`cwd` / `workspace_dir` / `directory`), automatically match an existing Alma workspace with the same path or create one, and attach `workspaceId` to the imported thread.
- **Safe tool/reasoning preservation for cross-model continuation**: Preserve external tool calls and reasoning in a model-safe form so continuation never fails due to foreign tool schemas or oversized raw tool outputs, while still letting the user and LLM see what files/commands were run.
- **Duplicate protection**: Record source provenance (`metadata.importedFrom = { agent, sessionId, sourcePath, importedAt }`) on imported threads, show an "Imported" badge with an "Open" shortcut in the picker UI, and keep explicit imports strictly non-destructive (creating a fresh copy rather than overwriting a thread the user may have already continued in Alma).
- **Native MyGo UI**: Provide an intuitive "Import from Local Agents" dialog in `desktop-native/` accessible from both the sidebar (next to New Chat / sidebar menu) and Settings → Data Management, with agent filter tabs, search, multi-select, and auto-navigation after single-thread import. Gated to local desktop only (`!webBuild && !a.rcRemote()`).

### Non-Goals
- Two-way live sync back to external agents' databases or JSONL files (all external reads are strictly **read-only**).
- Importing external agent credentials, API keys, MCP configs, or settings (this feature is strictly for conversations).
- Re-executing or replaying external tool calls during import.
- Mobile (iOS/Android) UI for local agent scanning (local coding agents live on the desktop machine).

### Anti-Goals
- **Never mutate external agent files**: SQLite databases from MiniMax Code and ZCode must always be opened read-only (`readonly: true`, never creating WAL/SHM side effects or locking active agents).
- **Never break LLM continuation**: Never emit raw foreign `tool-*` UIMessage parts whose tool names/schemas don't exist in Alma's active toolset, which would cause OpenAI/Anthropic/Gemini APIs to reject follow-up requests with 400 errors.
- **Never block the UI or server event loop** when scanning hundreds of large JSONL files (use bounded header/tail scanning for list previews, only full-parse on preview/import).
- **Never violate Alma thread ledger invariants** (`postmortem/011`, `postmortem/364`): imported threads are persisted atomically in SQLite before broadcasting `thread_created` and opening the thread in the UI.

## 3. Approaches Considered

### Approach A (Selected): Extensible Backend Import Engine + Native MyGo Picker Dialog
- Build a pluggable `AgentSessionAdapter` registry in `electron/agent-import/` with 5 initial adapters, exposed via `/api/agent-import/*` endpoints (automatically proxied through `server-go` when Go doesn't handle the route).
- Build a native MyGo modal dialog in `desktop-native/internal/app/` for browsing, searching, filtering by agent, and importing one or multiple sessions.
- Convert external messages into native Alma `chat_threads` + `chat_messages` with safe, truncated tool-activity context blocks and automatic workspace matching.
- **Trade-offs**: Moderate implementation scope across Node backend and Go native UI, but delivers a polished desktop experience, clean extensibility for future agents (Cursor, OpenCode, Gemini CLI, etc.), and reliable cross-model continuation.

### Approach B (Rejected): Text-Only Lightweight Import
- Same UI and adapters, but drops all tool calls and reasoning, keeping only plain user/assistant text.
- **Why rejected**: Loses critical coding context (which files were inspected/edited, which commands failed/succeeded), making continuation on coding tasks noticeably less accurate.

### Approach C (Rejected): CLI / Skill-Only Import
- Implement only an `alma import` CLI command without a native picker UI.
- **Why rejected**: Browsing and searching across hundreds of local sessions from 5 agents to pick the right one to resume is much better served by a native visual picker.

## 4. Architecture & Data Flow

### 4.1 Backend Module (`electron/agent-import/`)

```text
electron/agent-import/
├── types.ts          # Shared interfaces: AgentId, ExternalSessionSummary, ExternalMessage, AgentAdapter
├── normalize.ts      # Converts ExternalMessage[] -> Alma UIMessage[] (safe tool summaries, truncation, graph linking)
├── registry.ts       # Registers all adapters, handles parallel discovery, search/filtering, deduplication lookup
├── importer.ts       # Atomic SQLite transaction: workspace match/create, chat_threads + chat_messages insert, broadcast
├── adapters/
│   ├── claude-code.ts
│   ├── codex.ts
│   ├── antigravity.ts
│   ├── minimax-code.ts
│   └── zcode.ts
└── *.test.ts         # Unit tests with synthetic fixtures for every adapter + normalizer + importer
```

#### Core Types
- `AgentId`: `'claude-code' | 'codex' | 'antigravity' | 'minimax-code' | 'zcode'`
- `ExternalSessionSummary`:
  - `agent: AgentId`
  - `sessionId: string` (unique within agent)
  - `title: string` (explicit title if available, else first user prompt trimmed to 80 chars)
  - `cwd?: string` (working directory path if available)
  - `model?: string` (original model name, informational)
  - `createdAt: string` (ISO-8601)
  - `updatedAt: string` (ISO-8601)
  - `messageCount?: number` (exact for SQLite sources; estimated or omitted if expensive for huge JSONL)
  - `sourcePath: string` (file/db path for debugging/provenance)
  - `importedThreadId?: string` (populated by comparing against existing Alma threads' `metadata.importedFrom`)
- `ExternalTurnItem`:
  - `role: 'user' | 'assistant'`
  - `text: string`
  - `reasoning?: string`
  - `toolCalls?: Array<{ name: string; inputSummary?: string; outputSummary?: string; isError?: boolean }>`
  - `timestamp: string`

#### Adapter Details (Verified Against Local Formats)
1. **Claude Code** (`~/.claude/projects/*/*.jsonl`, overridable via env/config for tests):
   - Skip `isSidechain === true` and non-conversation records (`file-history-snapshot`, `api-request*`, `cost-state`, etc.).
   - Extract `user` messages (string `message.content` or array of `{type: 'text'}` blocks; attach `{type: 'tool_result'}` blocks to the preceding assistant's matching `tool_use` call).
   - Extract `assistant` messages: `{type: 'text'}` -> text, `{type: 'thinking'}` -> reasoning, `{type: 'tool_use'}` -> toolCalls.
   - Merge consecutive assistant records belonging to the same turn (Claude Code writes separate JSONL lines per content block/step).
   - `cwd` from record `.cwd`; `sessionId` from filename / `.sessionId`.
2. **Codex** (`~/.codex/sessions/**/*.jsonl` and legacy `rollout-*.json`):
   - Read `session_meta` for `session_id`/`id`, `cwd`, `timestamp`.
   - Read `response_item` records:
     - `payload.type === 'message'` with `role === 'user'` or `'assistant'` (skip `developer`/`system` instructions and `<app-context>` / `<environment_context>` wrappers).
     - `payload.type === 'reasoning'` -> reasoning summary text.
     - `payload.type === 'custom_tool_call'` / `'function_call'` + matching `*_output` -> toolCalls.
3. **Antigravity** (`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`):
   - Prefer `transcript.jsonl` (compact, already bounded); fall back to `transcript_full.jsonl` if absent.
   - `source === 'USER_EXPLICIT' && type === 'USER_INPUT'`: extract content inside `<USER_REQUEST>...</USER_REQUEST>` (stripping `<ADDITIONAL_METADATA>` / injected `<SYSTEM_MESSAGE>`).
   - `source === 'MODEL' && type === 'PLANNER_RESPONSE'`: extract `content` as assistant text (and tool call metadata if present).
   - `source === 'MODEL' && type === 'GENERIC'`: summarize tool invocation/result steps into the assistant turn's `toolCalls`.
   - Extract `cwd` if present in metadata/workspace path; `sessionId` is the brain UUID directory name.
4. **MiniMax Code** (`~/.minimax/v2/sqlite/runtime-state.sqlite`, opened read-only via `better-sqlite3` with `{ readonly: true, fileMustExist: true }`):
   - Query `local_runtime_sessions` where `archived = 0 AND visibility <> 'hidden' AND session_kind IN ('conversation', 'task', 'unknown')`, ordered by `updated_at_ms DESC`.
   - Load messages from `local_runtime_message_rows` ordered by `id ASC` for the selected `session_id`; parse `data_json` (`msg_content`, `role`, tool/reasoning fields if present).
   - `cwd` from `project_workspace_dir || workspace_dir`.
5. **ZCode** (`~/.zcode/cli/db/db.sqlite`, opened read-only via `better-sqlite3` with `{ readonly: true, fileMustExist: true }`):
   - Query `session` where `time_deleted IS NULL`, ordered by `time_updated DESC`.
   - Load `message` rows (`ORDER BY sequence ASC, time_created ASC`) and join `part` rows (`ORDER BY sequence ASC, time_created ASC`).
   - Parse `message.data` JSON for `role` and `part.data` JSON (`type: 'text'`, `'reasoning'`, `'tool'`/`'tool-invocation'`).
   - `cwd` from `directory || path || owner_project_path`.

### 4.2 Normalization & Continuation Safety (`normalize.ts`)

To guarantee that imported threads can be continued with **any** Alma provider/model (OpenAI, Anthropic, Google, etc.):
- Consecutive messages of the same role are merged cleanly into alternating `user` / `assistant` turns (filtering empty turns).
- Each message is stored as a standard Alma `UIMessage`:
  - `parts`:
    - Optional `{ type: 'reasoning', text: '...' }` (truncated to e.g. 4,000 chars per turn if huge).
    - `{ type: 'text', text: '...' }` containing the message text plus, when `toolCalls` exist on an assistant turn, a compact, clearly delimited Markdown summary block (e.g. `<details><summary>Tool activity (N calls)</summary>...</details>` or clean fenced summary lines) showing tool name, key argument (file path / command), and truncated output (max ~500 chars per tool output, max ~4,000 chars total tool summary per turn).
- **Why text-embedded tool summaries instead of raw `tool-*` parts?**
  Alma's `buildTurnHistory` / AI SDK sends `tool-*` parts as native function calls to the LLM API; foreign tool names/argument schemas (like Codex's `exec_command` or Antigravity's `run_command`) are not registered in Alma's active toolset and cause provider 400 errors on continuation. Embedding concise tool activity as readable text keeps 100% compatibility across all models while preserving full factual context for the next turn.
- **Model, tools & skills for imported thread**: Resolve `thread.model` using Alma's existing fallback chain (`chat.defaultModel` → most recent thread's model → first enabled provider model, or `null` if no provider is configured), set `tools: '__auto__'` and `skillIds: '__auto_skill__'` so the user can immediately send a follow-up turn, and store the foreign model name in `thread.metadata.importedFrom.originalModel`.
- **Workspace matching & creation rules**:
  - Normalize `cwd` with `path.resolve`. Ignore and leave `workspaceId = null` if `cwd` does not exist on disk, is not a directory, is `/` or `$HOME`, is inside OS temp dirs (`/tmp`, `/var/folders`, `os.tmpdir()`), or is an internal agent scratch workspace (e.g. `~/.minimax/sessions/...`). Always record the raw `cwd` in `thread.metadata.importedFrom.cwd`.
  - For valid project directories, look up an existing non-archived, non-temporary workspace with the same resolved path.
  - If an **archived** workspace matches that path, do **not** attach to it (which would hide the imported thread in the sidebar) and do **not** silently unarchive it; leave `workspaceId = null`.
  - If no active workspace matches, create a new standard workspace for that directory and broadcast `workspace_created` so the sidebar refreshes.
- **Database insertion**: Insert `chat_threads` + all `chat_messages` (with linear `parentId`, `slotId`, `depth = 0..N-1`) + `thread.metadata.activePath` inside a **single SQLite transaction**, then broadcast `thread_created` via WebSocket so all connected clients update immediately.

### 4.3 REST API Endpoints (`electron/server.ts`)

All routes live under `/api/agent-import/*` (automatically forwarded by `server-go` proxy to Node `alma-server`) and **reject non-loopback requests with HTTP 403** so local agent transcripts are never exposed over LAN/remote origins:
- `GET /api/agent-import/sources`
  - Returns the list of supported agents, whether each is detected on this machine, and session counts/availability.
- `GET /api/agent-import/sessions?agent=<all|agentId>&q=<search>&limit=<n>`
  - Scans detected agents (with lightweight caching, e.g. 15s TTL + `?refresh=1` to force rescan), annotates each session with `importedThreadId` if already imported, and returns sessions sorted by `updatedAt DESC`.
- `GET /api/agent-import/sessions/:agent/:sessionId/preview`
  - Parses and returns metadata + first/last few normalized messages so the user can optionally inspect before importing (or used by tests/CLI).
- `POST /api/agent-import/import`
  - Body: `{ items: Array<{ agent: AgentId; sessionId: string }>, mode?: 'skip' | 'duplicate' }` (default `'duplicate'` — strictly non-destructive; `'replace'` is intentionally omitted so already-continued Alma threads can never be wiped).
  - Returns `{ imported: Array<{ agent, sessionId, threadId, title, messageCount, workspaceId }>, skipped: [...], errors: [...] }`.

### 4.4 Native MyGo UI (`desktop-native/internal/app/`)

- **Entry points** (shown only when `!webBuild && !a.rcRemote()`):
  1. **Settings → Data Management** (`settings_data.go`): Add an "Import from Agents" button alongside "Export Data" and "Import Data".
  2. **Sidebar** (near New Chat / sidebar header action): Add a subtle import icon button / menu item to open the same dialog directly from the main workspace without digging into Settings.
- **Dialog (`agent_import_dialog.go`)**:
  - Modal dialog (~640px wide, matching existing `dataSDialog` / settings dialog styling and theme palette).
  - **Top bar**: Title ("Import from Local Agents") + Refresh button + Search input (filters by title or workspace path).
  - **Source filter pills**: `All` + each detected agent (`Claude Code`, `Codex`, `Antigravity`, `MiniMax Code`, `ZCode`) with count badges; undetected agents hidden or muted.
  - **Session list** (scrollable): Each row shows:
    - Checkbox (multi-select)
    - Agent badge + Session title
    - Subtitle: shortened workspace path (`~/Documents/...`) + relative time + "Imported" badge if `importedThreadId` is set (clicking "Open" on an already-imported row jumps straight to that thread)
  - **Footer**: Selected count + "Import" primary button (shows spinner while importing).
  - **Post-import behavior**:
    - If 1 session was imported: close dialog, refresh thread list, and immediately navigate to the newly imported thread so the user can start typing to continue the conversation.
    - If multiple sessions were imported: close dialog, refresh thread list, show a toast summary (e.g. "Imported 3 conversations"), and navigate to the most recently updated imported thread.
- **Localization**: Add EN / ZH / JA strings to `shared/locales/{en,zh,ja}.json` and sync to `desktop-native/internal/i18n/locales/`.

## 5. Decisions Made & Left to Builder

### Decided
- Approach A (pluggable backend adapters + native MyGo picker dialog).
- Initial 5 agents: Claude Code, Codex, Antigravity, MiniMax Code, ZCode.
- Strictly read-only access to external agent stores.
- Model-safe tool-activity text summaries + automatic workspace matching + Alma default model assignment so imported threads are immediately continuable.
- Entries in both Sidebar and Settings → Data Management.

### Left to Builder (My Calls — Correct if Needed)
- **Tool output truncation budgets**: 500 chars per tool output / 4,000 chars per turn tool summary / 4,000 chars per reasoning block (keeps continuation fast and prevents context overflow).
- **Duplicate handling default**: Already-imported sessions show an "Imported" badge with an "Open" shortcut; selecting and clicking Import creates a fresh copy (non-destructive) unless the user clicks Open.
- **Scan performance**: For JSONL files (Claude Code / Codex / Antigravity), list scan reads only the first ~32KB + file `mtime` (and tail if needed for title) with a 15s in-memory cache; full file parse happens only when importing.
- **No database schema migration required**: Import provenance is stored in the existing `chat_threads.metadata` JSON column (`metadata.importedFrom`), avoiding any destructive schema changes.
