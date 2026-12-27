// Side Panel controller for Alma Muse (MV3 — no inline scripts/handlers).

const el = (id) => document.getElementById(id);

const modeBadge = el("modeBadge");
const statusPill = el("statusPill");
const goalInput = el("goalInput");
const urlInput = el("urlInput");
const runBtn = el("runBtn");
const cloneRunBtn = el("cloneRunBtn");
const pauseBtn = el("pauseBtn");
const stopBtn = el("stopBtn");
const handoffCard = el("handoffCard");
const handoffReason = el("handoffReason");
const steerInput = el("steerInput");
const focusTabBtn = el("focusTabBtn");
const resumeBtn = el("resumeBtn");
const resultCard = el("resultCard");
const answerText = el("answerText");
const evidenceText = el("evidenceText");
const errorCard = el("errorCard");
const errorText = el("errorText");
const tabCard = el("tabCard");
const tabTitle = el("tabTitle");
const tabUrl = el("tabUrl");
const jumpBtn = el("jumpBtn");
const timelineList = el("timelineList");
const useAlmaModelInput = el("useAlmaModelInput");
const baseUrlInput = el("baseUrlInput");
const modelInput = el("modelInput");
const apiKeyInput = el("apiKeyInput");
const visualCursorInput = el("visualCursorInput");
const strictSilentInput = el("strictSilentInput");
const saveCfgBtn = el("saveCfgBtn");
const savedHint = el("savedHint");

async function ask(msg) {
  return chrome.runtime.sendMessage(msg);
}

function render(st) {
  if (!st) return;
  const phase = st.phase || "idle";
  statusPill.className = `pill ${phase}`;
  if (phase === "running") {
    statusPill.textContent = `运行中 ${st.step}/${st.maxSteps}${st.action ? ` · ${st.action}` : ""}`;
  } else if (phase === "paused") {
    statusPill.textContent = "已暂停 · 等你接管";
  } else if (phase === "done") {
    statusPill.textContent = `完成 (${st.step} 步)`;
  } else if (phase === "error") {
    statusPill.textContent = "异常";
  } else {
    statusPill.textContent = "就绪";
  }

  runBtn.disabled = phase === "running";
  cloneRunBtn.disabled = phase === "running";
  pauseBtn.hidden = phase !== "running";
  stopBtn.hidden = phase !== "running" && phase !== "paused";

  handoffCard.hidden = phase !== "paused";
  if (phase === "paused") {
    handoffReason.textContent = st.handoffReason || "请在后台 Alma 标签页完成操作后点击“交还并续跑”。";
  }

  resultCard.hidden = phase !== "done";
  if (phase === "done") {
    answerText.textContent = st.answer || "";
    evidenceText.textContent = st.evidence ? `证据：${st.evidence}` : "";
  }

  errorCard.hidden = phase !== "error" || !st.error;
  if (phase === "error") {
    errorText.textContent = st.error || "";
  }

  tabCard.hidden = !st.tabId;
  if (st.tabId) {
    tabTitle.textContent = st.title || "后台 Alma 标签页";
    tabUrl.textContent = st.url || "";
  }

  const items = Array.isArray(st.timeline) ? st.timeline : [];
  timelineList.innerHTML = "";
  if (!items.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "尚无步骤记录。运行任务后将在后台静默执行，不抢焦点、不弹黄色调试横幅。";
    timelineList.appendChild(li);
  } else {
    for (const item of items.slice(-12).reverse()) {
      const li = document.createElement("li");
      const left = document.createElement("span");
      left.textContent = `${item.actor} · ${item.op}`;
      const right = document.createElement("span");
      right.className = "tl-res";
      right.textContent = item.result || "";
      li.append(left, right);
      timelineList.appendChild(li);
    }
  }
}

function syncModeCopy(visual) {
  if (modeBadge) {
    modeBadge.textContent = visual
      ? "视觉虚拟光标模式 · 低延迟拟人操作"
      : "零打扰静默模式 · 后台 Alma 标签组";
  }
  runBtn.textContent = visual ? "启动视觉操控" : "后台静默运行";
}

async function init() {
  const res = await ask({ type: "muse.get" });
  if (res?.ok) {
    render(res.state);
    if (res.state?.goal && !goalInput.value) goalInput.value = res.state.goal;
    if (res.config) {
      useAlmaModelInput.checked = res.config.useAlmaModel !== false;
      baseUrlInput.value = res.config.baseUrl || "";
      modelInput.value = res.config.model || "";
      apiKeyInput.value = res.config.apiKey || "";
      const visual = res.config.visualCursor !== false && res.config.strictSilent !== true;
      visualCursorInput.checked = visual;
      strictSilentInput.checked = !visual;
      syncModeCopy(visual);
    }
  }
}

visualCursorInput.addEventListener("change", () => {
  strictSilentInput.checked = !visualCursorInput.checked;
  syncModeCopy(visualCursorInput.checked);
});

strictSilentInput.addEventListener("change", () => {
  visualCursorInput.checked = !strictSilentInput.checked;
  syncModeCopy(visualCursorInput.checked);
});

runBtn.addEventListener("click", async () => {
  const goal = goalInput.value.trim();
  if (!goal) return;
  const mode = visualCursorInput.checked ? "visual" : "silent";
  const res = await ask({ type: "muse.start", goal, url: urlInput.value.trim(), mode });
  if (res?.ok) render(res.state);
  else {
    errorCard.hidden = false;
    errorText.textContent = res?.error || "启动失败";
  }
});

cloneRunBtn.addEventListener("click", async () => {
  const goal = goalInput.value.trim();
  if (!goal) return;
  const mode = visualCursorInput.checked ? "visual" : "silent";
  const res = await ask({ type: "muse.start", goal, fromCurrentTab: true, mode });
  if (res?.ok) render(res.state);
  else {
    errorCard.hidden = false;
    errorText.textContent = res?.error || "启动失败";
  }
});

pauseBtn.addEventListener("click", async () => {
  const res = await ask({ type: "muse.pause" });
  if (res?.ok) render(res.state);
});

stopBtn.addEventListener("click", async () => {
  const res = await ask({ type: "muse.stop" });
  if (res?.ok) render(res.state);
});

resumeBtn.addEventListener("click", async () => {
  const note = steerInput.value.trim();
  steerInput.value = "";
  const res = await ask({ type: "muse.resume", note });
  if (res?.ok) render(res.state);
});

focusTabBtn.addEventListener("click", () => void ask({ type: "muse.focus" }));
jumpBtn.addEventListener("click", () => void ask({ type: "muse.focus" }));

saveCfgBtn.addEventListener("click", async () => {
  const res = await ask({
    type: "muse.saveConfig",
    config: {
      useAlmaModel: useAlmaModelInput.checked,
      baseUrl: baseUrlInput.value.trim(),
      model: modelInput.value.trim(),
      apiKey: apiKeyInput.value.trim(),
      visualCursor: visualCursorInput.checked,
      strictSilent: strictSilentInput.checked,
    },
  });
  if (res?.ok) {
    syncModeCopy(visualCursorInput.checked);
    savedHint.textContent = "已保存";
    setTimeout(() => { savedHint.textContent = ""; }, 1800);
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "muse.state") render(msg.state);
});

void init();
