# Client Fingerprint (Codex / Claude Code / None) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a configurable Client Fingerprint setting (`none` | `codex` | `claude-code`) with a global default in Settings → Network and per-provider overrides in Settings → Providers, applied consistently in both Node (`electron/`) and Go (`server-go/`) LLM request pipelines.

**Architecture:** Persist global default at `settings.network.clientFingerprint` (`'none'` default) and per-provider override at `providers.client_fingerprint` (nullable `TEXT`; `null`/empty = follow global). A dedicated fetch wrapper (`electron/client-fingerprint.ts` in Node, `server-go/internal/turns/fingerprint.go` in Go) resolves `provider.clientFingerprint || globalFingerprint || 'none'` and injects Codex CLI or Claude Code CLI wire signatures while preserving user `customHeaders` and auth headers (`x-api-key` / `Authorization`). Desktop UI lives in `desktop-native/internal/app/` (MyGo).

**Tech Stack:** TypeScript (Node/Drizzle/Vitest), Go (`server-go` + `desktop-native` MyGo), SQLite, JSON i18n locales.

**Spec:** `docs/superpowers/specs/2026-12-27-client-fingerprint-design.md`

## Global Constraints

- Every UI change is MyGo in `desktop-native/`; no React/Electron renderer changes.
- Every SQLite schema addition must include idempotent `ALTER TABLE` migrations in both `electron/database-sqlite.ts` and `server-go/internal/schema/tables.go`.
- Explicit user `customHeaders` (provider or model level) always take precedence over fingerprint headers.
- Dedicated OAuth/CLI providers (`claude-subscription`, `copilot`, `acp`, `plugin`) are not altered by this setting.
- `claude-code` fingerprint on API-key providers must NEVER strip `x-api-key` or `Authorization`.
- `claude-code` fingerprint must only apply Anthropic JSON body cloaking when targeting Anthropic Messages format; non-Anthropic endpoints get headers only.

## Review Focus

- Explicit provider override `'none'` must disable a global `'codex'` or `'claude-code'` default (must NOT treat `'none'` as falsy/inherit).
- Invalid/unknown stored values (e.g., typo in DB or settings JSON) must safely normalize to `'none'` without throwing.
- Case-insensitive `customHeaders` collision (e.g., user set `user-agent` lowercase while fingerprint sets `User-Agent`) must respect the user's header.
- Non-string or non-JSON request body (e.g., `undefined`, `FormData`, malformed JSON) must pass through safely without crashing.
- Existing SQLite databases without `client_fingerprint` column must migrate cleanly on startup in both Node and Go.

---

### Task 1: Shared Types, Locales, and Database Schema/Migrations (Node + Go)

**Files:**
- Modify: `shared/types/index.ts`
- Modify: `shared/locales/en.json`, `shared/locales/zh.json`, `shared/locales/ja.json`
- Modify: `electron/database-schema.ts`
- Modify: `electron/database-sqlite.ts`
- Modify: `electron/network.ts`
- Modify: `server-go/internal/schema/tables.go`
- Modify: `server-go/internal/providers/row.go`
- Update: `server-go/internal/schema/testdata/schema.golden`, `server-go/internal/schema/testdata/schema-old.golden` (if schema test checks exact dump)

**Interfaces:**
- Produces: `ClientFingerprint = 'none' | 'codex' | 'claude-code'` in `shared/types/index.ts`
- Produces: `network.clientFingerprint` normalized in `electron/network.ts` (`getNetworkSettings().clientFingerprint`)
- Produces: `providers.client_fingerprint` column in Node Drizzle schema + SQLite migration + Go schema + Go `providers` row mapping.

- [ ] **Step 1: Add `ClientFingerprint` type and `network.clientFingerprint` in `shared/types/index.ts` and `electron/network.ts`**
- [ ] **Step 2: Add `clientFingerprint` column to `electron/database-schema.ts`, migration to `electron/database-sqlite.ts`, and `server-go/internal/schema/tables.go` + `server-go/internal/providers/row.go`**
- [ ] **Step 3: Add i18n keys (`settings.network.clientFingerprint*`, `settings.providersUi.clientFingerprint*`) to `shared/locales/{en,zh,ja}.json` and sync to `desktop-native/internal/i18n`**
- [ ] **Step 4: Run `cd server-go && go test ./internal/schema/... ./internal/providers/...`** and update golden if needed.

---

### Task 2: Node Client Fingerprint Wrapper (`electron/client-fingerprint.ts`) + Wiring

**Files:**
- Create: `electron/client-fingerprint.ts`
- Create: `electron/client-fingerprint.test.ts`
- Modify: `electron/ai-model.ts`
- Modify: `electron/server.ts`

**Interfaces:**
- Produces:
  - `normalizeClientFingerprint(value: unknown): ClientFingerprint`
  - `resolveClientFingerprint(providerFingerprint: unknown, globalFingerprint: unknown): ClientFingerprint`
  - `wrapFetchWithClientFingerprint(baseFetch: typeof fetch, opts: { fingerprint: ClientFingerprint; isAnthropic: boolean; sessionKey?: string; protectedHeaders?: Record<string, string> }): typeof fetch`
- Consumes: `claudeSubscriptionService` (`buildCloakedRequest`, `signBillingHeaderCCH`, `getUserAgent`, `getSessionId`, `getStainlessHeaders`, `refreshClaimedCliVersion`), `getNetworkSettings()`.

- [ ] **Step 1: Write unit tests in `electron/client-fingerprint.test.ts`** covering:
  - Resolution precedence (`provider: 'none'` beats `global: 'codex'`, `provider: null` inherits global, unknown value → `'none'`)
  - Codex headers (`User-Agent`, `originator`, `session_id`, conditional `OpenAI-Beta: responses=experimental` on `/responses`)
  - Claude Code on Anthropic Messages (headers + billing/prefix/metadata body cloaking + preserves `x-api-key`)
  - Claude Code on OpenAI-compatible endpoint (headers only, body untouched)
  - Case-insensitive `protectedHeaders` (`customHeaders`) precedence + non-JSON body passthrough
- [ ] **Step 2: Run `pnpm exec vitest run electron/client-fingerprint.test.ts`** (verify FAIL before implementation).
- [ ] **Step 3: Implement `electron/client-fingerprint.ts`** and wire it into `electron/ai-model.ts` (`getRawAIModel`) and `electron/server.ts` (`getAIModel`) for standard API providers.
- [ ] **Step 4: Run `pnpm exec vitest run electron/client-fingerprint.test.ts`** (verify PASS).

---

### Task 3: Go `server-go` Client Fingerprint Parity

**Files:**
- Create: `server-go/internal/turns/fingerprint.go`
- Create: `server-go/internal/turns/fingerprint_test.go`
- Modify: `server-go/internal/turns/runner.go`
- Modify: `server-go/internal/turns/rawcustom.go`
- Modify: `server-go/internal/turns/aimodel.go` (or wherever non-custom provider models are built)

**Interfaces:**
- Produces:
  - `ResolveClientFingerprint(providerVal, globalVal string) string`
  - `wrapClientFingerprintFetch(base ahttp.FetchFunc, opts fingerprintOpts) ahttp.FetchFunc`
- Consumes: `claudesub.Service` (`Cloak`, `SignBillingHeaderCCH`, `UserAgent`, `SessionID`, `StainlessHeaders`) and `settings` (`network.clientFingerprint`).

- [ ] **Step 1: Write unit tests in `server-go/internal/turns/fingerprint_test.go`** mirroring the Node test matrix.
- [ ] **Step 2: Run `cd server-go && go test ./internal/turns/... -run TestClientFingerprint`** (verify FAIL).
- [ ] **Step 3: Implement `server-go/internal/turns/fingerprint.go`** and wire into `runner.go` / `rawcustom.go` / `aimodel.go`.
- [ ] **Step 4: Run `cd server-go && go test ./internal/turns/...`** (verify PASS).

---

### Task 4: Desktop Native (MyGo) Settings UI & API

**Files:**
- Modify: `desktop-native/internal/api/settings_providers.go`
- Modify: `desktop-native/internal/app/settings_network.go`
- Modify: `desktop-native/internal/app/settings_providers_detail.go`
- Modify: `desktop-native/internal/app/settings_providers_dialogs.go` (custom provider creation dialog, optional/clean default)
- Modify: `desktop-native/internal/app/settings.go` (search keywords)
- Test: `desktop-native/internal/app/settings_fingerprint_test.go`

**Interfaces:**
- Consumes: `network.clientFingerprint` setting key, `ProvConfig.ClientFingerprint` JSON field (`clientFingerprint`), i18n keys from Task 1.

- [ ] **Step 1: Add `ClientFingerprint` to `api.ProvConfig` and default `"network.clientFingerprint": "none"` in `settings_network.go`.**
- [ ] **Step 2: Add Client Fingerprint card/select in `settings_network.go` and provider override select in `settings_providers_detail.go` (predefined API providers + custom providers, excluding `claude-subscription` and `copilot`).**
- [ ] **Step 3: Add search keywords in `settings.go` and unit test in `desktop-native/internal/app/settings_fingerprint_test.go`.**
- [ ] **Step 4: Run `cd desktop-native && go test ./internal/app/... ./internal/api/...`.**

---

### Task 5: Full Verification

- [ ] **Step 1: Run `pnpm typecheck`**
- [ ] **Step 2: Run `pnpm exec vitest run electron/client-fingerprint.test.ts`**
- [ ] **Step 3: Run `cd server-go && go test ./internal/schema/... ./internal/providers/... ./internal/turns/...`**
- [ ] **Step 4: Run `cd desktop-native && go test ./internal/api/... ./internal/app/...`**
