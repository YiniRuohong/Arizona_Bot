// Independent Muse-style virtual cursor overlay & O(1) point safety/micro-snap probe.
// Runs strictly in the page's ISOLATED world inside a closed Shadow DOM so the
// page's own scripts cannot detect or style-pollute it, and the user's physical
// mouse is never touched.

const CONSEQUENTIAL_RE = /付款|支付|购买|下单|提交订单|确认预订|转账|删除|发送|发布|授权|\b(pay|buy|place order|purchase|confirm booking|transfer|delete|send|publish|authorize)\b/i;

/**
 * Pure decision helper for O(1) pre-click point probing.
 * - Never snaps away when the center hit is already interactive, secret, or consequential.
 * - Only micro-snaps to a nearby interactive neighbor (within 6px) when the center hit is non-interactive.
 */
export function resolveProbeTarget(hit, neighbors, x, y, consequentialRe = CONSEQUENTIAL_RE) {
  const checkConsequential = (item) => Boolean(item && item.name && consequentialRe.test(String(item.name)));
  if (hit && (hit.interactive || hit.secret || checkConsequential(hit))) {
    return {
      x,
      y,
      snapped: false,
      secret: Boolean(hit.secret),
      consequential: checkConsequential(hit),
      name: String(hit.name || ""),
      role: String(hit.role || ""),
    };
  }
  const list = Array.isArray(neighbors) ? neighbors : [];
  for (const n of list) {
    if (!n || !n.interactive) continue;
    const nx = Number.isFinite(n.x) ? n.x : x;
    const ny = Number.isFinite(n.y) ? n.y : y;
    if (Math.hypot(nx - x, ny - y) <= 7.5) {
      return {
        x: nx,
        y: ny,
        snapped: true,
        secret: Boolean(n.secret),
        consequential: checkConsequential(n),
        name: String(n.name || ""),
        role: String(n.role || ""),
      };
    }
  }
  return {
    x,
    y,
    snapped: false,
    secret: false,
    consequential: false,
    name: String(hit?.name || ""),
    role: String(hit?.role || ""),
  };
}

// Runs inside the page's ISOLATED world via chrome.scripting.executeScript.
function pageCursorCmd(cmd, payload) {
  const HOST_ATTR = "data-alma-virtual-cursor";
  const IDLE_FADE_MS = 8000;
  const ease = (s) => (s < 0.5 ? 2 * s * s : 1 - Math.pow(-2 * s + 2, 2) / 2);

  if (cmd === "hide") {
    const ctrl = globalThis.__almaVirtualCursor;
    if (ctrl) {
      if (ctrl.raf) cancelAnimationFrame(ctrl.raf);
      if (ctrl.idleTimer) clearTimeout(ctrl.idleTimer);
      if (ctrl.labelTimer) clearTimeout(ctrl.labelTimer);
      ctrl.host?.remove();
      delete globalThis.__almaVirtualCursor;
    }
    const stray = document.querySelector(`[${HOST_ATTR}]`);
    if (stray) stray.remove();
    return;
  }

  let ctrl = globalThis.__almaVirtualCursor;
  if (!ctrl || !ctrl.host || !ctrl.host.isConnected) {
    const old = document.querySelector(`[${HOST_ATTR}]`);
    if (old) old.remove();

    const host = document.createElement("div");
    host.setAttribute(HOST_ATTR, "1");
    host.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;margin:0;padding:0;border:0;background:transparent;";
    const shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      .layer { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
      .cursor-wrap {
        position: fixed; left: 0; top: 0;
        will-change: transform, opacity;
        transition: opacity 220ms ease;
        opacity: 0;
        pointer-events: none;
      }
      .cursor-wrap.visible { opacity: 1; }
      .pointer {
        width: 24px; height: 24px;
        transform-origin: 3px 2px;
        transition: transform 90ms ease;
        filter: drop-shadow(0 2px 6px rgba(14, 165, 233, 0.55)) drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45));
      }
      .pointer.pressing { transform: scale(0.84); }
      .halo {
        position: absolute; left: -9px; top: -9px;
        width: 22px; height: 22px; border-radius: 999px;
        background: radial-gradient(circle, rgba(56, 189, 248, 0.42) 0%, rgba(56, 189, 248, 0) 72%);
        pointer-events: none;
      }
      .label {
        position: absolute; left: 20px; top: 18px;
        padding: 3px 8px; border-radius: 999px;
        background: rgba(15, 23, 42, 0.88);
        color: #f8fafc;
        font: 500 11px/1.25 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        letter-spacing: 0.01em;
        white-space: nowrap;
        max-width: 180px;
        overflow: hidden;
        text-overflow: ellipsis;
        border: 1px solid rgba(56, 189, 248, 0.45);
        box-shadow: 0 3px 10px rgba(15, 23, 42, 0.3);
        opacity: 0;
        transform: translateY(2px);
        transition: opacity 150ms ease, transform 150ms ease;
      }
      .label.show { opacity: 1; transform: translateY(0); }
      .ripple {
        position: fixed; left: 0; top: 0;
        width: 28px; height: 28px; border-radius: 999px;
        border: 2px solid #0ea5e9;
        background: rgba(14, 165, 233, 0.16);
        box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.65);
        pointer-events: none;
        will-change: transform, opacity;
      }
    `;

    const layer = document.createElement("div");
    layer.className = "layer";

    const wrap = document.createElement("div");
    wrap.className = "cursor-wrap";

    const halo = document.createElement("div");
    halo.className = "halo";

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "pointer");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M4 2.5 L4 19.2 L8.8 14.9 L12.3 21.5 L15.1 20.1 L11.7 13.7 L18.2 13.7 Z");
    path.setAttribute("fill", "#0f172a");
    path.setAttribute("stroke", "#38bdf8");
    path.setAttribute("stroke-width", "1.75");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);

    const labelEl = document.createElement("div");
    labelEl.className = "label";

    wrap.append(halo, svg, labelEl);
    layer.appendChild(wrap);
    shadow.append(style, layer);
    (document.documentElement || document.body).appendChild(host);

    ctrl = {
      host,
      layer,
      wrap,
      svg,
      labelEl,
      x: Math.round((window.innerWidth || 1000) * 0.5),
      y: Math.round((window.innerHeight || 700) * 0.4),
      raf: 0,
      idleTimer: 0,
      labelTimer: 0,
    };
    globalThis.__almaVirtualCursor = ctrl;
  }

  const place = (x, y) => {
    ctrl.x = x;
    ctrl.y = y;
    ctrl.wrap.style.transform = `translate3d(${Math.round(x * 10) / 10}px, ${Math.round(y * 10) / 10}px, 0)`;
    ctrl.wrap.classList.add("visible");
  };

  const bumpIdle = () => {
    if (ctrl.idleTimer) clearTimeout(ctrl.idleTimer);
    ctrl.idleTimer = setTimeout(() => {
      ctrl.wrap.classList.remove("visible");
    }, IDLE_FADE_MS);
  };

  const showLabel = (text) => {
    const clean = String(text || "").trim().slice(0, 36);
    if (!clean) return;
    ctrl.labelEl.textContent = clean;
    ctrl.labelEl.classList.add("show");
    if (ctrl.labelTimer) clearTimeout(ctrl.labelTimer);
    ctrl.labelTimer = setTimeout(() => {
      ctrl.labelEl.classList.remove("show");
    }, 950);
  };

  const spawnRipple = (x, y) => {
    const r = document.createElement("div");
    r.className = "ripple";
    r.style.transform = `translate3d(${x - 14}px, ${y - 14}px, 0) scale(0.45)`;
    r.style.opacity = "0.95";
    ctrl.layer.appendChild(r);
    if (typeof r.animate === "function") {
      r.animate(
        [
          { transform: `translate3d(${x - 14}px, ${y - 14}px, 0) scale(0.45)`, opacity: 0.95 },
          { transform: `translate3d(${x - 14}px, ${y - 14}px, 0) scale(1.65)`, opacity: 0 },
        ],
        { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
      );
    }
    setTimeout(() => r.remove(), 320);
  };

  bumpIdle();

  if (cmd === "glide" && payload) {
    if (ctrl.raf) cancelAnimationFrame(ctrl.raf);
    const from = payload.from || { x: ctrl.x, y: ctrl.y };
    const to = payload.to || from;
    const c1 = payload.c1 || from;
    const c2 = payload.c2 || to;
    const dur = Math.max(16, Number(payload.durationMs) || 120);
    if (payload.label) showLabel(payload.label);
    place(from.x, from.y);
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const s = ease(t);
      const r = 1 - s;
      const px = r * r * r * from.x + 3 * r * r * s * c1.x + 3 * r * s * s * c2.x + s * s * s * to.x;
      const py = r * r * r * from.y + 3 * r * r * s * c1.y + 3 * r * s * s * c2.y + s * s * s * to.y;
      place(px, py);
      if (t < 1) ctrl.raf = requestAnimationFrame(tick);
      else ctrl.raf = 0;
    };
    ctrl.raf = requestAnimationFrame(tick);
    return;
  }

  if (cmd === "click" && payload) {
    const x = Number.isFinite(payload.x) ? payload.x : ctrl.x;
    const y = Number.isFinite(payload.y) ? payload.y : ctrl.y;
    place(x, y);
    if (payload.label) showLabel(payload.label);
    ctrl.svg.classList.add("pressing");
    setTimeout(() => ctrl.svg.classList.remove("pressing"), 110);
    spawnRipple(x, y);
    if (payload.double) setTimeout(() => spawnRipple(x, y), 110);
    return;
  }

  if (cmd === "state" && payload) {
    if (Number.isFinite(payload.x) && Number.isFinite(payload.y)) place(payload.x, payload.y);
    else ctrl.wrap.classList.add("visible");
    if (payload.label) showLabel(payload.label);
  }
}

// Runs inside the page's ISOLATED world to inspect the single target point + 6px cross neighbors.
function pageProbePoint(x, y) {
  const INTERACTIVE =
    "a[href], button, input, textarea, select, summary, [role=button], [role=link], [role=menuitem], [role=tab], [role=checkbox], [role=radio], [role=combobox], [role=textbox], [contenteditable=true], [onclick], label";

  const deepElementAt = (px, py) => {
    let el = document.elementFromPoint(px, py);
    let guard = 0;
    while (el && el.shadowRoot && guard++ < 6) {
      const inner = el.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };

  const inspect = (px, py) => {
    const raw = deepElementAt(px, py);
    if (!(raw instanceof HTMLElement)) return null;
    const el = raw.closest ? raw.closest(INTERACTIVE) || raw : raw;
    const interactive = Boolean(el.matches && el.matches(INTERACTIVE));
    const isInput = el instanceof HTMLInputElement;
    const type = isInput ? (el.type || "").toLowerCase() : "";
    const aria = el.getAttribute?.("aria-label") || "";
    const placeholder = el.getAttribute?.("placeholder") || "";
    const text =
      aria ||
      (isInput && (type === "submit" || type === "button") ? el.value : "") ||
      (!isInput && !(el instanceof HTMLTextAreaElement) && !(el instanceof HTMLSelectElement)
        ? el.innerText || el.textContent || ""
        : "") ||
      placeholder ||
      el.title ||
      el.getAttribute?.("name") ||
      "";
    const name = String(text).replace(/\s+/g, " ").trim().slice(0, 120);
    const ac = el.getAttribute?.("autocomplete") || "";
    const secret =
      type === "password" ||
      /password|one-time-code|cc-/.test(ac) ||
      /密码|验证码|passcode|verification code/i.test(name);
    const role = el.getAttribute?.("role") || el.tagName.toLowerCase();
    const rect = el.getBoundingClientRect();
    // Clamp snapped point inside element bounds by at least 2px when possible.
    const cx = rect.width > 4 ? Math.min(rect.right - 2, Math.max(rect.left + 2, px)) : px;
    const cy = rect.height > 4 ? Math.min(rect.bottom - 2, Math.max(rect.top + 2, py)) : py;
    return { interactive, secret, name, role, x: Math.round(cx), y: Math.round(cy) };
  };

  const hit = inspect(x, y);
  const neighbors = [];
  if (!hit || !hit.interactive) {
    for (const [dx, dy] of [
      [6, 0],
      [-6, 0],
      [0, 6],
      [0, -6],
    ]) {
      const n = inspect(x + dx, y + dy);
      if (n && n.interactive) neighbors.push(n);
    }
  }
  return { hit, neighbors };
}

async function runInPage(tabId, func, args) {
  try {
    return await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func,
      args,
    });
  } catch {
    return null;
  }
}

export async function cursorGlide(tabId, opts) {
  await runInPage(tabId, pageCursorCmd, ["glide", opts]);
}

export async function cursorClick(tabId, opts) {
  await runInPage(tabId, pageCursorCmd, ["click", opts]);
}

export async function cursorState(tabId, opts) {
  await runInPage(tabId, pageCursorCmd, ["state", opts]);
}

export async function cursorHide(tabId) {
  await runInPage(tabId, pageCursorCmd, ["hide", null]);
}

export async function probePoint(tabId, x, y) {
  const res = await runInPage(tabId, pageProbePoint, [x, y]);
  const raw = res?.[0]?.result;
  if (!raw) {
    return { x, y, snapped: false, secret: false, consequential: false, name: "", role: "" };
  }
  return resolveProbeTarget(raw.hit, raw.neighbors, x, y, CONSEQUENTIAL_RE);
}
