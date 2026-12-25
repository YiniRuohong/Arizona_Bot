// Silent, non-intrusive DOM engine for Alma Browser (Manifest V3).
// Runs via chrome.scripting in ISOLATED worlds across all frames (allFrames: true)
// on background tabs inside the Alma tab group — zero chrome.debugger yellow
// infobar, zero focus stealing, zero physical cursor hijacking.

const CONSEQUENTIAL_RE = /付款|支付|购买|下单|提交订单|确认预订|转账|删除|发送|发布|授权|\b(pay|buy|place order|purchase|confirm booking|transfer|delete|send|publish|authorize)\b/i;

export class SilentIssue extends Error {
  constructor(message, code = "ACTION_FAILED") {
    super(message);
    this.code = code;
  }
}

export function isConsequentialName(name = "") {
  return CONSEQUENTIAL_RE.test(String(name));
}

// Per-tab map of unified ref ("e1", "e2", ...) -> { frameId, localRef }
const tabFrameRefs = new Map();

function pageObserveFn(limit) {
  const selector = "a[href], button, input, textarea, select, summary, [role], [onclick], [contenteditable=true], [tabindex]";
  const nodes = [];
  const describe = (el) => {
    const input = el instanceof HTMLInputElement;
    const field = input || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
    const type = input ? el.type : "";
    const roles = { A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", SUMMARY: "button" };
    const inputRoles = { checkbox: "checkbox", radio: "radio", submit: "button", button: "button", reset: "button", search: "searchbox", number: "spinbutton", range: "slider" };
    const role = el.getAttribute("role") || roles[el.tagName] || (input ? inputRoles[type] || "textbox" : el.isContentEditable ? "textbox" : "clickable");
    const labelledIds = el.getAttribute("aria-labelledby");
    const labelled = labelledIds
      ? labelledIds.split(/\s+/).map((id) => el.ownerDocument.getElementById(id)?.textContent).join(" ").trim()
      : "";
    // Short-circuit before reading innerText to avoid unnecessary layout reflows.
    const rawName = labelled
      || el.getAttribute("aria-label")
      || (field && el.labels?.length ? Array.from(el.labels).map((l) => l.textContent || "").join(" ").trim() : "")
      || (input && role === "button" ? el.value : !field && !el.isContentEditable ? (el.innerText || el.textContent || "") : "")
      || el.getAttribute("placeholder")
      || el.title
      || el.getAttribute("name")
      || "";
    const name = rawName.replace(/\s+/g, " ").trim().slice(0, 140);
    const secret = type === "password" || /password|one-time-code|cc-/.test(el.getAttribute("autocomplete") || "") || /密码|验证码|passcode|verification code/i.test(name);
    return {
      role,
      name,
      ...(secret ? { private: true } : {}),
      ...(el.matches(":disabled,[aria-disabled=true]") ? { disabled: true } : {}),
      ...(el.matches("[readonly],[aria-readonly=true]") ? { readonly: true } : {}),
      ...(input && ["checkbox", "radio"].includes(type) ? { checked: el.checked } : {}),
      ...(el instanceof HTMLSelectElement ? { options: Array.from(el.options).slice(0, 20).map((o) => o.label.slice(0, 64)) } : {}),
    };
  };
  const visit = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (!(node instanceof HTMLElement)) return NodeFilter.FILTER_SKIP;
        if (node.hasAttribute("inert") || node.getAttribute("aria-hidden") === "true") {
          return NodeFilter.FILTER_REJECT;
        }
        if (node.shadowRoot || node.matches(selector)) return NodeFilter.FILTER_ACCEPT;
        return NodeFilter.FILTER_SKIP;
      },
    });
    let current = walker.nextNode();
    while (current) {
      if (nodes.length >= limit) return;
      if (current.shadowRoot) visit(current.shadowRoot);
      if (nodes.length >= limit) return;
      if (
        current.matches(selector)
        && !current.matches("[type=hidden],[role=none],[role=presentation]")
      ) {
        const rect = current.getBoundingClientRect();
        if (rect.width && rect.height && (typeof current.checkVisibility !== "function" || current.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) {
          nodes.push(current);
        }
      }
      current = walker.nextNode();
    }
  };
  visit(document);

  // Store element references only inside the ISOLATED world (invisible to page JS).
  const refMap = new Map();
  const controls = nodes.map((el, idx) => {
    const localRef = `l${idx + 1}`;
    const meta = describe(el);
    refMap.set(localRef, { el, meta });
    return { localRef, ...meta };
  });
  globalThis.__almaSilentRefs = refMap;

  const text = (document.body?.innerText || "").slice(0, 10000);
  return {
    url: location.href,
    title: (document.title || "").slice(0, 256),
    text,
    controls,
    truncated: controls.length >= limit || text.length >= 10000,
  };
}

function pageActFn(action, consequentialSource) {
  const consequential = new RegExp(consequentialSource, "i");
  const pulse = (el, label) => {
    try {
      const rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) return;
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const ring = document.createElement("div");
      ring.style.cssText = [
        "position:fixed",
        `left:${Math.round(x)}px`,
        `top:${Math.round(y)}px`,
        "width:26px",
        "height:26px",
        "margin:-13px 0 0 -13px",
        "border-radius:9999px",
        "border:2px solid #38bdf8",
        "background:rgba(56,189,248,0.22)",
        "box-shadow:0 0 0 4px rgba(56,189,248,0.16)",
        "pointer-events:none",
        "z-index:2147483647",
        "transition:transform 0.45s ease-out, opacity 0.45s ease-out",
        "transform:scale(0.8)",
        "opacity:1",
      ].join(";");
      if (label) {
        const tag = document.createElement("div");
        tag.textContent = String(label).slice(0, 24);
        tag.style.cssText = "position:absolute;left:16px;top:-20px;padding:2px 6px;border-radius:4px;background:#0f172a;color:#e0f2fe;font:600 11px/1.2 system-ui,sans-serif;white-space:nowrap;";
        ring.appendChild(tag);
      }
      document.documentElement.appendChild(ring);
      requestAnimationFrame(() => {
        ring.style.transform = "scale(1.55)";
        ring.style.opacity = "0";
      });
      setTimeout(() => ring.remove(), 550);
    } catch {}
  };

  if (action.op === "scroll") {
    window.scrollBy({ top: Number(action.dy) || 0, behavior: "instant" });
    return { ok: true, dy: Number(action.dy) || 0 };
  }

  const refMap = globalThis.__almaSilentRefs;
  if (!(refMap instanceof Map)) {
    return { error: "Page changed. Take a fresh snapshot.", code: "STALE_REF" };
  }
  const entry = refMap.get(action.localRef || action.target);
  if (!entry || !entry.el || !entry.el.isConnected) {
    return { error: "Control is no longer on the page. Observe again.", code: "STALE_REF" };
  }
  const { el, meta } = entry;
  if (meta.private || (action.op !== "hover" && consequential.test(meta.name || ""))) {
    return { error: "Complete this sensitive step in the Alma tab, then resume.", code: "HANDOFF" };
  }

  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  pulse(el, action.op);

  if (action.op === "hover") {
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    return { ok: true, ref: action.target, role: meta.role, name: meta.name };
  }

  if (action.op === "click") {
    el.focus?.({ preventScroll: true });
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    el.click();
    return { ok: true, ref: action.target, role: meta.role, name: meta.name };
  }

  if (action.op === "check" || action.op === "uncheck") {
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
      const want = action.op === "check";
      if (el.checked !== want) el.click();
      return { ok: true, ref: action.target, checked: el.checked };
    }
    return { error: "Target is not a checkbox or radio control.", code: "NOT_ACTIONABLE" };
  }

  if (action.op === "fill") {
    const value = String(action.text ?? "");
    el.focus?.({ preventScroll: true });
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, ref: action.target, verified: el.value === value };
    }
    if (el.isContentEditable) {
      el.textContent = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true, ref: action.target, verified: true };
    }
    return { error: "Target is not an editable field.", code: "NOT_ACTIONABLE" };
  }

  if (action.op === "select") {
    if (!(el instanceof HTMLSelectElement)) {
      return { error: "Target is not a select dropdown.", code: "NOT_ACTIONABLE" };
    }
    const want = String(action.text ?? "").trim();
    const opt = Array.from(el.options).find((o) => o.label.trim() === want || o.text.trim() === want || o.value === want);
    if (!opt) return { error: `Option "${want}" not found.`, code: "NOT_FOUND" };
    el.value = opt.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, ref: action.target, selected: opt.label };
  }

  if (action.op === "press") {
    const key = String(action.key || "Enter");
    el.focus?.({ preventScroll: true });
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
    if (key === "Enter" && el.form) {
      const submitBtn = el.form.querySelector("button:not([type]),[type=submit]");
      if (submitBtn && consequential.test(submitBtn.textContent || "")) {
        return { error: "Complete this sensitive submission in the Alma tab, then resume.", code: "HANDOFF" };
      }
      if (typeof el.form.requestSubmit === "function") el.form.requestSubmit();
      else el.form.submit();
    }
    return { ok: true, ref: action.target, key };
  }

  return { error: `Unsupported silent action: ${action.op}`, code: "INVALID_REQUEST" };
}

export async function waitTabReady(tabId, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new SilentIssue("The background tab was closed.", "NO_TAB");
    if (tab.status === "complete") return tab;
    await new Promise((r) => setTimeout(r, 150));
  }
  return chrome.tabs.get(tabId);
}

export async function silentObserve(tabId, limit = 160) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "ISOLATED",
    func: pageObserveFn,
    args: [limit],
  });
  const valid = (results || []).filter((r) => r && r.result);
  if (!valid.length) {
    throw new SilentIssue("Could not read this page in silent mode (restricted chrome:// or extension page).", "RESTRICTED_PAGE");
  }
  // Put main frame (frameId === 0) first.
  valid.sort((a, b) => (a.frameId ?? 0) - (b.frameId ?? 0));
  const refMap = new Map();
  const controls = [];
  const texts = [];
  let seq = 0;
  let truncated = false;
  const main = valid[0].result;

  for (const frameRes of valid.slice(0, 12)) {
    const fid = frameRes.frameId ?? 0;
    const f = frameRes.result;
    if (f.text) texts.push(f.text);
    truncated ||= !!f.truncated;
    for (const c of f.controls || []) {
      if (controls.length >= limit) {
        truncated = true;
        break;
      }
      const ref = `e${++seq}`;
      const { localRef, ...rest } = c;
      refMap.set(ref, { frameId: fid, localRef: localRef || ref });
      controls.push({ ref, ...(fid !== 0 ? { frame: fid } : {}), ...rest });
    }
  }
  tabFrameRefs.set(tabId, refMap);
  const combined = texts.join("\n");
  return {
    url: main.url,
    title: main.title,
    text: combined.slice(0, 12000),
    controls,
    frames: valid.length,
    truncated: truncated || combined.length > 12000,
  };
}

export async function silentAct(tabId, action) {
  if (action.op === "goto") {
    const parsed = URL.parse(String(action.url || ""));
    if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new SilentIssue("Use an absolute HTTP(S) URL without embedded credentials.", "INVALID_URL");
    }
    await chrome.tabs.update(tabId, { url: parsed.href });
    await waitTabReady(tabId);
    return { ok: true, url: parsed.href };
  }
  if (action.op === "back") {
    await chrome.tabs.goBack(tabId).catch(() => {});
    await waitTabReady(tabId);
    return { ok: true };
  }
  if (action.op === "forward") {
    await chrome.tabs.goForward(tabId).catch(() => {});
    await waitTabReady(tabId);
    return { ok: true };
  }
  if (action.op === "reload") {
    await chrome.tabs.reload(tabId);
    await waitTabReady(tabId);
    return { ok: true };
  }
  if (action.op === "wait") {
    const want = String(action.text || "").toLowerCase();
    const deadline = Date.now() + Math.min(20000, Math.max(500, Number(action.timeout) || 5000));
    while (Date.now() < deadline) {
      const view = await silentObserve(tabId, 40);
      if ((view.text + "\n" + view.title).toLowerCase().includes(want)) return { ok: true, visible: true };
      await new Promise((r) => setTimeout(r, 350));
    }
    throw new SilentIssue("Timed out waiting for expected text.", "TIMEOUT");
  }

  let frameId = 0;
  let localRef = action.target;
  if (action.target) {
    const refMap = tabFrameRefs.get(tabId);
    const mapped = refMap?.get(action.target);
    if (mapped) {
      frameId = mapped.frameId;
      localRef = mapped.localRef;
    }
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: "ISOLATED",
    func: pageActFn,
    args: [{ ...action, localRef }, CONSEQUENTIAL_RE.source],
  });
  const res = results?.[0]?.result;
  if (!res) throw new SilentIssue("Silent action could not run on this page.", "ACTION_FAILED");
  if (res.error) throw new SilentIssue(res.error, res.code || "ACTION_FAILED");
  await new Promise((r) => setTimeout(r, 250));
  return res;
}
