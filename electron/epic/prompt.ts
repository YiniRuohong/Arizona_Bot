import { findEpicRoot, getEpicSnapshot, getEpicSnapshotForThread } from './core';
import type { EpicSnapshot, EpicSnapshotTask } from './types';

export interface BuildEpicTurnContextOptions {
    threadId?: string | null;
    workspaceDir?: string | null;
    userInvokedEpic: boolean;
}

function collectTasks(snap: EpicSnapshot): Array<{ milestoneId: string; task: EpicSnapshotTask }> {
    const out: Array<{ milestoneId: string; task: EpicSnapshotTask }> = [];
    for (const m of snap.milestones) {
        for (const t of m.tasks) {
            out.push({ milestoneId: m.id, task: t });
        }
    }
    return out;
}

function formatTaskLine(milestoneId: string, t: EpicSnapshotTask): string {
    const prio = t.priority && t.priority > 0 ? ' [▲ prioritized]' : '';
    const worker = t.workerLabel ? ` (@${t.workerLabel})` : '';
    const rework =
        t.reworkCycles > 0 && (t.status === 'rework' || t.status === 'escalated')
            ? ` [rework ${t.reworkCycles}/${t.maxReworkCycles}]`
            : '';
    const fail = t.lastFailure ? ` — last failure: ${t.lastFailure}` : '';
    return `- [${t.status.toUpperCase()}] ${milestoneId}/${t.id}: ${t.title}${prio}${worker}${rework}${fail}`;
}

export function buildEpicTurnContext(opts: BuildEpicTurnContextOptions): string {
    const { threadId, workspaceDir, userInvokedEpic } = opts;

    let snap: EpicSnapshot | null = null;
    if (workspaceDir) {
        try {
            const rootDir = findEpicRoot(workspaceDir) ?? workspaceDir;
            snap = threadId ? getEpicSnapshotForThread(rootDir, threadId) : getEpicSnapshot(rootDir);
        } catch {
            snap = null;
        }
    }

    const hasActiveEpic = Boolean(snap && snap.exists && snap.phase !== 'completed');

    if (!hasActiveEpic && !userInvokedEpic) {
        return '';
    }

    if (!hasActiveEpic && userInvokedEpic) {
        const archiveHint =
            snap && snap.exists && snap.phase === 'completed'
                ? `\nNote: A previously completed epic ("${snap.title}") exists in this workspace — run \`alma epic archive\` before initializing the new epic.`
                : '';

        return [
            '<epic_mode_activation>',
            'The user explicitly activated **Epic Mode (`/epic`)** for this request. You MUST execute this task using the deterministic 4-phase Epic Engine (`Freeze → Build → Verify → Converge`) so the live animated Epic progress dashboard appears and tracks every milestone in real time.',
            '',
            'BLOCKING FIRST STEPS (do NOT skip straight into ad-hoc work):',
            '1. Invoke `Skill(skill: "epic")` if you have not already loaded its instructions in this thread.',
            '2. Quickly inspect only what is needed to plan, then initialize and freeze the epic BEFORE doing substantial execution:',
            '   - `alma epic init --file epic.json` (define concrete milestones, DAG dependencies, `nanoRules`, and `baselineChecks`)',
            '   - `alma epic freeze --spec spec.md` (locks scope and transitions UI from Freeze → Build)',
            '3. Execute in strict cycles: `alma epic claim --worker <name>` → implement/investigate (fan out independent `ready` tasks in parallel with `Task` subagents and distinct `--worker` labels!) → `alma epic submit <id> --report "..."` → run real verification commands → `alma epic verify <id> --checks \'[...]\'` (must include real command, exitCode, and summary).',
            '4. Finish with full baseline checks and `alma epic converge --checks \'[...]\' --summary "..."`.',
            archiveHint,
            '</epic_mode_activation>',
        ]
            .filter(Boolean)
            .join('\n');
    }

    // Active epic exists — inject compact live state so every turn obeys frozen spec, steering, and rework
    const active = snap!;
    const allTasks = collectTasks(active);
    const escalated = allTasks.filter(x => x.task.status === 'escalated');
    const rework = allTasks.filter(x => x.task.status === 'rework');
    const inFlight = allTasks.filter(x => x.task.status === 'in_progress' || x.task.status === 'verifying');
    const ready = allTasks
        .filter(x => x.task.status === 'ready')
        .sort((a, b) => (b.task.priority ?? 0) - (a.task.priority ?? 0));

    const lines: string[] = [
        '<active_epic>',
        `Title: ${active.title} (rev #${active.revision}, phase: ${active.phase.toUpperCase()}${active.paused ? ', PAUSED' : ''})`,
        `Goal: ${active.goal}`,
        `Progress: ${active.progress.done}/${active.progress.total} done` +
            (active.progress.skipped > 0 ? `, ${active.progress.skipped} skipped` : '') +
            `, ${active.progress.inProgress} in-progress, ${active.progress.verifying} verifying, ${active.progress.rework} rework, ${active.progress.escalated} escalated` +
            `, checks ${active.progress.checksPassed} passed / ${active.progress.checksFailed} failed.`,
    ];

    if (active.paused) {
        lines.push(
            `⚠️ EPIC IS PAUSED${active.pauseReason ? ` (${active.pauseReason})` : ''}. Do NOT advance tasks until the user resumes (or run \`alma epic resume\` if the user explicitly asked to continue).`
        );
    }

    if (active.steeringNotes.length > 0) {
        lines.push('');
        lines.push('USER STEERING DIRECTIVES (HIGHEST PRIORITY — apply immediately):');
        for (const note of active.steeringNotes.slice(-5)) {
            lines.push(`- ${note}`);
        }
    }

    if (active.nanoRules.length > 0) {
        lines.push('');
        lines.push('NANO RULES:');
        for (const rule of active.nanoRules.slice(0, 6)) {
            lines.push(`- ${rule}`);
        }
    }

    const actionable = [...escalated, ...rework, ...inFlight, ...ready].slice(0, 10);
    if (actionable.length > 0) {
        lines.push('');
        lines.push('ACTIONABLE TASKS:');
        for (const item of actionable) {
            lines.push(formatTaskLine(item.milestoneId, item.task));
        }
    }

    if (ready.length >= 2 && active.phase === 'build' && !active.paused) {
        lines.push('');
        lines.push(
            `⚡ PARALLEL WAVE AVAILABLE: ${ready.length} independent tasks are ready (${ready
                .slice(0, 5)
                .map(r => r.task.id)
                .join(', ')}). Claim and fan them out concurrently with distinct \`--worker <label>\` values so they execute in parallel.`
        );
    }

    lines.push('');
    lines.push(
        'Keep the live Epic UI synchronized at every step (`alma epic claim` / `submit` / `verify` / `converge`, or `alma epic steer` / `amend` when the user adjusts scope).'
    );
    lines.push('</active_epic>');

    return lines.join('\n');
}
