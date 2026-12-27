# Chrome 扩展视觉优先 + 独立虚拟光标设计文档

- 日期：2026-12-27
- 范围：`electron/chrome-extension/`（Alma Browser 扩展）及关联测试
- 状态：待确认

## 1. 背景与目标（Intent & Why）

当前 Chrome 扩展的自主操控链路（`muse.js` + `silent.js`）以“全量拉取 DOM 控件清单 + 按 ref 点击”为主，存在三个核心体验问题：

1. **延迟高**：每步都跨所有 frame / Shadow DOM 遍历全页控件、计算 `getBoundingClientRect()` 和 `checkVisibility()`、截取 10KB `innerText` 并序列化为庞大 JSON 发给模型，既慢又拖累首字延迟。
2. **CDP 反复启停**：开启视觉后，截一次图 `attach → capture → detach`，点一下再 `attach → click → detach`，每步平白增加数百毫秒挂载开销。
3. **操作生硬、缺少独立虚拟光标**：`click_at` 直接瞬移点击，既没有用上仓库里现成的 `human.js` 贝塞尔轨迹与拟人节奏，也没有常驻页面的独立虚拟光标让用户直观看到 Agent 正在哪里操作。

本次改造的目标是：**在 Chrome 扩展中建立“视觉优先 + 持久化 CDP + 独立虚拟光标”的主操控链路**，让 Agent 像 Muse 一样直接看画面、驱动独立虚拟光标平滑滑行并拟人化点击/输入，同时不抢占用户真实鼠标。

## 2. 目标、非目标与反目标

### 目标（Goals）
- **视觉主控、零全量 DOM 拉取**：视觉光标模式下不再每步全量扫描表单/控件列表，直接发送压缩视口截图与极简页面元信息（URL、标题、视口尺寸、当前虚拟光标位置）。
- **独立虚拟光标（不抢真实鼠标）**：在页面 `ISOLATED` world 的 closed Shadow DOM 中渲染独立虚拟光标，支持 60fps 贝塞尔弧线滑行、点击波纹、状态微标签、空闲渐隐与停止即清。
- **拟人化真实事件**：复用 `human.js` 曲线与节奏，通过持久化 CDP 派发 100% `isTrusted` 的鼠标/滚轮/键盘事件，并与虚拟光标轨迹严格同步。
- **低延迟优化**：任务期间保持单次 CDP 连接不反复 detach；压缩拟人动画到“肉眼顺滑且迅捷”的区间；支持模型单轮返回短动作序列（如点框 → 输入 → 回车合并为一次模型调用）。
- **安全边界不降级**：保留高风险操作（付款、删除、发布、密码/验证码框）的自动 `HANDOFF` 人工接管机制与目标 URL 白名单校验。

### 非目标（Non-goals）
- 本阶段不改动 Alma 内嵌浏览器（`alma iab`）或云端浏览器（`alma browser cloud`）实现（后续可复用同一套视觉动作协议）。
- 不尝试绕过 Chrome 的黄色调试横幅（选定方案 A，接受任务运行期间的调试横幅，任务结束立即释放）。
- 不新增内置 AI 工具（遵循 Alma skill-first 架构，仍通过扩展自身与既有 `alma browser task` 入口驱动）。

### 反目标（Anti-goals）
- **绝不移动或劫持用户的物理鼠标**，也不强制把后台 Alma 标签页切到前台抢焦点（除非用户主动点击 Focus 或触发人工接管）。
- **绝不把虚拟光标 DOM 暴露给页面主世界 JS**，防止页面样式污染或被站点反爬脚本探测。
- **绝不为了追求拟人而引入几秒钟的无效等待**（例如 `human.js` 默认的反爬级 750ms `pace` 在视觉闭环里必须改为低延迟参数）。

## 3. 架构方案对比（Approaches）

| 方案 | 核心机制 | 优点 | 代价 / 限制 |
| --- | --- | --- | --- |
| **方案 A（已选定）**：视觉优先 + 持久化 CDP + 独立虚拟光标层 | 任务期间保持 `cdp.js` 单次连接；截视口 JPEG 直发多模态模型；`cursor.js` 渲染独立虚拟光标，`human.js` 低延迟曲线同步派发 CDP 真事件；支持单轮短动作批处理 | 延迟最低；100% `isTrusted`（Canvas/Shadow DOM/复杂组件全通吃）；支持后台标签页运行；高度复用现有 `cdp.js` + `human.js` | 任务运行期间 Chrome 顶部显示黄色调试横幅（结束后自动消失） |
| **方案 B**：纯静默视觉（`captureVisibleTab` + 合成 DOM 事件） | 不使用 `chrome.debugger`，用可见标签页截图 + `elementsFromPoint` 合成 `MouseEvent` | 无调试黄条 | 无法操作后台标签页（必须抢焦点）；`isTrusted === false` 导致大量现代网站拒收点击 |
| **方案 C**：方案 A + 视口 Set-of-Mark 数字编号叠加 | 截屏前扫描当前视口元素并叠加编号角标，模型按编号或坐标点击 | 密集小按钮命中率略高 | 每步多一次视口扫描与叠层绘制，画面观感不如纯虚拟光标干净 |

**最终选择**：方案 A，并在点击前增加极轻量的单点安全检查与 6px 微吸附（不扫全页、不在画面上叠加杂乱角标），兼顾画面干净、低延迟与点击准确率。

## 4. 详细设计

### 4.1 独立虚拟光标层（新增 `electron/chrome-extension/cursor.js`）

- **注入与隔离**：
  - 通过 `chrome.scripting.executeScript({ target: { tabId }, world: "ISOLATED" })` 注入到目标标签页顶层 frame，挂载控制器到 `globalThis.__almaVirtualCursor`（幂等，重复调用不重复创建 DOM）。
  - 宿主元素挂在 `document.documentElement` 下，使用 `attachShadow({ mode: "closed" })`，样式完全隔离，宿主设置 `position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; overflow: hidden;`。
- **视觉表现**：
  - 光标主体：高对比度 Muse 风格指针 SVG（白边深色内核 + 柔和青蓝色光晕，在深浅色网页上都清晰可见），使用 GPU 加速的 `transform: translate3d(x, y, 0)` 定位。
  - 状态反馈：
    - `move`：按传入的贝塞尔控制点 `(from, c1, c2, to, durationMs)` 在页面本地 `requestAnimationFrame` 中 60fps 丝滑插值，**避免每帧跨进程 IPC 造成的卡顿**。
    - `click` / `double_click`：在落点生成一个柔和扩散的环形波纹（260ms 淡出），同时光标轻微缩放模拟按压感。
    - `label`：光标右下方显示极简胶囊微标签（如 `"点击"`、`"输入"`、`"滚动"`），800ms 无新动作自动淡出。
    - `idle` / `cleanup`：8 秒无新动作自动渐隐到透明；任务暂停、完成或停止时主动调用 `destroyCursor(tabId)` 移除宿主节点。
- **对外接口（供扩展 service worker 调用）**：
  - `cursorGlide(tabId, { from, c1, c2, to, durationMs, label })`
  - `cursorClick(tabId, { x, y, double, label })`
  - `cursorState(tabId, { x, y, state, label })`
  - `cursorHide(tabId)`

### 4.2 拟人轨迹与真事件同步（扩展 `electron/chrome-extension/human.js`）

- 保留原有 `agent.js` 使用的默认慢速反爬行为不变（向后兼容）。
- 抽出纯函数 `planCurve(from, to, opts)`，生成三次贝塞尔曲线参数 `{ from, c1, c2, to, steps, durationMs }`，供 `human.move` 与 `cursorGlide` 共享同一条曲线方程。
- 新增低延迟拟人配置项 `opts.fast`（供视觉光标模式使用）：
  - 移动：`durationMs` 按距离映射为 `90ms ~ 220ms`（而非原来的 300~700ms），`steps` 为 `6 ~ 16` 步；启动前一次性触发 `cursorGlide`（fire-and-forget，不阻塞 CDP），随后按相同曲线时间轴派发 `Input.dispatchMouseEvent(mouseMoved)`。
  - 点击：到达后停顿 `25 ~ 55ms`，按压时长 `35 ~ 65ms`，同时触发 `cursorClick` 波纹。
  - 打字：保留自然按键波动与 CJK `Input.insertText` 路径，将单字间隔压缩至 `18 ~ 45ms`（长文本自动按上限缩放，单次输入总耗时封顶 ~600ms）。
  - 滚轮：保持平滑分段滚轮（3~5 格），每格间隔 `20 ~ 40ms`。
- `opts.onGlide` / `opts.onClick` 回调钩子由调用方传入，使 `human.js` 本身保持纯粹、易于单元测试。

### 4.3 视觉优先主循环（升级 `electron/chrome-extension/muse.js`）

#### 模式与配置
- 在 `DEFAULT_CONFIG` 中新增 `visualCursor: true`（默认开启视觉虚拟光标模式），同时保留 `strictSilent: false` 开关（用户若切回纯静默无黄条模式，仍可走原有 `silent.js` 链路）。
- `startMuseTask` 支持 `mode: "visual" | "silent"`（兼容旧参数 `vision: true` → 自动走 `"visual"`，`strictSilent: true` → 走 `"silent"`）。

#### 持久化 CDP 生命周期
- 视觉任务进入 `runLoop()` 前调用一次 `attach(tabId)` 并 `keep(tabId, true)`，整轮任务复用同一条 CDP 连接。
- 若运行期间用户主动点击 Chrome 黄色调试横幅上的“取消”（`t.stoppedByUser`），任务立即优雅暂停（`phase: "paused"`）并清理虚拟光标，不死循环报错。
- `runLoop()` 的 `finally` 块中（无论正常完成、暂停 HANDOFF、报错还是用户 Stop）统一执行 `cursorHide(tabId)`、`keep(tabId, false)` 和 `detach(tabId)`，确保不残留调试横幅和虚拟光标。

#### 极简视觉观测（替代全量 `silentObserve`）
每步只做两件轻量操作：
1. 先用 `Page.getLayoutMetrics` 取当前视口 CSS 宽高 `{ width, height }`，再调用 `capture(t, { format: "jpeg", quality: 55, clip: { x: 0, y: 0, width, height, scale: 1 } })` 获取 **1:1 CSS 像素比例** 的视口截图（既省去 Retina 2x 图 4 倍体积与二次 Canvas 缩放延迟，又保证截图像素与 CSS 坐标严格 1:1 对齐；同时复用 `cdp.js` 内置的后台标签页 32×32 screencast 唤醒机制）。
2. 构造极简 Prompt JSON（< 1KB）：
   ```json
   {
     "goal": "...",
     "step": 1,
     "maxSteps": 12,
     "url": "https://...",
     "title": "...",
     "viewport": { "width": 1280, "height": 800 },
     "cursor": { "x": 640, "y": 400 },
     "history": [...]
   }
   ```
- **坐标约定**：支持模型直接输出视口 CSS 像素坐标 `(x, y)`，也兼容 `coordSpace: "norm1000"`（0~1000 归一化坐标，按 `viewport.width / 1000` 自动换算），由 `decodeMuseDecision` 统一归一化为合法视口像素坐标并做边界钳制。

#### 视觉动作协议与单轮批处理
允许模型返回单个动作对象，或包含最多 3 个连续微动作的 `{"ops": [...]}`（例如先点搜索框、再输入关键词、再按回车，一次模型调用完成）：
- `{"op":"click_at","x":420,"y":180,"double":false,"button":"left","label":"点击搜索"}`
- `{"op":"type_at","x":420,"y":180,"text":"query","enter":true,"label":"输入搜索词"}`
- `{"op":"hover_at","x":300,"y":120}`
- `{"op":"type","text":"hello","enter":false}`
- `{"op":"press","key":"Enter"}`
- `{"op":"scroll_at","x":640,"y":400,"dx":0,"dy":500}`
- `{"op":"drag","fromX":100,"fromY":200,"toX":400,"toY":200}`
- `{"op":"goto","url":"..."}` / `{"op":"back"}` / `{"op":"wait","ms":800}`
- `{"op":"handoff","reason":"..."}`
- `{"op":"done","answer":"...","evidence":"..."}`

批处理执行规则：
- 若序列中某个动作触发了导航（URL 变化）或触发 `HANDOFF`，立即中断剩余微动作，进入下一步重新截屏观察。

#### 点击前极轻量单点探测（安全守卫 + 6px 微吸附）
在执行 `click_at` / `type_at` 前，向页面 ISOLATED world 发一次单点探测（O(1) 复杂度，不遍历 DOM）：
1. 调用 `document.elementFromPoint(x, y)` 读取落点元素及其最近可交互祖先（`a, button, input, textarea, select, [role=button], [contenteditable]`）。
2. **安全检查**：若落点元素是密码框/验证码框，或其文本/aria-label 命中 `CONSEQUENTIAL_RE`（付款/下单/删除/发布/授权等），立即中止点击并触发 `HANDOFF` 暂停等待用户接管。
3. **6px 微吸附**：仅当 `(x, y)` 落在非交互容器上、且 6px 十字邻域内有明确可点击元素时，才把目标坐标微调到该元素的中心/边界内 2px 处；其余情况完全尊重模型坐标（保证 Canvas 和自定义组件不受干扰）。

#### 低延迟等待与完成校验
- 动作执行后不再盲等固定长 sleep：等待短稳定窗口（`220ms` 或直到正在进行的页面加载完成，上限 `2500ms`），立刻进入下一轮截屏。
- `done` 校验：视觉模式下，若模型返回 `evidence`，通过极轻量的一行脚本读取当前可见文本（`document.body?.innerText`）与 `document.title` 做子串校验，既防止幻觉又避免每步都拉全文。

### 4.4 侧边栏与入口对齐（`sidepanel.html` / `sidepanel.js` / `background.js`）

- `sidepanel.html` / `sidepanel.js`：
  - 将原单一“严格静默”勾选框升级为清晰的模式切换：**视觉虚拟光标模式（默认，低延迟拟人操作）** / **纯静默 DOM 模式（无调试横幅）**。
  - 状态胶囊与时间线直接展示光标操作标签（如 `点击搜索 (420, 180)`）。
- `background.js`：
  - 保持现有 `muse.start` / `muse.status` / `muse.pause` / `muse.resume` / `muse.stop` / `muse.focus` 协议兼容，透传 `mode` 参数。

## 5. 留给实现者的工程细节

- 截图压缩尺寸：若高分屏（DPR=2）截出的 JPEG 超过 1440px 宽，在 CDP `captureScreenshot` 或 OffscreenCanvas 侧控制 `fromSurface: true` 与合理 JPEG quality（50~60），确保单张图控制在 ~80~150KB，降低上传延迟，同时严格以 CSS 视口坐标作为模型坐标系。
- `muse-plan` 接口（`electron/server.ts`）已原生支持 `imageBase64`，无需改动后端路由协议；若视觉模型返回了坐标提示相关的 system prompt 调整，全部内聚在 `muse.js`。
- 单元测试覆盖：`electron/chrome-extension-muse.test.ts` 扩展覆盖 `ops` 批处理解码、坐标边界/归一化映射、`planCurve` 曲线生成、单点安全检查与持久化 CDP 释放逻辑。
