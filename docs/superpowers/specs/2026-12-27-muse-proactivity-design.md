# Muse 风格主动性集成设计（方案 A）

日期：2026-12-27  
方案：方案 A（复用现有 Personal Agent 底座 + 轻量 `alma proactive` 跟进账本与 Chrome 网页邮箱巡检闭环）

---

## 1. 背景与意图（Intent & Why）

当前 Alma 已经具备 `personalAgent`（主对话、后台任务派发、定时 Check-in）、`alma cron`（定时调度）、`alma memory`（对话后记忆提取与睡眠整理）以及刚打通的本机 Chrome 无打扰自主任务（`alma browser task`）。但这些能力目前偏分散、偏被动，缺少 Muse 那种“记着你随口提过的事、任务收尾会主动问要不要继续跟进、会定期扫邮箱自己找活干”的主动体验：

1. **任务结尾缺少自然跟进提议**：任务做完就停了，即使存在明显的未闭环状态（等对方回复、待确认进度、未来时间节点），也不会主动问一句“要不要我过两天帮你盯着？”。
2. **随口提到的事停留在被动记忆**：`afterturn` 会把事实存进记忆库，但 `CheckInPrompt` 只看当前主对话上文、`alma personal runs` 和日历，不会主动翻查跨对话的未闭环事项或近期记忆。
3. **网页邮箱巡检断层**：用户日常主要在**本机 Chrome 网页邮箱**（如 Gmail / Outlook 网页版）收发邮件，没有配置 IMAP 密码，因此现有 `email-manager` 轮询与 `personalAgent.inbound` 无法覆盖。

本设计的目标是把现有零件串成一条**克制、去重、低打扰、Skill-first** 的主动性闭环。

---

## 2. 目标、非目标与反目标

### 目标（Goals）
1. **任务结尾自然提议跟进**：在任务存在天然后续状态时，用一句口语化短句提议后续跟进；用户答应（或平时聊天随口提到未来约定/待办）后，自动写入结构化跟进账本，并在需要时自动创建 `--via-agent` 定时任务。
2. **本机 Chrome 网页邮箱定期无打扰巡检**：通过 `alma proactive mail-watch` 一键启停定时巡检，底层复用 `alma cron --mode isolated --via-agent` + `alma browser task`（后台 “Alma” 标签组静默执行），结合本地指纹去重，主动发现需要干的活（催办、等来的回复、需要准备或起草回复的事项）。
3. **Check-in 真正接住跨对话记忆与待跟进项**：升级 Node 与 Go 双端的 `CheckInPrompt`（并兼容自动升级既有未定制的 Check-in 任务），定期检查到期跟进项与近期记忆中的未闭环线索。
4. **严格遵守 Skill-first 架构**：所有新能力通过 `alma proactive` CLI + 内置 `proactive` Skill 暴露，不新增任何内置 AI Tool。

### 非目标（Non-Goals）
- 不新建内置 AI Tool。
- 不在本期改造 `desktop-native/` MyGo UI 新增专门的主动性管理面板（但数据结构保持清晰 JSON，后续 UI 可直接挂接）。
- 不改造 IMAP/SMTP 通道逻辑（保留现有 `alma mail` 行为不变）。
- 不自动替用户发送邮件、下单、付款或删除邮件（敏感操作严格走既有权限审批 / `HANDOFF` 护栏）。

### 反目标（Anti-Goals）
- **话痨式追问**：绝不在每个简单问答或已彻底结束的任务后面机械追问“要不要我跟进？”。
- **重复轰炸**：绝不因定时巡检而对同一封邮件或同一个跟进项反复提醒；无事时必须静默返回 `(no output)` / `HEARTBEAT_OK`。
- **抢焦点打扰用户**：网页邮箱巡检默认全程在 Chrome 后台 “Alma” 标签组静默运行，绝不抢占前台窗口或碰用户自己的标签页。
- **Node / Go 双端漂移**：`personalAgent` 的提示词与自动升级逻辑在 `electron/personal/` 和 `server-go/internal/personal/` 必须逐字对齐并通过双端测试。

---

## 3. 方案选型（Approaches）

| 方案 | 做法 | 权衡 | 结论 |
|---|---|---|---|
| **方案 A（已选）** | 复用现有 `personalAgent` + `alma cron` + `alma browser task`，补齐轻量 `alma proactive` CLI（跟进账本 + 网页邮箱巡检配置/去重）、`proactive` Skill，以及 Node/Go 双端提示词升级 | 零新内置 Tool、有结构化去重与跟进状态、不重复造调度器、改动清晰可控 | **采用** |
| 方案 B | 纯 Prompt + Skill 编排，不引入状态文件或 CLI | 改动最小，但无邮件去重和跟进账本，容易反复提醒同一封邮件或遗漏随口提过的事 | 放弃 |
| 方案 C | 在 Node/Go 新建独立主动性引擎与 SQLite 表 + `desktop-native` MyGo 专属面板 | 可视化最强，但改动面过大且与现有 Routines / Personal Agent 重叠，前期投入重 | 放弃 |

---

## 4. 详细设计

### 4.1 状态存储目录与数据结构

状态文件存放在与 `cron`、`personal` 同级的目录下：
- 生产环境：`~/.config/alma/proactive/`
- 开发/测试隔离：若设置 `ALMA_USER_DATA_DIR`（非打包模式），则使用 `$ALMA_USER_DATA_DIR/proactive/`（与 `cronService` / `personalStateDir` 规则一致）。

包含 3 个轻量 JSON 文件（原子写入：写临时文件再 `rename`）：

1. **`followups.json`** — 跟进账本（记录随口提到的约定、任务结尾确认要跟进的事项）
```json
{
  "version": 1,
  "items": [
    {
      "id": "fu_a1b2c3d4",
      "title": "确认客户是否回复报价邮件",
      "context": "12/27 发送报价后等待对方反馈，如未回复需礼貌跟进",
      "dueAt": "2026-12-29T10:00:00+08:00",
      "source": "chat",
      "sourceThreadId": "thread_xxx",
      "cronJobId": "job_xxx",
      "status": "open",
      "nudgeCount": 0,
      "lastNudgedAt": null,
      "createdAt": "2026-12-27T22:45:00+08:00",
      "updatedAt": "2026-12-27T22:45:00+08:00"
    }
  ]
}
```
- `status` 取值：`open` | `snoozed` | `done` | `dismissed`。
- `source` 取值：`chat` | `mail` | `memory` | `task`。
- `dueAt` 支持 ISO 时间或相对时长（`2h`、`1d`、`3d`、`tomorrow`），可省略（表示“下次合适时机检查”）。

2. **`mail-seen.json`** — 网页邮箱巡检去重表
```json
{
  "version": 1,
  "entries": {
    "gmail:18f2a9c0": {
      "fingerprint": "gmail:18f2a9c0",
      "from": "Alice <alice@example.com>",
      "subject": "Q1 预算确认",
      "action": "notified",
      "summary": "要求周五前确认预算表",
      "firstSeenAt": "2026-12-27T10:00:00Z",
      "lastSeenAt": "2026-12-27T10:00:00Z"
    }
  }
}
```
- `fingerprint` 由巡检时提取的稳定标识生成（如邮件线程 ID，或规范化后的 `from|subject|date` 短哈希）。
- 自动裁剪策略：保留最近 30 天内、最多 500 条记录，防止文件无限增长。

3. **`config.json`** — 网页邮箱巡检配置
```json
{
  "version": 1,
  "mailWatch": {
    "enabled": true,
    "url": "https://mail.google.com",
    "scheduleType": "every",
    "schedule": "1h",
    "cronJobId": "job_yyy",
    "maxItems": 15,
    "lastCheckedAt": null
  }
}
```

---

### 4.2 CLI 接口设计（`bin/alma` 新增 `alma proactive`）

在 `bin/alma` 中新增 `proactive` 子命令（同时将纯逻辑抽离到可单测模块，避免 `bin/alma` 难以测试）：

```bash
# 1. 跟进账本管理
alma proactive digest [--json]
  # 一次输出：已到期/24小时内到期的 open 跟进项 + 最近 open 项 + mail-watch 状态
  # 专为 Check-in 和主对话快速读取设计，减少多轮 CLI 调用

alma proactive followups [--due] [--all] [--json]
alma proactive followup add "<title>" [--due <2h|1d|tomorrow|ISO>] [--context "..."] [--source chat|mail|memory|task] [--cron <schedule>]
  # 写入跟进项；如果传了 --cron（或显式需要定时提醒），自动调用现有 cron API 建一条 --via-agent isolated 任务并把 cronJobId 关联到该项
alma proactive followup done <id> [--note "..."]
  # 标记完成；若关联了 cronJobId 且为单次/跟进任务，同步禁用该 cron
alma proactive followup dismiss <id>
alma proactive followup snooze <id> <2h|1d|tomorrow|ISO>
alma proactive followup nudge <id>
  # Check-in 提醒过用户后记录 lastNudgedAt 与 nudgeCount，避免 4 小时内重复催促

# 2. Chrome 网页邮箱定期巡检
alma proactive mail-watch status [--json]
alma proactive mail-watch enable [--url https://mail.google.com] [--every 1h | --cron "0 */2 * * *"] [--max-items 15]
  # 写入 config.json，并创建/更新一条受管的 alma cron 任务（name: "Webmail patrol"，mode: isolated，viaAgent: true）
alma proactive mail-watch disable
  # 禁用/移除受管 cron 任务并更新 config.json

# 3. 邮件去重辅助命令（供巡检任务调用）
alma proactive mail-watch seen list [--limit 50] [--json]
alma proactive mail-watch seen check <fingerprint>
  # exit 0 + "seen" / "new"（或 --json）
alma proactive mail-watch seen mark <fingerprint> --action ignored|notified|dispatched|followup [--from "..."] [--subject "..."] [--summary "..."]
```

---

### 4.3 Chrome 网页邮箱巡检工作流（Webmail Patrol）

当 `alma proactive mail-watch enable` 启用后，受管的 `cron` 任务（`--mode isolated --via-agent`）会按设定周期（默认 `every "1h"`）静默执行。任务提示词遵循以下固定闭环：

1. **前置检查**：先读 `alma proactive mail-watch seen list --limit 50 --json` 拿到已处理邮件指纹，避免重复处理。
2. **后台无打扰扫收件箱**：调用 `alma browser task` 打开/复用后台 “Alma” 标签组的网页邮箱（如 `https://mail.google.com`），只读取收件箱顶部最多 `maxItems`（默认 15）封未读或近期邮件的发件人、主题、时间、摘要和线程标识。
   - 若遇到需要登录/验证码（`HANDOFF`）或 Chrome 扩展未连接：不要每小时刷屏报错，只在当日首次或状态变化时简短提醒用户一次（“网页邮箱需要登录一下，点开 Chrome 的 Alma 标签页登录后我就能继续帮你盯着”）。
3. **过滤与关联记忆**：
   - 忽略营销广告、验证码、纯通知类噪音，调用 `seen mark ... --action ignored` 记入去重表。
   - 对可能涉及行动的邮件（有人催回复、推进项目、与 `alma proactive followups` 或 `alma memory search` 中的事项相关、明确截止时间/账单/日程变更），用 `alma browser task` 点开对应线程读取正文（Gmail 可配合现有 `gmail-thread.js` 提取清晰正文）。
4. **主动找活干 + 权限护栏**：
   - 属于低风险准备工作（查资料、整理要点、比对上下文、起草回复草稿、创建跟进项 `alma proactive followup add`）：可以直接先做完或起草好，再通过 `--via-agent` 把结论汇报到主对话。
   - 属于发邮件/付款/删邮件等敏感动作：**绝不自动执行**，只把草稿和建议动作带回主对话等用户确认。
   - 所有处理过的邮件调用 `seen mark` 落盘；若本轮没有任何值得打扰用户的新事项，严格回复 `(no output)`。

---

### 4.4 Node + Go 双端 `personalAgent` 提示词升级

保持 `electron/personal/` 与 `server-go/internal/personal/` **逐字一致**：

1. **`MainThreadContextText`（`electron/personal/policy.ts` + `server-go/internal/personal/texts.go`）**
   追加两条精简规则：
   - **任务结尾主动提议跟进**：当一个任务结束时存在自然的未闭环状态（等待外部回复、后续节点、值得复查的变动），用一句自然口语顺手问一句要不要后续帮你跟进；对已完结或琐碎对话不要强行追问。
   - **接住随口提到的事**：当用户答应跟进或随口提到未来计划/待办/等待事项时，静默用 `alma proactive followup add` 记进跟进账本（有明确时间检查需求时顺手挂 `--cron`），不要长篇复述记录过程。

2. **`CHECK_IN_PROMPT` / `CheckInPrompt`（`electron/personal/personalAgent.ts` + `server-go/internal/personal/texts.go`）**
   在原有 3 条检查项（对话上文、`alma personal runs`、日历）基础上，增加：
   - ``- `alma proactive digest` for due follow-ups and open commitments from earlier chats (skip items nudged in the last few hours unless urgent, and run `alma proactive followup nudge <id>` if you bring one up);``
   - ``- recent memories (`alma memory list` / `alma memory search`) if something the user casually mentioned earlier is now timely;``
   - **平滑迁移**：把 `CHECK_IN_PROMPT_BEFORE` 升级为 `CHECK_IN_PROMPTS_LEGACY` 集合（包含 0.4.2987 之前和 0.4.2987 两版旧提示词），让已有用户的自动 Check-in 任务自动升级到新版，同时不覆盖用户自己改写过的提示词。

---

### 4.5 内置 `proactive` Skill

新增 `electron/skills/bundled/proactive/SKILL.md`，集中说明：
- 何时在任务结尾提议跟进、何时不该问（克制原则）；
- 如何把随口提到的事转成 `alma proactive followup add`（以及何时配 `--cron`）；
- 如何帮用户开启/调整/关闭 Chrome 网页邮箱巡检（`alma proactive mail-watch enable/disable/status`）；
- Check-in 时如何读 `alma proactive digest`、更新 `nudge`/`done`，以及保持静默的条件。

同时在 `personal-agent/SKILL.md` 和 `scheduler/SKILL.md` 加一行轻量指引指向 `proactive` Skill。

---

## 5. 留给实现阶段与验证的事项

- **单测覆盖**：
  - `proactive` 账本与去重存储逻辑单测（原子读写、相对时间解析、due 过滤、去重裁剪、`mail-watch` cron 同步）。
  - `bin/alma` CLI 集成测试（`alma proactive followups / followup add / done / snooze / digest / mail-watch`）。
  - Node 与 Go 双端 `personalAgent` 提示词一致性与 `CHECK_IN_PROMPTS_LEGACY` 自动升级单测（`electron/personal/personalAgent.test.ts`、`server-go/internal/personal/turns_test.go`、`g38_test.go` 等）。
- **验证命令**：
  - `pnpm exec vitest run`（相关测试）
  - `cd server-go && go test ./internal/personal/...`
  - `pnpm typecheck && pnpm lint`
- **构建与发布**：按 `CLAUDE.md` 规范，全部实现与测试通过后提交、合入并按流程发版验证（具体节奏在实现计划中明确）。
