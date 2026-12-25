# Arizona_Bot

> **声明 / Attribution**：本项目修改自开源项目 **[Alma](https://github.com/yetone/alma)**（[alma.now](https://alma.now)），遵循原仓库的 [MIT License](LICENSE)。所有基础架构与原版功能版权归 Alma 原作者及贡献者所有。
>
> *This repository is a fork/modification based on [yetone/alma](https://github.com/yetone/alma) under the [MIT License](LICENSE).*

## What's New in Arizona_Bot

在 Alma 基础上，Arizona_Bot 重点扩展了 **类 Muse 云端浏览器** 与 **零打扰本地 Chrome 插件**：

- **Cloud Browser（类 Muse 云端浏览器，`electron/cloud-browser/` & `desktop-native/`）**
  - 真实大模型多步自主任务（自动按需视觉、`click_at` 视觉坐标兜底、页面点击光圈高亮、结果可见文本证据核验）
  - 敏感操作自动触发 `HANDOFF` 暂停与人工接管、支持附带 Steer 纠偏说明并从断点自动续跑
  - 远程 Chromium CDP 动态配置与测试连接、SSH 远端节点一键托管与隧道保活（含 [scripts/cloud-browser-node.sh](scripts/cloud-browser-node.sh)）
  - 远程 CDP 登录态（`storageState`）按线程隔离持久化、文件上传/下载桥接、基于 ACK RTT 的弱网画质/抽帧自适应
  - Go 服务端（`server-go/`）路由表全量同步（`ROUTES.md` & `noderoutes.json`）
- **Alma Muse Chrome Extension（零打扰本地浏览器插件，`electron/chrome-extension/`）**
  - 后台独立 `Alma` 标签组 + `chrome.scripting` 隔离世界多 iframe 静默操控：**零 `chrome.debugger` 顶部黄色横幅、不抢焦点、不抢鼠标**
  - 类 Muse Chrome Side Panel（支持 `Alt+Shift+M` 或弹窗一键打开）、一键“接力当前页”后台静默执行、默认零配置复用 Alma 模型通道、以及 `HANDOFF`/完成系统通知与角标提示

---

## About Alma (Upstream)

Alma is an AI agent harness and the GUI client for [herdr](https://herdr.dev)
on macOS, Windows, Linux, iPhone and Android. It shows every Claude Code, Codex
and pi agent as a chat, tells you which one needs you, and lets you answer from
your desk or your phone. It also has its own agent with every major model
provider, skills, MCP, a built-in browser and local memory.

Downloads and docs: [alma.now](https://alma.now)

## Repository layout

| Path | What it is |
| --- | --- |
| `desktop-native/` | The desktop app: Go + [Mygo](https://github.com/egoist/mygo) (vendored and patched in `third_party/mygo`), native windows on macOS, Windows and Linux |
| `electron/` | `alma-server`, the headless Node.js backend the desktop app runs as a sidecar: REST + WebSocket API, SQLite (Drizzle), AI SDK providers, channels, relay and push |
| `server-go/` | The Go port of `alma-server`; it owns the port and runs the Node server as a child for what is not ported yet |
| `ios-native/` | iOS / iPadOS app (Swift 6, SwiftUI) |
| `android-native/` | Android app (Kotlin, Jetpack Compose) |
| `relay-server/` | Deployment of the end-to-end encrypted relay that connects phones to a desktop |
| `shared/` | Contracts the backend and the clients share: locales, the thread ledger spec, relay E2E, API types, themes |
| `website/` | alma.now and its docs |
| `postmortem/` | Incident write-ups. Read the related ones before changing an area |

## Building

Requirements: Go (version in `desktop-native/go.mod`), Node.js 22+, pnpm 10.

```sh
pnpm install
pnpm build:server              # bin/server.mjs, the alma-server bundle
cd desktop-native && go run .  # the desktop app; it starts alma-server on 23001+
```

Packaging: `desktop-native/scripts/package.sh` (see `desktop-native/PACKAGING.md`).

Mobile:

```sh
cd ios-native && xcodegen generate && open Alma.xcodeproj
cd android-native && ./gradlew :app:assembleDebug
```

## Tests

```sh
cd desktop-native && go test ./...   # desktop
cd server-go && go test ./...        # Go server
pnpm exec vitest run                 # Node server and shared TypeScript
pnpm typecheck
cd android-native && ./gradlew :app:testDebugUnitTest
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Bundled third-party code keeps its own license: see `desktop-native/THIRD_PARTY_NOTICES.md` and the `LICENSE` files next to vendored code.
