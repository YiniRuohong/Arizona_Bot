# Chrome 扩展视觉优先 + 独立虚拟光标 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade Alma's Chrome extension (`electron/chrome-extension/`) to a visual-first, low-latency autonomous browser runner that drives an independent Shadow DOM virtual cursor synchronized with human-like trusted CDP input.

**Architecture:** Maintain a single persistent `chrome.debugger` session for the duration of a visual task (eliminating per-step attach/detach overhead), capture 1:1 CSS-pixel JPEG screenshots via `clip: { scale: 1 }`, plan Bezier trajectories in `human.js` that fire-and-forget 60fps local animations to an isolated closed-Shadow-DOM cursor overlay (`cursor.js`) while dispatching synchronized `isTrusted` CDP events, and allow up to 3 batched micro-actions per model turn with an O(1) pre-click `elementFromPoint` safety/micro-snap guard.

**Tech Stack:** Chrome Extension Manifest V3 (ES Modules, `chrome.scripting` ISOLATED world, `chrome.debugger` CDP 1.3), Vitest (`pnpm exec vitest run`).

**Spec:** [docs/superpowers/specs/2026-12-27-chrome-visual-cursor-design.md](../../specs/2026-12-27-chrome-visual-cursor-design.md)

## Global Constraints

- Manifest V3 CSP: zero inline scripts or inline event handlers in HTML.
- Virtual cursor DOM must live in `ISOLATED` world inside a `closed` Shadow DOM with `pointer-events: none` and `z-index: 2147483647`; never touch or steal the user's physical mouse or steal tab focus unless user explicitly clicks Focus / triggers handoff.
- Preserve existing slow anti-detection defaults in `human.js` for `agent.js` callers; low-latency mode is opt-in via `opts.fast = true`.
- Preserve consequential-action (`CONSEQUENTIAL_RE`) and secret-field (`password` / OTP) automatic `HANDOFF` guard and `goalAllowsUrl` whitelist in visual mode.
- Always clean up virtual cursor (`cursorHide`) and release/detach CDP in `finally` on completion, pause, error, stop, or user Cancel on Chrome's debugger banner (`t.stoppedByUser`).

## Review Focus

- **Retina / non-1x DPR coordinate drift:** Model coordinates could land at 2x offset if `captureScreenshot` is not clamped to `scale: 1` CSS viewport dimensions or if `norm1000` coordinates are not scaled by `viewport.{width,height}`. (Pinned in Task 3 tests.)
- **User clicks "Cancel" on Chrome's yellow debugger banner (`t.stoppedByUser`):** Must transition cleanly to `phase: "paused"` and hide the cursor rather than spinning into error retries. (Pinned in Task 3 tests.)
- **Consequential button or password input clicked via `click_at`/`type_at`:** Without full DOM scan, visual mode must still trigger `HANDOFF` before dispatching mouse/keyboard events when `probePoint` detects a secret field or consequential label. (Pinned in Task 1 & Task 3 tests.)
- **Navigation mid-batch (`ops: [click_at, type, press]`):** If an earlier op in a batch triggers a URL change or handoff, remaining ops in that batch must abort immediately so they do not type into the wrong page. (Pinned in Task 3 tests.)
- **Cross-origin / restricted `chrome://` or closed tab during cursor injection:** `cursor.js` calls must fail silently (best-effort visual layer) and never crash or abort a CDP action. (Pinned in Task 1 tests.)

---

### Task 1: Independent Virtual Cursor Overlay & O(1) Point Probe (`cursor.js`)

**Files:**
- Create: `electron/chrome-extension/cursor.js`
- Test: `electron/chrome-extension-cursor.test.ts`

**Interfaces:**
- Consumes: `CONSEQUENTIAL_RE` / `isConsequentialName` from `./silent.js` (or exported regex source)
- Produces:
  - `cursorGlide(tabId: number, opts: { from: {x:number,y:number}, c1: {x:number,y:number}, c2: {x:number,y:number}, to: {x:number,y:number}, durationMs: number, label?: string }): Promise<void>`
  - `cursorClick(tabId: number, opts: { x: number, y: number, double?: boolean, label?: string }): Promise<void>`
  - `cursorState(tabId: number, opts: { x?: number, y?: number, state?: 'idle'|'move'|'click'|'type'|'wait', label?: string }): Promise<void>`
  - `cursorHide(tabId: number): Promise<void>`
  - `probePoint(tabId: number, x: number, y: number): Promise<{ x: number, y: number, snapped: boolean, secret: boolean, consequential: boolean, name: string, role: string }>`
  - Pure helper `resolveProbeTarget(hit: ProbeHit | null, neighbors: ProbeHit[], x: number, y: number, consequentialRe: RegExp): ProbeResult` (exported for direct unit testing)

- [ ] **Step 1: Write the failing tests in `electron/chrome-extension-cursor.test.ts`**

```ts
import { describe, expect, it, vi } from 'vitest';

const executeScript = vi.fn();
(globalThis as Record<string, unknown>).chrome = {
    scripting: { executeScript },
};

describe('chrome-extension cursor & point probe', () => {
    it('detects secret and consequential targets at point and never snaps away from them', async () => {
        const { resolveProbeTarget } = await import('./chrome-extension/cursor.js');
        const re = /付款|支付|删除|pay|delete/i;

        const pwd = resolveProbeTarget({ interactive: true, secret: true, name: 'Password', role: 'textbox', x: 200, y: 150 }, [], 200, 150, re);
        expect(pwd).toMatchObject({ secret: true, consequential: false, x: 200, y: 150, snapped: false });

        const pay = resolveProbeTarget({ interactive: true, secret: false, name: '确认支付', role: 'button', x: 300, y: 400 }, [], 300, 400, re);
        expect(pay).toMatchObject({ secret: false, consequential: true, x: 300, y: 400, snapped: false });
    });

    it('micro-snaps within 6px only when center hit is non-interactive', async () => {
        const { resolveProbeTarget } = await import('./chrome-extension/cursor.js');
        const re = /pay|delete/i;

        const direct = resolveProbeTarget({ interactive: true, secret: false, name: 'Search', role: 'button', x: 100, y: 100 }, [{ interactive: true, secret: false, name: 'Other', role: 'button', x: 103, y: 100 }], 100, 100, re);
        expect(direct).toMatchObject({ x: 100, y: 100, snapped: false });

        const snapped = resolveProbeTarget(
            { interactive: false, secret: false, name: '', role: 'container', x: 100, y: 100 },
            [{ interactive: true, secret: false, name: 'Submit', role: 'button', x: 104, y: 102 }],
            100,
            100,
            re
        );
        expect(snapped).toMatchObject({ x: 104, y: 102, snapped: true, name: 'Submit', role: 'button' });
    });

    it('swallows chrome.scripting errors on restricted or closed tabs', async () => {
        executeScript.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
        const { cursorGlide, cursorHide, probePoint } = await import('./chrome-extension/cursor.js');
        await expect(cursorGlide(1, { from: { x: 0, y: 0 }, c1: { x: 10, y: 10 }, c2: { x: 20, y: 20 }, to: { x: 30, y: 30 }, durationMs: 120 })).resolves.toBeUndefined();
        executeScript.mockRejectedValueOnce(new Error('No tab with id'));
        await expect(cursorHide(1)).resolves.toBeUndefined();
        executeScript.mockRejectedValueOnce(new Error('Cannot access'));
        await expect(probePoint(1, 50, 60)).resolves.toMatchObject({ x: 50, y: 60, snapped: false, secret: false, consequential: false });
    });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/chrome-extension-cursor.test.ts`
Expected: FAIL because `./chrome-extension/cursor.js` does not exist.

- [ ] **Step 3: Implement `electron/chrome-extension/cursor.js`**

- Export `resolveProbeTarget(hit, neighbors, x, y, consequentialRe)` implementing the O(1) safety + 6px micro-snap rules.
- Implement `pageCursorCmd(cmd, payload)` injected into `world: "ISOLATED"` via `chrome.scripting.executeScript`:
  - Lazily creates a single `<div data-alma-virtual-cursor>` host on `document.documentElement` with `attachShadow({ mode: "closed" })`, `position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; overflow: hidden;`.
  - Renders a crisp Muse-style SVG pointer + subtle cyan/indigo glow + click ripple ring + compact action pill label, animated smoothly with `requestAnimationFrame` along the exact cubic Bezier `(from, c1, c2, to, durationMs)` and auto-fading after 8000ms idle.
  - Handles `glide`, `click`, `state`, and `hide` (removing host cleanly).
- Implement `pageProbePoint(x, y)` injected into `world: "ISOLATED"` checking `document.elementFromPoint(x, y)` and 4 cross-neighbors at `±6px` (`(x±6, y)`, `(x, y±6)`), returning `{ hit, neighbors }`.
- Export `cursorGlide`, `cursorClick`, `cursorState`, `cursorHide`, `probePoint` — all wrapped in `try/catch` so restricted/closed tabs never throw.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/chrome-extension-cursor.test.ts`
Expected: PASS (3/3 tests green).

- [ ] **Step 5: Commit**

```bash
git add electron/chrome-extension/cursor.js electron/chrome-extension-cursor.test.ts
git commit -m "feat(chrome-ext): add isolated Shadow DOM virtual cursor and O(1) point probe"
```

---

### Task 2: Low-Latency Human Curve Planner & Cursor Sync (`human.js`)

**Files:**
- Modify: `electron/chrome-extension/human.js`
- Test: `electron/chrome-extension-cursor.test.ts` (append `human.js` curve & fast-mode tests)

**Interfaces:**
- Consumes: `send`, `sleep` from `./cdp.js`; `keyOf` from `./layout.js`
- Produces:
  - `planCurve(from: {x:number,y:number}, to: {x:number,y:number}, opts?: { fast?: boolean }): { from, c1, c2, to, steps: number, durationMs: number }`
  - `move(t, x, y, opts?: { buttons?: number, modifiers?: number, fast?: boolean, label?: string, onGlide?: (curve) => void })`
  - `click(t, x, y, opts?: { button?: string, modifiers?: number, double?: boolean, fast?: boolean, label?: string, onGlide?: (curve) => void, onClick?: (info) => void })`
  - `drag(t, p, q, opts?: { fast?: boolean, onGlide?: (curve) => void })`
  - `wheel(t, x, y, dx, dy, opts?: { fast?: boolean, onGlide?: (curve) => void })`
  - `type(t, text, opts?: { fast?: boolean, newline?: string, press?: (k:string)=>Promise<void>, progress?: object })`

- [ ] **Step 1: Add failing tests for `planCurve` and `fast` mode in `electron/chrome-extension-cursor.test.ts`**

Add tests asserting:
1. `planCurve({ x: 100, y: 100 }, { x: 600, y: 400 }, { fast: true })` returns `steps` in `[6, 16]`, `durationMs` in `[90, 220]`, and finite control points `c1, c2` with `from` and `to` preserved.
2. `planCurve({ x: 100, y: 100 }, { x: 101, y: 101 }, { fast: true })` returns `steps >= 1` and `durationMs <= 120`.
3. `click(t, 300, 200, { fast: true, label: '搜索', onGlide, onClick })` invokes `onGlide` once with the planned curve before `mouseMoved`, invokes `onClick` with `{ x: 300, y: 200, double: false, label: '搜索' }`, and finishes under 400ms total.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/chrome-extension-cursor.test.ts`
Expected: FAIL with `planCurve is not a function`.

- [ ] **Step 3: Implement `planCurve` and `opts.fast` + cursor hooks in `electron/chrome-extension/human.js`**

- Extract `planCurve(from, to, opts = {})`:
  - When `opts.fast` is true: `steps = clamp(Math.round(dist / 45), dist < 3 ? 1 : 6, 16)`, `durationMs = clamp(Math.round(90 + dist * 0.16), 90, 220)`.
  - Default (non-fast) keeps existing step count (`dist / rand(18, 30)`, 4..40) and timing (`rand(7, 17)` per step) unchanged.
- In `move`: compute `curve = planCurve(from, { x, y }, opts)`; call `opts.onGlide?.({ ...curve, label: opts.label })` (fire-and-forget); step along the cubic Bezier using `curve.durationMs / curve.steps` when `opts.fast` is true.
- In `click`: pass `opts` through to `move`; when `opts.fast`, settle `25..55ms`, hold `35..65ms`, and call `opts.onClick?.({ x, y, double: Boolean(opts.double), label: opts.label })` on press.
- In `drag` and `wheel`: accept `opts` (`fast`, `onGlide`) and compress inter-notch sleep to `20..40ms` when `opts.fast`.
- In `type`: when `opts.fast` is true, scale typing gaps so each char is `18..45ms` and total typing duration caps around `600ms`, and CJK `compose` uses `Input.insertText` directly with a short natural pause (`25..55ms`) to keep Chinese/Japanese input snappy.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run electron/chrome-extension-cursor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/chrome-extension/human.js electron/chrome-extension-cursor.test.ts
git commit -m "feat(chrome-ext): add low-latency Bezier curve planner and virtual cursor hooks to human.js"
```

---

### Task 3: Visual-First Muse Runner, Persistent CDP & Action Batching (`muse.js`)

**Files:**
- Modify: `electron/chrome-extension/muse.js`
- Test: `electron/chrome-extension-muse.test.ts`

**Interfaces:**
- Consumes:
  - `attach`, `capture`, `detach`, `keep`, `send`, `state` from `./cdp.js`
  - `click`, `drag`, `move`, `type`, `wheel` from `./human.js`
  - `cursorClick`, `cursorGlide`, `cursorHide`, `cursorState`, `probePoint` from `./cursor.js`
  - `keyOf` / named keys from `./keys.js` (or `human.js` key press helper)
- Produces:
  - `decodeMuseDecision(text: string, viewport?: { width: number, height: number })` — supports single op AND `{"ops": [...]}` (max 3), supports `click_at`, `type_at`, `hover_at`, `type`, `press`, `scroll_at`, `drag`, `goto`, `back`, `wait`, `handoff`, `done`, and `coordSpace: "norm1000"` auto-scaling to viewport CSS pixels.
  - `DEFAULT_CONFIG` with `visualCursor: true, strictSilent: false`.
  - `startMuseTask({ ..., mode?: 'visual' | 'silent' })`

- [ ] **Step 1: Add failing tests in `electron/chrome-extension-muse.test.ts`**

Add tests for:
1. Decoding single visual ops (`click_at`, `type_at`, `hover_at`, `scroll_at`, `drag`, `type`, `press`, `wait`) and batched `{"ops": [...]}` (capping/rejecting invalid ops, preserving up to 3 valid ops).
2. `coordSpace: "norm1000"` conversion with `viewport: { width: 1280, height: 800 }` (`x: 500, y: 250` → `x: 640, y: 200`) and viewport clamping.
3. Backward compatibility with existing silent DOM ops (`click`, `fill`, `select`, `handoff`, `done`).

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run electron/chrome-extension-muse.test.ts`
Expected: FAIL because `decodeMuseDecision` does not yet support `ops` batching, `type_at`/`hover_at`/`scroll_at`/`drag`, or `norm1000`.

- [ ] **Step 3: Upgrade `electron/chrome-extension/muse.js`**

- Add `VISUAL_SYSTEM_PROMPT` tailored for visual-first coordinate + virtual cursor operation (concise JSON, 1 action or up to 3 batched micro-actions `{"ops":[...]}`, no DOM ref assumptions, explicit `handoff` for login/OTP/CAPTCHA/payment/delete).
- Update `DEFAULT_CONFIG`: `visualCursor: true, strictSilent: false`.
- Expand `decodeMuseDecision(text, viewport)`:
  - Parse single action object OR `{ ops: [...] }` (normalized to `{ ops: [...] }` when batched, capped at 3).
  - Support `coordSpace: "norm1000"` coordinate scaling against `viewport` and clamp pixel coordinates to `[0, vw - 1]` / `[0, vh - 1]`.
  - Support all visual ops (`click_at`, `type_at`, `hover_at`, `type`, `press`, `scroll_at`, `drag`, `goto`, `back`, `wait`) alongside existing silent DOM ops (`click`, `hover`, `check`, `uncheck`, `fill`, `select`).
- Implement `captureVisualFrame(t)`:
  - Reads `Page.getLayoutMetrics` (`cssVisualViewport || layoutViewport`) for `{ width, height }`.
  - Calls `capture(t, { format: "jpeg", quality: 55, clip: { x: 0, y: 0, width, height, scale: 1 } })`.
  - Returns `{ imageBase64, viewport: { width, height } }`.
- Implement `executeVisualOp(t, tabId, op, viewport)`:
  - Before `click_at` / `type_at`: runs `probePoint(tabId, op.x, op.y)`. If `probe.secret` or `probe.consequential`, throws `new SilentIssue(..., "HANDOFF")`. Uses snapped `(probe.x, probe.y)`.
  - Calls `human.click` / `human.move` / `human.type` / `human.wheel` / `human.drag` with `{ fast: true, label, onGlide: (c) => cursorGlide(tabId, c), onClick: (i) => cursorClick(tabId, i) }`.
  - Supports `press` via CDP `Input.dispatchKeyEvent` (reusing `keys.js` or named key map).
- Update `runLoop()` for visual mode (`st.mode === "visual"`):
  - Attach CDP once (`const t = await attach(tabId); keep(tabId, true);`), clean up in `finally` (`await cursorHide(tabId); keep(tabId, false); await detach(tabId).catch(() => {});`).
  - Check `t.stoppedByUser` before and after every step: if true, transition cleanly to `phase: "paused"` with handoff reason `"你已取消浏览器的调试授权，任务已暂停。"` and exit loop.
  - Skip `silentObserve` during visual steps; send compact `{ goal, step, maxSteps, url, title, viewport, cursor: t.mouse, history }` + `imageBase64`.
  - Execute single op or sequential batch `ops` (breaking out of batch immediately if URL changed or `HANDOFF` / `t.stoppedByUser`).
  - Short settle wait (`220ms`, or wait for tab load if URL changed, max `2500ms`).
  - For `done`, run lightweight visible-text verification (`document.title + "\n" + document.body?.innerText`) via `chrome.scripting.executeScript` to verify `choice.evidence`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run electron/chrome-extension-muse.test.ts electron/chrome-extension-cursor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/chrome-extension/muse.js electron/chrome-extension-muse.test.ts
git commit -m "feat(chrome-ext): visual-first Muse runner with persistent CDP, virtual cursor, and action batching"
```

---

### Task 4: Sidepanel UI Mode Toggle, Background Alignment & Skill Docs

**Files:**
- Modify: `electron/chrome-extension/sidepanel.html`
- Modify: `electron/chrome-extension/sidepanel.js`
- Modify: `electron/chrome-extension/background.js`
- Modify: `electron/skills/bundled/browser/SKILL.md`
- Test: `electron/tools/chromeRelayMuse.test.ts`

**Interfaces:**
- Consumes: `getMuseConfig`, `saveMuseConfig`, `startMuseTask` (`mode: 'visual' | 'silent'`) from `./muse.js`
- Produces: Sidepanel toggle between **视觉虚拟光标模式（默认）** and **纯静默 DOM 模式（无黄条）**, live mode badge, and updated `alma browser task` skill guidance.

- [ ] **Step 1: Update `sidepanel.html` and `sidepanel.js`**

- Add `visualCursorInput` checkbox in `sidepanel.html` settings (checked by default) paired cleanly with `strictSilentInput` (mutually exclusive toggle in `sidepanel.js`: turning on Visual Cursor turns off Strict Silent, and vice versa).
- Update `modeBadge` subtitle dynamically (`视觉虚拟光标模式 · 低延迟拟人操作` vs `零打扰静默模式 · 后台 Alma 标签组`) and primary button copy (`启动视觉操控` vs `后台静默运行`).
- Ensure zero inline event handlers (strict MV3 CSP).

- [ ] **Step 2: Update `background.js` and `electron/skills/bundled/browser/SKILL.md`**

- Verify `background.js` `muse.start` forwards `mode`, `visualCursor`, `vision`, `strictSilent` cleanly.
- Update the `alma browser task` section in `electron/skills/bundled/browser/SKILL.md` to document the new visual virtual-cursor mode alongside silent DOM mode.

- [ ] **Step 3: Run all related tests and typecheck**

Run: `pnpm exec vitest run electron/chrome-extension-muse.test.ts electron/chrome-extension-cursor.test.ts electron/tools/chromeRelayMuse.test.ts electron/tools/chromeRelayExtension.test.ts`
Expected: All test suites PASS.

- [ ] **Step 4: Commit**

```bash
git add electron/chrome-extension/sidepanel.html electron/chrome-extension/sidepanel.js electron/chrome-extension/background.js electron/skills/bundled/browser/SKILL.md
git commit -m "feat(chrome-ext): expose visual virtual-cursor mode in Muse sidepanel and docs"
```
