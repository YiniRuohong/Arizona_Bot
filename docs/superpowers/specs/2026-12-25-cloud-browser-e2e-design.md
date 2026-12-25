# Cloud Browser 端到端完善与联调设计（类 Muse 体验）

日期：2026-12-25  
分支：`feat/cloud-browser`

## 1. 目标与背景

在现有 `feat/cloud-browser` 基础骨架之上，完成四个核心闭环，实现贴近 Muse 的云端浏览器体验（实时可视、真实大模型自主操作、随时丝滑人工接管、可连远程服务器浏览器，并保证 Go 服务端路由表同步）：

1. **Go 服务端路由表同步**：将新增的 `POST /api/cloud-browser/call` 与 `WS /ws/cloud-browser` 同步到 `server-go/contract/ROUTES.md` 和 `server-go/internal/server/noderoutes.json`，消除懒加载 Go 网关对新路由的 404/静默丢弃。
2. **远程服务器连接（配置化 + `home-debian` 真机实测）**：保留 `ALMA_CLOUD_BROWSER_CDP` 环境变量优先级，同时支持从 Alma 设置动态读取远程 CDP 端点（凭据脱敏、无需重启进程即可生效于新会话），并在 `home-debian`（PVE VM `debian13`，`192.168.110.17`）部署隔离的远程 Chromium CDP 服务完成跨机实测。
3. **真实大模型自主任务补强与实测**：增强 `agent.ts` 对真实大模型输出的解析与步进容错、补充安全的错误诊断与实时步骤播报（类 Muse 状态反馈），使用本机 Alma 已配置的真实模型跑通多步自主任务与证据核验。
4. **人工接管联调**：打通“Agent 运行中 → 触发 `HANDOFF` 或用户点击 `Take control` → 立即中断规划进入 `PAUSED` → 实时帧流 + 键鼠/导航接管 → `Return to Alma` 释放控制权 → Agent 恢复继续”的完整状态机，并用自动化测试 + 真实 WebSocket 联调验收。

### 非目标（Non-Goals）
- 不引入新的内置 AI Tool（严格遵守 `CLAUDE.md` 的 Skill-first 架构，继续通过 `alma browser cloud` CLI 与 `SKILL.md` 驱动）。
- 不新建 React/Electron UI（所有 UI 变更仅在 `desktop-native/` MyGo 中完成）。
- 不在 `pve` 上从零新建独立 VM（复用现有 32GB 内存且已安装 Docker/Chrome/Node 的 `debian13` VM 进行隔离部署与联调）。

### 约束与反目标（Constraints & Anti-Goals）
- **凭据安全**：CDP URL 可能携带 token/凭据，绝不写入日志、历史记录、WebSocket 状态广播或暴露给子 shell 环境变量。
- **单写者串行化**：Agent 动作与人工输入继续严格串行，模型推理不占输入队列，确保 `takeover` 毫秒级打断。
- **不伪造完成**：自主任务 `done` 必须通过最新页面可见文本证据校验，不得凭单次点击宣布成功。

---

## 2. 方案选型（Approaches）

| 方案 | 内容 | 权衡 | 结论 |
|---|---|---|---|
| **方案 A（已选）** | 增量补齐（Go 路由同步 + 远程 CDP 动态配置 + 类 Muse 实时状态/接管原因展示 + 真实 LLM 容错与诊断）+ `debian13` 真机全链路联调 | 复用现有架构、改动面可控、兼顾用户体验与端到端实测 | **采用** |
| 方案 B | 仅同步路由表 + 修 bug + 环境变量联调，不做动态配置与状态增强 | 改动最小，但切换远程服务器需重启服务且缺少类 Muse 步进/接管提示 | 放弃 |
| 方案 C | 在 `pve` 新建独立 VM 部署完整 Linux `alma-server` | 装机耗时过长，对验证 Cloud Browser 远端 CDP 收益不高 | 放弃 |

---

## 3. 详细设计

### 3.1 Go 服务端路由表同步（`server-go/`）
- 运行 `sh server-go/scripts/routes.sh` 重新生成 `server-go/contract/ROUTES.md`。
- 同步更新 `server-go/internal/server/noderoutes.json`，补齐：
  - `{"method":"POST","path":"/api/cloud-browser/call"}`
  - `{"method":"WS","path":"/ws/cloud-browser"}`
- 运行 `sh server-go/scripts/routes.sh --check`、`go test ./internal/server/...` 验证嵌入路由表加载与匹配正确（含 HTTP `POST /api/cloud-browser/call` 与 WS `/ws/cloud-browser` 均被识别为 Node 路由，不再落入懒加载 404）。

### 3.2 远程服务器连接与 `home-debian` 实测
- **后端动态端点解析**（`electron/cloud-browser/session.ts`、`service.ts`、`electron/server.ts`）：
  - `CloudConfig` 支持 `resolveEndpoint?: () => string | undefined`，优先级：`启动时捕获的 ALMA_CLOUD_BROWSER_CDP` > `databaseService.getSettings().settingsData -> advanced.cloudBrowserCdpUrl`。
  - 每次 `launchBrowser` 读取最新端点，并对地址做基本协议校验（`http:` / `https:` / `ws:` / `wss:`）；在 `Room.state()` 中仅暴露 `backend: 'cdp' | 'server'`（绝不回传原始 URL）。
- **`home-debian`（`debian13`）远程 CDP 联调环境**：
  - 通过 `ssh -J root@100.114.116.121 root@192.168.110.17` 在 `debian13` 启动独立的 Headless Chromium CDP 实例（使用系统 `/usr/bin/google-chrome` 配合独立 `--user-data-dir=/tmp/alma-cdp-test` 与 `--remote-debugging-port=9222`，仅监听 `127.0.0.1`），通过 SSH 本地端口转发（`-L 19222:127.0.0.1:9222`）或受控内网隧道连回本机测试，既安全又能真实验证跨机 CDP 延迟、隔离 `BrowserContext`、截帧流与输入。

### 3.3 真实大模型自主任务补强（`electron/cloud-browser/agent.ts` & `electron/server.ts`）
- **JSON 提取容错**：`decode(text)` 先剥离常见 `<think>...</think>` 块与 Markdown 代码围栏；若直接 `JSON.parse` 失败，尝试提取首尾平衡的 `{ ... }` JSON 对象后再用 Zod 校验，避免真实大模型附带一句解释导致整步报 `invalid`。
- **`goto` 链接校验规范化**：校验 `choice.url` 时同时比较去除末尾 `/` 后的规范化 URL，避免目标里写 `https://example.org` 而模型返回 `https://example.org/` 时被误拒。
- **实时步进进度回调（类 Muse 反馈）**：`runGoal` 接收可选 `onProgress?: (info: { step: number; maxSteps: number; action: string }) => void`，在每次观测/执行动作时更新 `Room` 状态并广播到 `/ws/cloud-browser`。
- **模型错误安全诊断**：`electron/server.ts` 的 `plan` 回调捕获真实异常时，在服务端日志输出脱敏后的错误类型/消息（不含 prompt 或 key），并将安全摘要附在 `MODEL_FAILED` 中，便于定位模型配置或视觉能力不匹配问题。

### 3.4 人工接管联调与类 Muse 交互（`service.ts` + `desktop-native/`）
- **状态广播增强**：
  - `Room.state()` 新增可选只读状态字段：`taskStep`（如 `2/12`）、`taskAction`（当前执行的脱敏动作名，如 `click button:Search`）以及 `handoffReason`（触发 `HANDOFF` 暂停时的提示原因）。
  - 用户 `release` 归还控制权或 `stop` 时清空 `handoffReason`。
- **桌面端 MyGo UI 同步（`desktop-native/internal/herdr/browser_live.go`、`desktop-native/internal/app/cloud_browser.go`）**：
  - `CloudBrowserState` 解析 `taskStep`、`taskAction`、`handoffReason`。
  - `cloudBrowserHeader` 在 Agent 运行时显示实时步进状态（如 `Alma is working · 2/12 · click`）；在触发 `HANDOFF` 进入人工接管时展示清晰提示条引导用户完成操作后点击 `Return to Alma`。
- **全链路自动化测试与真机联调**：
  - 新增 `electron/cloud-browser/__tests__/cloud-browser.test.ts`（Vitest）：覆盖动作校验、`decode` 容错、自主任务循环与证据验证、敏感操作自动 `HANDOFF`、人工 `takeover` 即时中断与 `release` 恢复、以及 WebSocket 实时帧流与输入。
  - 真机联调：启动本地 `alma-server`（连接 `debian13` 远程 CDP + 本机真实大模型），实际执行：
    1. `alma browser cloud status` 验证 `backend: "cdp"`
    2. `alma browser cloud task` 跑通真实大模型多步自主任务并校验结果证据
    3. 并行连接 `/ws/cloud-browser` 验证实时 JPEG 帧流、触发 `HANDOFF` / 主动 `takeover`、`PAUSED` 拦截、人工点击/输入/导航、`release` 恢复。

---

## 4. 验收标准

1. `sh server-go/scripts/routes.sh --check` 退出码为 0，`go test ./internal/server/...` 通过，且 `noderoutes.json` 包含 `POST /api/cloud-browser/call` 与 `WS /ws/cloud-browser`。
2. `desktop-native` 编译与测试通过（`go test ./internal/herdr/... ./internal/app/...` 或 `go build`）。
3. `electron/cloud-browser` 单元测试/集成测试全部通过。
4. 真机联调有可复现的真实输出证据：
   - 连上 `debian13` 远程 Chromium CDP（`backend: "cdp"`）；
   - 真实大模型跑完多步自主任务并返回带 `evidence` 的 `done`；
   - 人工接管（`HANDOFF` / `takeover` → `PAUSED` → 实时帧 + 人工操作 → `release` → 恢复）全程走通。
