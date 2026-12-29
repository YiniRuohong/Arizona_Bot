import type { EpicAssignment, EpicManifest, EpicState, EpicTaskDef, EpicTaskRuntime } from './types';

export function awaitingReview(rt: EpicTaskRuntime): boolean {
    return rt.status === 'verifying' && rt.assignment?.role === 'builder';
}

function overlaps(a: EpicTaskDef, b: EpicTaskDef): boolean {
    // No write declaration reserves the workspace. [] is an explicitly read-only task.
    const paths = (task: EpicTaskDef) => (task.writes ?? ['.']).map(x => x.normalize().toLowerCase());
    const right = paths(b);
    return paths(a).some(x => right.some(y => x === '.' || y === '.' || x === y || x.startsWith(y + '/') || y.startsWith(x + '/')));
}

export function claimableTasks(manifest: EpicManifest, state: EpicState, manual: boolean): EpicTaskDef[] {
    const tasks = manifest.milestones.flatMap(m => m.tasks);
    const active = tasks.filter(t => ['in_progress', 'verifying'].includes(state.tasks[t.id].status));
    return tasks
        .filter(task => {
            if (!['ready', 'rework'].includes(state.tasks[task.id].status)) return false;
            if (!manual && task.worktree) return false;
            return !active.some(other => {
                // Legacy manual claims predate write sets and manage their own isolation.
                if (manual && !state.tasks[other.id].assignment && (!task.writes || !other.writes)) return false;
                return overlaps(task, other);
            });
        })
        .sort((a, b) => {
            const x = state.tasks[a.id];
            const y = state.tasks[b.id];
            if (x.status !== y.status) return x.status === 'rework' ? -1 : 1;
            return (y.priority ?? 0) - (x.priority ?? 0);
        });
}

export function activeWorkers(rt: EpicTaskRuntime): number {
    const job = rt.assignment;
    if (!job) return workerCount(rt);
    if (awaitingReview(rt)) return 0;
    const trial = job.trial;
    if (!trial) return Number(!!job.ref);
    if (trial.stage !== 'building') return Number(!!trial.judge);
    return Math.max(0, Number(!!job.ref) + Number(!!trial.sibling) - (trial.finished?.length ?? 0));
}

export function workerCount(rt: EpicTaskRuntime): number {
    if (rt.status === 'in_progress') return rt.assignment?.trial?.stage === 'building' ? 2 : 1;
    return Number(rt.status === 'verifying' && !awaitingReview(rt));
}

export function planWave(manifest: EpicManifest, state: EpicState, limit = 3) {
    if (!manifest.frozenAt || state.paused || state.phase === 'completed') return [];
    const slots = limit - Object.values(state.tasks).reduce((n, rt) => n + workerCount(rt), 0);
    if (slots <= 0) return [];
    const jobs: { task: EpicTaskDef; role: EpicAssignment['role'] }[] = [];
    for (const task of manifest.milestones.flatMap(m => m.tasks)) {
        if (awaitingReview(state.tasks[task.id])) jobs.push({ task, role: 'reviewer' });
        if (jobs.length === slots) return jobs;
    }
    for (const task of claimableTasks(manifest, state, false)) {
        if (jobs.some(job => overlaps(task, job.task))) continue;
        jobs.push({ task, role: 'builder' });
        if (jobs.length === slots) break;
    }
    return jobs;
}

export function assignmentBrief(manifest: EpicManifest, task: EpicTaskDef, rt: EpicTaskRuntime, spec: string, root: string): string {
    const milestone = manifest.milestones.find(m => m.tasks.includes(task))!;
    const instructions = awaitingReview(rt)
        ? [
              'Independent read-only review of the integrated result. Inspect each acceptance criterion. Do not edit files.',
              'Run relevant checks with the Bash tool in foreground, exactly one tool call per command, and return JSON checks (name, command, exitCode, passed, summary) and precise repair instructions for failures.',
              manifest.automation
                  ? 'Return ONLY a JSON object {"checks":[{"name":"...","command":"...","exitCode":0,"passed":true,"summary":"observed evidence"}]}. Use actual results. Include milestone checks.'
                  : '',
              rt.lastFailure ? 'Previous findings: ' + rt.lastFailure : '',
              'Milestone checks: ' + JSON.stringify(milestone.verifyGates),
          ]
        : [
              'Implement only within writes (empty array means read-only, omitted means workspace). Respect concurrent changes.',
              'Report changed paths, tests, evidence, and remaining risks. The lead handles integration and acceptance.',
              rt.lastFailure ? 'Repair these findings: ' + rt.lastFailure : '',
          ];
    return [
        'Workspace: ' + root,
        'Goal: ' + manifest.goal,
        manifest.automation ? 'Frozen objectives: ' + JSON.stringify(manifest.automation.objectives) : '',
        'Frozen specification: ' + spec,
        'Task contract: ' + JSON.stringify(task),
        'Rules: ' + JSON.stringify(manifest.nanoRules),
        'User steering: ' + JSON.stringify(manifest.steeringNotes),
        'Work only on this contract. Never run epic commands or delegate. Return your findings to the lead.',
        ...instructions,
    ]
        .filter(Boolean)
        .join('\n');
}
