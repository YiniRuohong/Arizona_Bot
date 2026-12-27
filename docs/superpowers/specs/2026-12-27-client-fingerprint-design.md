# Client Fingerprint (Codex / Claude Code / None) Design

## Intent & Why

Users connecting Alma to upstream APIs or relay gateways often encounter strict client validation checks that only accept requests resembling **Codex CLI** or **Claude Code CLI**. Adding a configurable **Client Fingerprint** (`无` / `Codex` / `Claude Code`) lets users pass these endpoint checks without manually crafting and maintaining fragile `customHeaders` JSON on every provider.

## Goals, Non-Goals & Anti-Goals

### Goals
- Provide a global default **Client Fingerprint** setting in **Settings → Network**: `none` (无), `codex` (Codex), or `claude-code` (Claude Code). Default: `none`.
- Provide a per-provider override in **Settings → Providers** (for standard API providers: `openai`, `anthropic`, `custom`, `openrouter`, `deepseek`, `azure`, `google`, `moonshot`, `volcengine`, `ollama`, `aihubmix`, `zai-coding-plan`, `kimi-coding-plan`, `opencode-go`, `cloudflare-ai-gateway`): `inherit` (跟随全局, stored as `null`/empty), `none` (无), `codex` (Codex), or `claude-code` (Claude Code).
- Resolve effective fingerprint per request as: `provider.clientFingerprint || settings.network.clientFingerprint || 'none'`.
- Apply the resolved fingerprint consistently in both Node (`electron/`) and Go (`server-go/`) request pipelines.
- Preserve explicit user-configured `customHeaders` (provider-level and model-level) as highest precedence over fingerprint defaults.

### Non-Goals
- Changing agent persona, system instructions for coding style, or tool schemas beyond what is needed for upstream API client validation.
- Modifying dedicated OAuth/CLI providers that manage their own wire identity (`claude-subscription`, `copilot`, `acp`, `plugin`).
- Adding any React/Electron UI (all UI changes go in `desktop-native/` MyGo).

### Anti-Goals
- Breaking existing `claude-subscription` OAuth cloaking or stripping user `x-api-key` / `Authorization` headers when applying `claude-code` fingerprint to API-key providers.
- Injecting Anthropic-only JSON body fields (`system` array, `metadata.user_id`) into OpenAI Chat Completions / Responses payloads.
- Causing "no such column" crashes on existing SQLite databases (must include idempotent `ALTER TABLE` migrations in both Node and Go).

## Approaches Considered

1. **Approach A: Global setting only (Settings → Network)**
   - Simple one-switch UX, smallest diff.
   - Tradeoff: painful when mixing multiple relays (e.g., an OpenAI relay expecting Codex and an Anthropic relay expecting Claude Code).
2. **Approach B: Per-provider setting only (Settings → Providers)**
   - Safe for multi-relay setups, avoids sending the wrong signature to unrelated providers.
   - Tradeoff: no global toggle; requires configuring every provider individually.
3. **Approach C (Chosen): Global default + per-provider override**
   - Combines a global default in **Settings → Network** with an optional per-provider override (`跟随全局` / `无` / `Codex` / `Claude Code`) in **Settings → Providers**.
   - Works as a single global switch out of the box while still supporting mixed multi-relay setups cleanly.

## Data Model & Contracts

- **Shared Type** (`shared/types/index.ts`):
  - `export type ClientFingerprint = 'none' | 'codex' | 'claude-code';`
  - `AppSettings.network.clientFingerprint?: ClientFingerprint;` (default `'none'`)
- **Database Schema & Migration**:
  - `providers` table adds nullable column `client_fingerprint TEXT` (`null` / `''` = follow global; `'none' | 'codex' | 'claude-code'` = explicit override).
  - Add idempotent migration in `electron/database-sqlite.ts` (`runMigrations()`) and `server-go/internal/schema/` (`tables.go` + `migrations.go`), and wire through `server-go/internal/providers/row.go` and provider CRUD endpoints.
- **Desktop Native API & UI**:
  - `desktop-native/internal/api/settings_providers.go`: add `ClientFingerprint string \`json:"clientFingerprint,omitempty"\`` to `ProvConfig`.
  - `desktop-native/internal/app/settings_network.go`: add a "Client Fingerprint" (`客户端特征`) card/select row in Network settings with options `none` / `codex` / `claude-code`, default `"none"`.
  - `desktop-native/internal/app/settings_providers_detail.go`: add a "Client Fingerprint" select row in provider cards (built-in API providers & custom providers, excluding ACP/plugin/claude-subscription/copilot) with options `""` (Follow Global) / `none` / `codex` / `claude-code`.
  - `desktop-native/internal/app/settings.go`: add search keywords (`fingerprint`, `codex`, `claude code`, `特征`, `伪装`) to `network` and `providers`.
  - `shared/locales/{en,zh,ja}.json` & `desktop-native/internal/i18n/`: add localized labels and descriptions.

## Fingerprint Wire Behavior

Implemented as a composable fetch wrapper (`wrapFetchWithClientFingerprint` in Node `electron/client-fingerprint.ts` and Go `server-go/internal/turns/fingerprint.go`):

1. **`none`**: No-op (returns original `fetch`).
2. **`codex`**:
   - Sets headers (unless explicitly overridden by user `customHeaders`):
     - `User-Agent`: `codex_cli_rs/0.114.0 (<OS>; <arch>) Terminal` (forces over SDK's `ai-sdk/...` User-Agent unless user explicitly set `User-Agent` in `customHeaders`)
     - `originator`: `codex_cli_rs`
     - `session_id`: stable per-thread/conversation session ID (falls back to a per-client UUID)
     - `OpenAI-Beta`: `responses=experimental` (only when request URL targets `/responses`)
   - Leaves request body untouched so both OpenAI Chat Completions and Responses API relays work cleanly.
3. **`claude-code`**:
   - Reuses existing Claude Code cloaking helpers (`claudeSubscriptionService.buildCloakedRequest` + `signBillingHeaderCCH` in Node; `claudesub.Service.Cloak` + `SignBillingHeaderCCH` in Go) when the request is Anthropic Messages format (provider type `anthropic`, or `custom` with `apiFormat === 'anthropic'`, or URL path ending in `/messages`):
     - Applies Claude Code headers (`User-Agent: claude-cli/<ver> (external, cli)`, `x-app: cli`, `anthropic-beta`, `anthropic-dangerous-direct-browser-access: true`, `anthropic-version: 2023-06-01`, `X-Claude-Code-Session-Id`, `x-client-request-id`, `x-stainless-*`).
     - Applies Anthropic body cloaking (billing header + Claude Code system prefix + `metadata.user_id` + CCH body hash signature).
     - **Important**: preserves the provider's existing `x-api-key` / `Authorization` header (never strips it like OAuth `claude-subscription`).
   - For non-Anthropic JSON endpoints (e.g., OpenAI-compatible relays checking headers only):
     - Applies Claude Code HTTP headers (`User-Agent: claude-cli/<ver> (external, cli)`, `x-app: cli`, `X-Claude-Code-Session-Id`, `x-client-request-id`, `x-stainless-*`) without mutating the JSON body.
   - Any header explicitly set in `customHeaders` (provider or model level) takes precedence over fingerprint headers.

## Verification Plan

- Node unit tests (`electron/client-fingerprint.test.ts`): resolution order (`provider > global > none`), Codex headers & Responses beta header, Claude Code Anthropic body + header cloaking preserving `x-api-key`, Claude Code non-Anthropic header-only mode, `customHeaders` precedence.
- Go unit tests (`server-go/internal/turns/fingerprint_test.go`): matching test matrix for Go parity + schema migration tests.
- Desktop native tests (`desktop-native/internal/app/`): settings defaults and UI rendering/save behavior.
- Typecheck & test suite: `pnpm typecheck`, `pnpm exec vitest run electron/client-fingerprint.test.ts`, `cd server-go && go test ./internal/turns/... ./internal/schema/...`, `cd desktop-native && go test ./internal/app/... ./internal/api/...`.
