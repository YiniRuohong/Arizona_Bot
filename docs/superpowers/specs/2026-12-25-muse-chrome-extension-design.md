# Alma Browser 扩展：类 Muse 非打扰性本地操控设计

日期：2026-12-25  
目录：`electron/chrome-extension/`

## 1. 目标

在保留现有 `Alma Browser` 扩展与 `alma-server`（`/ws/browser-relay`）100% 兼容的前提下，将其升级为真正 **非打扰（Non-intrusive）**、具备 **类 Muse 自主任务与接管体验** 的本地浏览器扩展：

1. **零打扰后台操控（Silent-First）**：
   - 在独立的 `Alma` 后台标签组（`active: false`）中执行所有操作，绝不抢占用户当前窗口/标签页焦点，绝不劫持物理鼠标。
   - 默认使用 `chrome.scripting.executeScript`（`world: 'ISOLATED'`）完成页面观测、点击、React/Vue 兼容输入、下拉选择、滚动与等待 —— **彻底避免 `chrome.debugger` 触发 Chrome 顶部黄色 “正在调试此浏览器” 横幅**。
   - 页面 JS 无法感知隔离世界内的引用映射；仅在用户主动切换到 Alma 标签页围观时可见柔和的点击波纹与状态提示。
2. **类 Muse 侧边栏（Chrome Side Panel）**：
   - 通过 `popup.html` 按钮或快捷键打开侧边栏，支持直接输入自然语言目标（对接本地 Magpie / OpenAI-compatible 网关或 Alma 模型）、实时查看步骤进度与轨迹流。
   - 遇到密码/验证码/支付/删除等敏感操作自动触发 `HANDOFF`，高亮提示用户切过去处理；支持随时点击 **接管 / 暂停**、输入 **Steer 纠偏说明** 并一键 **归还续跑**。
3. **MV3 规范与向后兼容**：
   - 严格遵循 Manifest V3（无内联脚本、状态持久化到 `chrome.storage.session/local`、所有新 API 做防御性检测以兼容现有单元测试）。

## 2. 新增与修改文件

- `electron/chrome-extension/silent.js`：无 debugger 静默观测、操作、敏感操作拦截与页面光圈提示。
- `electron/chrome-extension/muse.js`：扩展内自主任务循环、断点暂停/续跑/Steer、状态持久化与广播。
- `electron/chrome-extension/sidepanel.html` / `sidepanel.css` / `sidepanel.js`：类 Muse 侧边栏 UI。
- `electron/chrome-extension/manifest.json` / `background.js` / `popup.html` / `popup.js`：注册 `scripting` / `sidePanel` 权限、消息路由与一键打开侧边栏入口。
- `electron/tools/chromeRelayMuse.test.ts`：Vitest 单元测试覆盖静默动作校验、JSON 决策解析、敏感操作 `HANDOFF` 与断点续跑状态机。
