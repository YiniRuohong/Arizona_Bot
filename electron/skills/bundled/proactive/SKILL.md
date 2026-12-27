---
name: proactive
description: Muse-style proactivity — propose natural follow-ups at the end of tasks with open loops, capture casually mentioned plans/commitments into the follow-up ledger (`alma proactive`), and run silent periodic Chrome webmail patrol (`alma proactive mail-watch`) to discover actionable work.
allowed-tools:
  - Bash
  - Read
description-zh: "Muse 风格主动性：任务收尾自然提议跟进、记录随口提到的约定与待办，以及定期无打扰巡检 Chrome 网页邮箱发现需要主动干的活"
description-ja: "Muse風の能動性：タスク終了時の自然なフォローアップ提案、何気なく出た予定の記録、Chromeウェブメールの定期巡回"
---

# Proactive Skill

Act like a thoughtful, low-noise partner who remembers loose ends and checks for actionable work on a schedule — never a nagging bot.

## 1. End-of-Task Follow-up Proposals

When finishing a task, check whether there is a **genuine open loop**:
- waiting on someone's reply (an email, PR review, quote, support ticket),
- an upcoming deadline or time-sensitive event the user mentioned,
- a changing status worth re-checking later (flight price, delivery, deployment, issue).

If so, close with **one short, casual sentence** offering to follow up (e.g. "要不要我明天下午帮你再盯一眼？" / "Want me to check back on this in a couple of days?").

**Do NOT propose follow-ups** on closed questions, quick lookups, small talk, or tasks that are already completely done.

## 2. Follow-up Ledger (Casually Mentioned Commitments)

When the user agrees to a follow-up ("好", "帮我盯着") or casually mentions an upcoming plan, deadline, or waiting item during normal chat, record it quietly:

```bash
# Add a follow-up (supports --due 2h|1d|tomorrow|ISO, --context, --source chat|mail|memory|task)
alma proactive followup add "确认 Alice 是否回复报价" --due 2d --context "12/27 已发报价，未回复则礼貌跟进" --source chat

# Add a follow-up paired with an automatic --via-agent scheduled check
alma proactive followup add "盯机票价格变动" --cron "0 10 * * *" --context "东京往返低于 4000 提醒" --source task

# Inspect open or due follow-ups
alma proactive followups
alma proactive followups --due --json

# Lifecycle management
alma proactive followup done <id> --note "对方已回复"
alma proactive followup snooze <id> 1d
alma proactive followup dismiss <id>
alma proactive followup nudge <id>
```

Marking a follow-up `done` or `dismiss` automatically disables its linked cron job if one exists.

## 3. Silent Chrome Webmail Patrol

Periodically inspect the user's logged-in Chrome webmail (Gmail, Outlook Web, etc.) in the background **Alma** tab group without stealing focus, using `alma browser task` under a managed `--mode isolated --via-agent` cron job:

```bash
# Enable periodic patrol (defaults: https://mail.google.com, every 1h, max 15 items)
alma proactive mail-watch enable
alma proactive mail-watch enable --url https://mail.google.com --every 1h --max-items 15
alma proactive mail-watch enable --url https://outlook.live.com --cron "0 9,13,18 * * *"

# Check status or disable
alma proactive mail-watch status
alma proactive mail-watch disable

# Deduplication helpers (used by patrol runs)
alma proactive mail-watch seen list --limit 50 --json
alma proactive mail-watch seen check <fingerprint>
alma proactive mail-watch seen mark <fingerprint> --action ignored|notified|dispatched|followup --from "..." --subject "..." --summary "..."
```

Safety & quiet rules for webmail patrol:
- Always run silently in the background Alma tab group — never touch the user's own tabs or steal window focus.
- If Chrome is not connected or webmail needs login (`HANDOFF`), inform the user concisely once; do not nag every hour.
- Low-risk prep work (reading context, cross-checking `alma memory search` / `alma proactive followups`, drafting a reply, recording a follow-up) can be done proactively before reporting.
- **Never** send email, delete messages, or make payments automatically — bring drafts and proposed actions to the main conversation for user approval.
- When nothing genuinely needs the user's attention, reply `(no output)`.

## 4. Check-in Digest

During periodic check-ins, run one command to get due follow-ups, upcoming items (next 24h), and webmail patrol status:

```bash
alma proactive digest --json
```

- Skip due items where `recentlyNudged: true` (nudged within the last 4 hours) unless urgent.
- When you bring up a follow-up item in a check-in, run `alma proactive followup nudge <id>` so later check-ins don't repeat it right away.
- Cross-check recent memories (`alma memory list` / `alma memory search`) if something the user casually mentioned earlier is now timely.
