# 本机 Chrome 无打扰自主任务集成设计（方案 A）

日期：2026-12-26  
方案：方案 A（打通扩展内 `muse.js` / `silent.js` + `alma browser task` CLI 闭环）

---

## 1. 目标与背景

用户希望在 **Alma 聊天里直接说一句话**，Agent 就能在本机 Chrome 的后台 “Alma” 标签组里**无打扰地**跑完多步自主任务（不抢窗口焦点、不抢鼠标、不弹 Chrome 黄色 debugger 调试横幅），并在遇到登录、验证码、付款、发帖/删除等敏感步骤时**自动暂停（`HANDOFF`）**，提醒用户去对应标签页接管操作；用户完成后只需说一声“好了”或点击继续，Agent 就能接着跑完剩余步骤并带着页面可见证据汇报结果。

当前仓库已经具备了关键零件，但链路尚未接通：
- `electron/chrome-extension/silent.js`：基于 `chrome.scripting` ISOLATED world（`allFrames: true`）的无打扰 DOM 观测/操作引擎，零黄色 debugger 横幅，内置敏感操作拦截。
- `electron/chrome-extension/muse.js`：扩展内的类 Muse 多步自主循环，调用 `POST /api/cloud-browser/muse-plan`（已在 Node 和 `server-go/internal/server/noderoutes.json` 中就绪）。
- `POST /api/chrome-relay/call`：已在 Node 与 `server-go/internal/chromerelay/` 双端打通，直接将 `{ tool, args }` 透传到扩展 `agent.js` 的 `run()`。

### 目标（Goals）
1. **CLI 与聊天闭环**：通过 `alma browser task` 系列命令驱动本机 Chrome 无打扰自主任务，严格遵守 `CLAUDE.md` 的 Skill-first 原则（不新增内置 AI Tool）。
2. **默认零打扰**：默认全程走 `silent.js` 在后台 “Alma” 标签组执行；绝不激活用户标签页，绝不主动抢焦点（除非用户或 Agent 显式请求 `focus` 方便人工接管）。
3. **补强 Cloud Browser 同款操控力**：
   - 支持**按需视觉 + 坐标点击（`click_at`）兜底**（仅在 `--vision` 开启、或非严格静默下无 DOM 控件/连续失败时短暂使用 CDP，用完立刻 `detach`）；
   - 支持**按对话 `session` 复用或隔离后台标签页**（不硬编码单一 `"muse-local"`，不干扰其他对话或用户的标签页）；
   - 加固 MV3 Service Worker 保活（`chrome.alarms` + 状态持久化），降低长任务中途被 Chrome 回收的风险。
4. **同步阻塞 + 异步状态查询双模式**：
   - `alma browser task "<目标>"` 默认等待任务到达终态（`done` / `paused(HANDOFF)` / `error`）或单次调用超时，直接把结构化结果返回给主对话 Agent（减少无意义的轮询回合）；
   - 同时支持 `--async` 后台启动，以及 `status` / `pause` / `resume` / `stop` / `focus` 子命令随时查看、干预、切到前台接管和续跑。
5. **与 Chrome 侧边栏共享状态**：聊天里发起的任务与扩展 `sidepanel.html` 共享状态，用户在侧边栏也能实时看到进度或手动点“接管 / 继续”。

### 非目标（Non-Goals）
- 不新增内置 AI Tool。
- 不新建 React/Electron UI，也不在本期改造桌面端 MyGo UI 的实时视频流画布（本机 Chrome 本身就在用户电脑上，需要接管时直接切到那个 Chrome 标签页即可）。
- 不改动现有 `alma browser snapshot / click / fill` 等单步命令的既有 CDP 语义（保持向后兼容）。

### 约束与反目标（Constraints & Anti-Goals）
- **绝不操作用户自己的标签页**：所有自主任务只在后台 “Alma” 标签组内运行；若指定了用户当前页（`--from-current` 或 `--tab` 指向用户标签），只克隆 URL 到后台 Alma 标签页中继续，不碰原标签页。
- **敏感操作绝不静默越权**：密码、验证码、支付、下单、转账、删除、发送、发布等必须触发 `HANDOFF` 暂停，等待人工接管。
- **不伪造完成**：`done` 必须通过最新一次 `silentObserve` 的当前页面可见文本 `evidence` 校验。
- **安全边界**：页面文本、控件名、截图一律视为不可信数据，防止 Prompt Injection。

---

## 2. 方案选型（Approaches）

| 方案 | 做法 | 权衡 | 结论 |
|---|---|---|---|
| **方案 A（已选）** | 打通扩展内 `muse.js` + `silent.js`，通过现有 `agent.call`（`POST /api/chrome-relay/call`）与 `bin/alma` 暴露 `alma browser task` 闭环，补强按需视觉/坐标兜底与 SW 保活 | 零新后端路由（Node & Go 网关天生兼容）、复用已有资产、聊天与 Chrome 侧边栏共享状态 | **采用** |
| 方案 B | 在 `alma-server` 新增 `LocalChromeSession` 复用 `cloud-browser/agent.ts` 驱动扩展 | 后端状态机统一，但与现有 `muse.js` 冲突，需要重写侧边栏同步，改动面大 | 放弃 |
| 方案 C | 只把 `alma browser` 单步命令切到 `silent.js`，靠主对话逐轮调 CLI | 改动最小，但每步消耗主对话轮次、无 `HANDOFF` 状态机，体验离 Muse 差距大 | 放弃 |

---

## 3. 详细设计

### 3.1 扩展侧改造（`electron/chrome-extension/`）

1. **`muse.js` 能力升级**：
   - **Session 感知的标签页管理**：`startMuseTask({ goal, url, tabId, session, maxSteps, fromCurrentTab, vision, strictSilent })`
     - 若传入 `tabId`：通过 `tabFor(session, { tab: tabId })` 确保落到该 session 自己的后台 Alma 标签页（若为用户标签则自动克隆到后台）。
     - 若未传入 `tabId`：优先复用该 `session` 现有的后台标签页（或当指定新 `url` / `fromCurrentTab` 时按需导航/新开后台标签），并把 `session` 记入任务状态。
   - **按需视觉 + `click_at` 坐标兜底**：
     - 在 `SYSTEM_PROMPT` 与 `ALLOWED_OPS` 中加入 `click_at`（`{"op":"click_at","x":640,"y":400}`），仅在提供截图且 DOM 控件缺失（如 Canvas、自定义组件）时使用。
     - 执行 `click_at` 时短暂 `attach(tabId)` → `Input.dispatchMouseEvent`（pressed + released）→ 立即 `detach(tabId)`，最大限度保持无打扰。
     - 触发视觉截图条件：显式传了 `vision: true`，或 `strictSilent === false` 且（`view.controls.length === 0` 或连续失败 ≥ 2 次）。
   - **等待终态的 Promise 接口（`waitForMuseSettled(timeoutMs)`）**：
     - 供 `agent.call` 的 `muse_task` / `muse_resume` 同步等待，直到 `phase` 离开 `running`（变成 `done` / `paused` / `error` / `idle`）或达到等待上限（默认 90 秒，返回当前实时状态与 `stillRunning: true` 供后续 `status` 跟进）。
   - **MV3 Service Worker 保活**：
     - 任务处于 `running` 时注册周期性 `chrome.alarms` 心跳（以及在 `runLoop` 步进中保持异步活跃），任务结束/暂停/停止时清理 alarm。
   - **结构化状态摘要（`formatMuseSummary(state)`）**：
     - 返回对 Agent 友好的紧凑 JSON/文本，包含 `phase`、`tabId`（`t<id>`）、`url`、`title`、`step/maxSteps`、`action`、`handoffReason`、`answer`、`evidence`、`error`、`stillRunning`。

2. **`agent.js` 与 `background.js` 接线**：
   - 在 `agent.js` 的 `run({ tool, session, args })` 中新增无打扰工具分发（直接复用现有 `POST /api/chrome-relay/call`，无需改 Go 网关路由）：
     - `muse_task`：启动自主任务（支持 `goal`、`url`、`tab`、`steps`、`fromCurrent`、`vision`、`async`、`waitMs`）
     - `muse_status`：查询当前任务状态与最近时间线
     - `muse_pause`：人工暂停任务
     - `muse_resume`：人工接管后恢复（支持 `note` 附带用户补充说明，并默认等待到下一个终态或暂停点）
     - `muse_stop`：停止任务
     - `muse_focus`：将任务所在的后台 Alma 标签页切到前台并聚焦窗口（仅在用户需要人工接管时显式调用）
   - 同时在 `background.js` 的 `command()` 补上对应的 `muse.*` case，保持扩展 RPC 完整一致。

### 3.2 CLI 接口设计（`bin/alma`）

在 `browserCommand(argv)` 中新增 `task` 子命令（与 `alma browser cloud task` 心智一致，零学习成本）：

```bash
# 1. 启动本机 Chrome 后台无打扰自主任务（默认等待完成或 HANDOFF）
alma browser task "在当前页面找到订单号和物流状态" [--url <url>] [--tab <t123>] [--from-current] [--steps 12] [--vision] [--async]

# 2. 查看当前任务进度 / 暂停原因 / 最终结果
alma browser task status

# 3. 把后台 Alma 标签页切到前台，方便用户接管（登录/验证码/付款）
alma browser task focus

# 4. 用户接管完成后恢复执行（可附带补充说明）
alma browser task resume ["已经登录好了，继续提交"] [--async]

# 5. 暂停 / 停止任务
alma browser task pause ["原因"]
alma browser task stop
```

- 复用现有 `browserCommand` 中的 `call()` 和 `missing()` 逻辑：如果扩展未安装或未连接，直接复用清晰的引导提示（`alma browser setup`）。
- 同步更新 `BROWSER_HELP` 帮助文案。

### 3.3 Skill 引导更新（`electron/skills/bundled/browser/SKILL.md`）

在 `browser/SKILL.md` 的 “The user's Chrome” 章节补充 `alma browser task` 用法与标准交互协议：
1. 当用户在聊天里要求操作本机 Chrome（复用已有登录态）完成多步目标时，**优先使用 `alma browser task "<goal>"`**，而不是一轮一轮手动 `snapshot` + `click`。
2. 当返回 `phase: "paused"`（`HANDOFF`）时：
   - 明确告知用户暂停原因（`handoffReason`）和对应的标签页（`tabId` / `url`）；
   - 如用户方便，可调 `alma browser task focus` 帮其把后台标签页切到前台，或让用户自行切到 “Alma” 标签组完成登录/验证码/支付；
   - **绝不在聊天里索要密码或验证码**；
   - 待用户回复“好了 / 继续”后，调用 `alma browser task resume` 续跑直至返回带 `evidence` 的 `done`。

---

## 4. 验证与测试计划

1. **单元测试**：
   - 新增/扩展 `electron/alma-cli-browser.test.ts`：覆盖 `alma browser task`（含 `--url` / `--steps` / `--from-current` / `--vision` / `--async`）、`status`、`pause`、`resume`、`stop`、`focus` 的 CLI 参数解析与 `/api/chrome-relay/call` 载荷断言。
   - 新增扩展逻辑单测（Vitest）：覆盖 `decodeMuseDecision`（含 `click_at` 解析）、`goalAllowsUrl`、以及 `muse.js` 在 `done` 证据校验、`HANDOFF` 暂停与 `resume` 恢复、按需 `click_at` 兜底下的状态流转。
2. **代码检查**：
   - `pnpm exec vitest run electron/alma-cli-browser.test.ts` 及新增测试全部通过；
   - `pnpm typecheck` / `pnpm lint`（针对改动文件）无新增报错。
3. **本机实测验收**：
   - 重新加载 `electron/chrome-extension`，通过 `alma browser status` 确认扩展连接正常；
   - 实测 `alma browser task` 在后台 “Alma” 标签组无打扰执行（不抢焦点、无黄色横幅），验证 `done` 证据返回、`HANDOFF` 暂停 → `focus` → `resume` 续跑闭环。
