import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
    EpicAmendOp,
    EpicAmendmentRecord,
    EpicCheckRecord,
    EpicCheckResultInput,
    EpicClaimResult,
    EpicInitInput,
    EpicManifest,
    EpicMilestoneDef,
    EpicMilestoneStatus,
    EpicPhase,
    EpicProgress,
    EpicSmartStatus,
    EpicSnapshot,
    EpicSnapshotMilestone,
    EpicSnapshotTask,
    EpicState,
    EpicTaskDef,
    EpicTaskRuntime,
    EpicTaskStatus,
} from './types';

export * from './types';

const EPIC_DIR_REL = path.join('.alma', 'epic');
const ARCHIVE_DIR_REL = path.join('.alma', 'epic-archive');
const MANIFEST_FILE = 'manifest.json';
const STATE_FILE = 'state.json';
const SPEC_FILE = 'spec-freeze.md';
const DEFAULT_MAX_REWORK = 3;

export class EpicError extends Error {
    public readonly statusCode: number;
    constructor(message: string, statusCode = 400) {
        super(message);
        this.name = 'EpicError';
        this.statusCode = statusCode;
    }
}

function epicDir(rootDir: string): string {
    return path.join(path.resolve(rootDir), EPIC_DIR_REL);
}

function manifestPath(rootDir: string): string {
    return path.join(epicDir(rootDir), MANIFEST_FILE);
}

function statePath(rootDir: string): string {
    return path.join(epicDir(rootDir), STATE_FILE);
}

function specPath(rootDir: string): string {
    return path.join(epicDir(rootDir), SPEC_FILE);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
}

function readJson<T>(filePath: string): T {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

export function findEpicRoot(startDir: string): string | null {
    let cur = path.resolve(startDir);
    while (true) {
        if (fs.existsSync(manifestPath(cur))) {
            return cur;
        }
        const parent = path.dirname(cur);
        if (parent === cur) return null;
        cur = parent;
    }
}

export function getEpicTemplate(): EpicInitInput {
    return {
        title: 'Example Long-Running Epic',
        goal: 'Deliver a verified multi-milestone engineering change with strict nano discipline.',
        nanoRules: [
            'Keep every module focused and minimal; avoid speculative abstractions.',
            'Never mark a task done without running real verification commands.',
            'Preserve existing public contracts and baseline tests.',
        ],
        baselineChecks: [
            { name: 'typecheck', command: 'pnpm typecheck' },
            { name: 'unit-tests', command: 'pnpm exec vitest run' },
        ],
        milestones: [
            {
                id: 'M1',
                title: 'Core Foundations',
                verifyGates: [{ name: 'core-tests', command: 'pnpm exec vitest run' }],
                tasks: [
                    {
                        id: 'T1',
                        title: 'Implement core module',
                        instructions: 'Build the minimal core module and unit tests.',
                        acceptance: ['All new unit tests pass', 'Zero lint or type errors'],
                        worktree: false,
                        maxReworkCycles: 3,
                    },
                ],
            },
        ],
    };
}

function validateAndNormalizeInput(input: EpicInitInput): {
    milestones: EpicMilestoneDef[];
    taskMap: Map<string, { task: EpicTaskDef; milestoneId: string }>;
} {
    if (!input || typeof input !== 'object') {
        throw new EpicError('Epic input must be an object', 400);
    }
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (!title || !goal) {
        throw new EpicError('Epic requires non-empty "title" and "goal"', 400);
    }
    if (!Array.isArray(input.milestones) || input.milestones.length === 0) {
        throw new EpicError('Epic requires at least one milestone', 400);
    }

    const milestoneIds = new Set<string>();
    const taskMap = new Map<string, { task: EpicTaskDef; milestoneId: string }>();
    const milestones: EpicMilestoneDef[] = [];

    for (const m of input.milestones) {
        const mId = typeof m?.id === 'string' ? m.id.trim() : '';
        const mTitle = typeof m?.title === 'string' ? m.title.trim() : '';
        if (!mId || !mTitle) {
            throw new EpicError('Each milestone requires non-empty "id" and "title"', 400);
        }
        if (milestoneIds.has(mId)) {
            throw new EpicError(`Duplicate milestone id "${mId}"`, 400);
        }
        milestoneIds.add(mId);

        if (!Array.isArray(m.tasks) || m.tasks.length === 0) {
            throw new EpicError(`Milestone "${mId}" requires at least one task`, 400);
        }

        const tasks: EpicTaskDef[] = [];
        for (const t of m.tasks) {
            const tId = typeof t?.id === 'string' ? t.id.trim() : '';
            const tTitle = typeof t?.title === 'string' ? t.title.trim() : '';
            const tInst = typeof t?.instructions === 'string' ? t.instructions.trim() : '';
            if (!tId || !tTitle || !tInst) {
                throw new EpicError(`Task in milestone "${mId}" requires non-empty id, title, and instructions`, 400);
            }
            if (taskMap.has(tId)) {
                throw new EpicError(`Duplicate task id "${tId}"`, 400);
            }
            const taskDef: EpicTaskDef = {
                id: tId,
                title: tTitle,
                instructions: tInst,
                acceptance: Array.isArray(t.acceptance) ? t.acceptance.map(String) : [],
                deps: Array.isArray(t.deps) ? t.deps.map(String) : [],
                worktree: Boolean(t.worktree),
                maxReworkCycles:
                    typeof t.maxReworkCycles === 'number' && t.maxReworkCycles > 0
                        ? Math.floor(t.maxReworkCycles)
                        : DEFAULT_MAX_REWORK,
            };
            taskMap.set(tId, { task: taskDef, milestoneId: mId });
            tasks.push(taskDef);
        }

        milestones.push({
            id: mId,
            title: mTitle,
            deps: Array.isArray(m.deps) ? m.deps.map(String) : [],
            verifyGates: Array.isArray(m.verifyGates)
                ? m.verifyGates.map(g => ({ name: String(g.name), command: String(g.command) }))
                : [],
            tasks,
        });
    }

    // Validate milestone dependency refs and acyclicity
    const mDepsMap = new Map<string, string[]>();
    for (const m of milestones) {
        for (const dep of m.deps) {
            if (!milestoneIds.has(dep)) {
                throw new EpicError(`Milestone "${m.id}" depends on unknown milestone "${dep}"`, 400);
            }
        }
        mDepsMap.set(m.id, m.deps);
    }
    assertAcyclic(mDepsMap, 'milestone');

    // Validate task dependency refs and acyclicity
    const tDepsMap = new Map<string, string[]>();
    for (const [id, entry] of taskMap) {
        for (const dep of entry.task.deps) {
            if (!taskMap.has(dep)) {
                throw new EpicError(`Task "${id}" depends on unknown task "${dep}"`, 400);
            }
        }
        tDepsMap.set(id, entry.task.deps);
    }
    assertAcyclic(tDepsMap, 'task');

    return { milestones, taskMap };
}

function assertAcyclic(graph: Map<string, string[]>, label: string): void {
    const state = new Map<string, 0 | 1 | 2>();
    const visit = (node: string) => {
        const s = state.get(node) ?? 0;
        if (s === 1) throw new EpicError(`Dependency cycle detected in ${label} graph at "${node}"`, 400);
        if (s === 2) return;
        state.set(node, 1);
        for (const dep of graph.get(node) ?? []) {
            visit(dep);
        }
        state.set(node, 2);
    };
    for (const node of graph.keys()) {
        visit(node);
    }
}

function loadManifestAndState(rootDir: string): { manifest: EpicManifest; state: EpicState } {
    const mPath = manifestPath(rootDir);
    const sPath = statePath(rootDir);
    if (!fs.existsSync(mPath) || !fs.existsSync(sPath)) {
        throw new EpicError('No active epic found in workspace', 404);
    }
    return {
        manifest: readJson<EpicManifest>(mPath),
        state: readJson<EpicState>(sPath),
    };
}

function isTaskSatisfied(status?: EpicTaskStatus): boolean {
    return status === 'done' || status === 'skipped';
}

function isMilestoneDone(m: EpicMilestoneDef, state: EpicState): boolean {
    return m.tasks.every(t => isTaskSatisfied(state.tasks[t.id]?.status));
}

function refreshReadyStatuses(manifest: EpicManifest, state: EpicState): void {
    const mMap = new Map(manifest.milestones.map(m => [m.id, m]));
    for (const m of manifest.milestones) {
        const milestoneDepsMet = m.deps.every(depId => {
            const depM = mMap.get(depId);
            return depM ? isMilestoneDone(depM, state) : true;
        });
        for (const t of m.tasks) {
            const rt = state.tasks[t.id];
            if (!rt) continue;
            if (rt.status === 'pending' || rt.status === 'ready') {
                const taskDepsMet = t.deps.every(depId => isTaskSatisfied(state.tasks[depId]?.status));
                rt.status = milestoneDepsMet && taskDepsMet ? 'ready' : 'pending';
            }
        }
    }
}

function derivePhase(manifest: EpicManifest, state: EpicState): EpicPhase {
    if (state.phase === 'completed') return 'completed';
    if (!manifest.frozenAt) return 'freeze';

    const allTasks = manifest.milestones.flatMap(m => m.tasks.map(t => state.tasks[t.id]));
    const allDone = allTasks.length > 0 && allTasks.every(rt => isTaskSatisfied(rt?.status));
    if (allDone) return 'converge';
    const anyVerifying = allTasks.some(rt => rt?.status === 'verifying');
    const anyInProgress = allTasks.some(rt => rt?.status === 'in_progress');
    if (anyVerifying && !anyInProgress) return 'verify';
    return 'build';
}

function buildSmartStatus(manifest: EpicManifest, state: EpicState, progress: EpicProgress): EpicSmartStatus {
    if (state.phase === 'completed') {
        return {
            kind: 'completed',
            headline: state.convergeSummary || 'All milestones verified and converged',
            detail: `${progress.done}/${progress.total} tasks · ${progress.checksPassed} checks passed`,
        };
    }

    const allTasks = manifest.milestones.flatMap(m => m.tasks.map(t => ({ def: t, rt: state.tasks[t.id] })));

    const escalated = allTasks.find(x => x.rt?.status === 'escalated');
    if (escalated) {
        return {
            kind: 'escalated',
            headline: `Escalated: ${escalated.def.title} (${escalated.rt.reworkCycles}/${escalated.def.maxReworkCycles})`,
            detail: escalated.rt.lastFailure || 'Verification failed max rework cycles',
        };
    }

    const rework = allTasks.find(x => x.rt?.status === 'rework');
    if (rework) {
        return {
            kind: 'rework',
            headline: `Rework ${rework.rt.reworkCycles}/${rework.def.maxReworkCycles}: ${rework.def.title}`,
            detail: rework.rt.lastFailure || 'Verification check failed',
        };
    }

    if (state.paused) {
        return {
            kind: 'paused',
            headline: state.pauseReason || 'Epic paused',
            detail: `${progress.done}/${progress.total} done`,
        };
    }

    if (state.phase === 'freeze') {
        return {
            kind: 'freeze',
            headline: 'Freezing specification & baseline checks',
            detail: `${progress.total} planned tasks across ${manifest.milestones.length} milestones`,
        };
    }

    const verifying = allTasks.find(x => x.rt?.status === 'verifying');
    if (verifying) {
        return {
            kind: 'verifying',
            headline: `Verifying: ${verifying.def.title}`,
            detail: progress.activeWorkers > 0 ? `${progress.activeWorkers} active workers` : undefined,
        };
    }

    const active = allTasks.find(x => x.rt?.status === 'in_progress');
    if (active) {
        const parts: string[] = [];
        if (progress.activeWorkers > 1) parts.push(`${progress.activeWorkers} workers`);
        if (state.lastCheck) {
            parts.push(`Last check: ${state.lastCheck.name} ${state.lastCheck.passed ? 'PASS' : 'FAIL'}`);
        }
        return {
            kind: 'active',
            headline: active.def.title,
            detail: parts.join(' · ') || undefined,
        };
    }

    if (state.phase === 'converge') {
        return {
            kind: 'converge',
            headline: 'Ready to converge & run final baseline checks',
            detail: `${progress.done}/${progress.total} tasks verified`,
        };
    }

    return {
        kind: 'active',
        headline: manifest.title,
        detail: `${progress.done}/${progress.total} done`,
    };
}

function buildSnapshot(rootDir: string, manifest: EpicManifest, state: EpicState): EpicSnapshot {
    refreshReadyStatuses(manifest, state);
    state.phase = derivePhase(manifest, state);

    let done = 0;
    let skipped = 0;
    let total = 0;
    let inProgress = 0;
    let verifying = 0;
    let rework = 0;
    let escalated = 0;
    let checksPassed = 0;
    let checksFailed = 0;

    const milestones: EpicSnapshotMilestone[] = manifest.milestones.map(m => {
        let mDone = 0;
        let mInProgress = 0;
        let mVerifying = 0;
        let mReady = 0;

        const tasks: EpicSnapshotTask[] = m.tasks.map(t => {
            total++;
            const rt = state.tasks[t.id];
            const status: EpicTaskStatus = rt?.status ?? 'pending';
            if (status === 'done') {
                done++;
                mDone++;
            } else if (status === 'skipped') {
                skipped++;
                mDone++;
            } else if (status === 'in_progress') {
                inProgress++;
                mInProgress++;
            } else if (status === 'verifying') {
                verifying++;
                mVerifying++;
            } else if (status === 'rework') {
                rework++;
                mInProgress++;
            } else if (status === 'escalated') {
                escalated++;
            } else if (status === 'ready') {
                mReady++;
            }

            const checks = rt?.lastChecks ?? [];
            for (const c of checks) {
                if (c.passed) checksPassed++;
                else checksFailed++;
            }

            return {
                id: t.id,
                title: t.title,
                status,
                deps: t.deps,
                worktree: t.worktree,
                runs: rt?.runs ?? 0,
                reworkCycles: rt?.reworkCycles ?? 0,
                maxReworkCycles: t.maxReworkCycles,
                priority: rt?.priority ?? 0,
                skipReason: rt?.skipReason,
                workerLabel: rt?.workerLabel,
                lastFailure: rt?.lastFailure,
                lastChecks: checks,
                blockedReason: rt?.blockedReason,
            };
        });

        let mStatus: EpicMilestoneStatus = 'pending';
        if (mDone === tasks.length && tasks.length > 0) mStatus = 'done';
        else if (mVerifying > 0 && mInProgress === 0) mStatus = 'verifying';
        else if (mInProgress > 0 || mDone > 0) mStatus = 'in_progress';
        else if (mReady > 0) mStatus = 'ready';

        return {
            id: m.id,
            title: m.title,
            status: mStatus,
            deps: m.deps,
            done: mDone,
            total: tasks.length,
            tasks,
        };
    });

    const progress: EpicProgress = {
        done,
        skipped,
        total,
        inProgress,
        verifying,
        rework,
        escalated,
        activeWorkers: inProgress + verifying,
        checksPassed,
        checksFailed,
    };

    return {
        exists: true,
        workspacePath: path.resolve(rootDir),
        ownerThreadId: manifest.ownerThreadId,
        id: manifest.id,
        revision: manifest.revision ?? 1,
        title: manifest.title,
        goal: manifest.goal,
        phase: state.phase,
        paused: state.paused,
        pauseReason: state.pauseReason,
        specHash: manifest.specHash,
        nanoRules: manifest.nanoRules,
        steeringNotes: manifest.steeringNotes ?? [],
        amendments: manifest.amendments ?? [],
        milestones,
        progress,
        smartStatus: buildSmartStatus(manifest, state, progress),
        lastCheck: state.lastCheck,
        updatedAt: state.updatedAt,
    };
}

function emptySnapshot(rootDir: string): EpicSnapshot {
    return {
        exists: false,
        workspacePath: path.resolve(rootDir),
        revision: 0,
        phase: 'freeze',
        paused: false,
        nanoRules: [],
        steeringNotes: [],
        amendments: [],
        milestones: [],
        progress: {
            done: 0,
            skipped: 0,
            total: 0,
            inProgress: 0,
            verifying: 0,
            rework: 0,
            escalated: 0,
            activeWorkers: 0,
            checksPassed: 0,
            checksFailed: 0,
        },
        smartStatus: { kind: 'freeze', headline: '' },
    };
}

export function getEpicSnapshot(rootDir: string): EpicSnapshot {
    if (!fs.existsSync(manifestPath(rootDir)) || !fs.existsSync(statePath(rootDir))) {
        return emptySnapshot(rootDir);
    }
    const { manifest, state } = loadManifestAndState(rootDir);
    return buildSnapshot(rootDir, manifest, state);
}

export function getEpicSnapshotForThread(rootDir: string, threadId: string): EpicSnapshot {
    const snap = getEpicSnapshot(rootDir);
    if (!snap.exists) return snap;
    if (snap.ownerThreadId && snap.ownerThreadId !== threadId) {
        return emptySnapshot(rootDir);
    }
    return snap;
}

export function claimEpicOwnership(rootDir: string, threadId?: string): void {
    if (!threadId || !fs.existsSync(manifestPath(rootDir))) return;
    const manifest = readJson<EpicManifest>(manifestPath(rootDir));
    if (!manifest.ownerThreadId) {
        manifest.ownerThreadId = threadId;
        manifest.updatedAt = new Date().toISOString();
        writeJsonAtomic(manifestPath(rootDir), manifest);
    }
}

export function initEpic(
    rootDir: string,
    input: EpicInitInput,
    opts?: { force?: boolean; ownerThreadId?: string }
): EpicSnapshot {
    if (fs.existsSync(manifestPath(rootDir)) && !opts?.force) {
        const existing = readJson<EpicManifest>(manifestPath(rootDir));
        if (existing.frozenAt) {
            throw new EpicError('An epic is already frozen in this workspace; pass force=true or archive it first.', 409);
        }
        throw new EpicError('An epic already exists in this workspace; pass force=true to overwrite.', 409);
    }

    const { milestones, taskMap } = validateAndNormalizeInput(input);
    const now = new Date().toISOString();
    const manifest: EpicManifest = {
        version: 'alma-epic/v1',
        id: `epic-${Date.now().toString(36)}`,
        ownerThreadId: opts?.ownerThreadId,
        revision: 1,
        title: input.title.trim(),
        goal: input.goal.trim(),
        nanoRules: Array.isArray(input.nanoRules) ? input.nanoRules.map(String) : [],
        baselineChecks: Array.isArray(input.baselineChecks)
            ? input.baselineChecks.map(c => ({ name: String(c.name), command: String(c.command) }))
            : [],
        milestones,
        steeringNotes: [],
        amendments: [],
        createdAt: now,
        updatedAt: now,
    };

    const tasks: Record<string, EpicTaskRuntime> = {};
    for (const id of taskMap.keys()) {
        tasks[id] = {
            status: 'pending',
            runs: 0,
            verifyRuns: 0,
            reworkCycles: 0,
            lastChecks: [],
            updatedAt: now,
        };
    }

    const state: EpicState = {
        phase: 'freeze',
        paused: false,
        tasks,
        updatedAt: now,
    };

    refreshReadyStatuses(manifest, state);
    writeJsonAtomic(manifestPath(rootDir), manifest);
    writeJsonAtomic(statePath(rootDir), state);

    return buildSnapshot(rootDir, manifest, state);
}

export function freezeEpic(
    rootDir: string,
    specMarkdown: string,
    opts?: { ownerThreadId?: string }
): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    if (manifest.frozenAt) {
        throw new EpicError('Epic specification is already frozen.', 409);
    }
    const content = typeof specMarkdown === 'string' && specMarkdown.trim() ? specMarkdown : `# ${manifest.title}\n\n${manifest.goal}\n`;
    const now = new Date().toISOString();
    const hash = crypto
        .createHash('sha256')
        .update(content)
        .update('\n---\n')
        .update(JSON.stringify(manifest.milestones))
        .digest('hex');

    fs.mkdirSync(epicDir(rootDir), { recursive: true });
    fs.writeFileSync(specPath(rootDir), content, 'utf8');

    manifest.frozenAt = now;
    manifest.specHash = hash;
    if (opts?.ownerThreadId && !manifest.ownerThreadId) {
        manifest.ownerThreadId = opts.ownerThreadId;
    }
    manifest.updatedAt = now;

    state.phase = 'build';
    state.updatedAt = now;
    refreshReadyStatuses(manifest, state);

    writeJsonAtomic(manifestPath(rootDir), manifest);
    writeJsonAtomic(statePath(rootDir), state);
    return buildSnapshot(rootDir, manifest, state);
}

export function claimEpicTask(
    rootDir: string,
    opts?: { taskId?: string; workerLabel?: string }
): EpicClaimResult {
    const { manifest, state } = loadManifestAndState(rootDir);
    if (state.paused) {
        throw new EpicError(`Epic is paused${state.pauseReason ? `: ${state.pauseReason}` : ''}. Resume before claiming tasks.`, 409);
    }
    if (!manifest.frozenAt) {
        throw new EpicError('Epic specification must be frozen before claiming tasks.', 409);
    }
    refreshReadyStatuses(manifest, state);

    let chosen: { task: EpicTaskDef; milestone: EpicMilestoneDef } | null = null;
    if (opts?.taskId) {
        for (const m of manifest.milestones) {
            const t = m.tasks.find(x => x.id === opts.taskId);
            if (t) {
                const rt = state.tasks[t.id];
                if (!rt || (rt.status !== 'ready' && rt.status !== 'rework' && rt.status !== 'escalated')) {
                    throw new EpicError(`Task "${t.id}" is "${rt?.status ?? 'unknown'}" and cannot be claimed.`, 409);
                }
                chosen = { task: t, milestone: m };
                break;
            }
        }
        if (!chosen) {
            throw new EpicError(`Unknown task "${opts.taskId}"`, 404);
        }
    } else {
        // Rework tasks outrank fresh ready tasks; within each tier, higher priority wins
        for (const priorityTier of ['rework', 'ready'] as const) {
            let best: { task: EpicTaskDef; milestone: EpicMilestoneDef; prio: number } | null = null;
            for (const m of manifest.milestones) {
                for (const t of m.tasks) {
                    const rt = state.tasks[t.id];
                    if (rt?.status === priorityTier) {
                        const prio = rt.priority ?? 0;
                        if (!best || prio > best.prio) {
                            best = { task: t, milestone: m, prio };
                        }
                    }
                }
            }
            if (best) {
                chosen = { task: best.task, milestone: best.milestone };
                break;
            }
        }
        if (!chosen) {
            throw new EpicError('No ready or rework tasks available to claim.', 409);
        }
    }

    const now = new Date().toISOString();
    const rt = state.tasks[chosen.task.id];
    const reworkContext = rt.lastFailure;
    rt.status = 'in_progress';
    rt.workerLabel = opts?.workerLabel || `worker-${chosen.task.id}`;
    rt.claimedAt = now;
    rt.updatedAt = now;
    state.updatedAt = now;

    writeJsonAtomic(statePath(rootDir), state);
    const snapshot = buildSnapshot(rootDir, manifest, state);
    const parallelReadyTaskIds: string[] = [];
    for (const m of manifest.milestones) {
        for (const t of m.tasks) {
            if (t.id !== chosen.task.id && state.tasks[t.id]?.status === 'ready') {
                parallelReadyTaskIds.push(t.id);
            }
        }
    }
    return {
        task: chosen.task,
        milestoneId: chosen.milestone.id,
        milestoneTitle: chosen.milestone.title,
        reworkContext,
        nanoRules: manifest.nanoRules,
        steeringNotes: manifest.steeringNotes ?? [],
        parallelReadyTaskIds,
        specPath: specPath(rootDir),
        snapshot,
    };
}

export function submitEpicTask(rootDir: string, taskId: string, report: string): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    const rt = state.tasks[taskId];
    if (!rt) throw new EpicError(`Unknown task "${taskId}"`, 404);
    if (rt.status !== 'in_progress' && rt.status !== 'rework') {
        throw new EpicError(`Task "${taskId}" is "${rt.status}", expected "in_progress".`, 409);
    }

    const now = new Date().toISOString();
    rt.runs += 1;
    rt.status = 'verifying';
    rt.updatedAt = now;
    state.updatedAt = now;

    const reportsDir = path.join(epicDir(rootDir), 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, `${taskId}.run-${rt.runs}.md`), report || '', 'utf8');

    writeJsonAtomic(statePath(rootDir), state);
    return buildSnapshot(rootDir, manifest, state);
}

export function verifyEpicTask(
    rootDir: string,
    taskId: string,
    checks: EpicCheckResultInput[]
): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    const rt = state.tasks[taskId];
    if (!rt) throw new EpicError(`Unknown task "${taskId}"`, 404);
    if (!Array.isArray(checks) || checks.length === 0) {
        throw new EpicError('Verification requires at least one check result.', 400);
    }

    let taskDef: EpicTaskDef | undefined;
    for (const m of manifest.milestones) {
        const found = m.tasks.find(t => t.id === taskId);
        if (found) {
            taskDef = found;
            break;
        }
    }
    if (!taskDef) throw new EpicError(`Unknown task "${taskId}"`, 404);

    const now = new Date().toISOString();
    const records: EpicCheckRecord[] = checks.map((c, idx) => {
        const name = typeof c?.name === 'string' ? c.name.trim() : '';
        const command = typeof c?.command === 'string' ? c.command.trim() : '';
        const summary = typeof c?.summary === 'string' ? c.summary.trim() : '';
        if (!name) {
            throw new EpicError(`Verification check #${idx + 1} requires a non-empty "name".`, 400);
        }
        if (!command && !summary) {
            throw new EpicError(
                `Verification check "${name}" requires real evidence: provide a "command" or "summary".`,
                400
            );
        }
        return {
            name,
            command: command || undefined,
            passed: Boolean(c.passed),
            exitCode: typeof c.exitCode === 'number' ? c.exitCode : c.passed ? 0 : 1,
            durationMs: typeof c.durationMs === 'number' ? c.durationMs : undefined,
            summary: summary || undefined,
            recordedAt: now,
        };
    });

    rt.verifyRuns += 1;
    rt.lastChecks = records;
    rt.updatedAt = now;

    const verDir = path.join(epicDir(rootDir), 'verifications');
    fs.mkdirSync(verDir, { recursive: true });
    writeJsonAtomic(path.join(verDir, `${taskId}.verify-${rt.verifyRuns}.json`), {
        taskId,
        run: rt.verifyRuns,
        recordedAt: now,
        checks: records,
    });

    const failed = records.filter(c => !c.passed);
    const last = records[records.length - 1];
    state.lastCheck = { ...last, taskId };

    if (failed.length === 0) {
        rt.status = 'done';
        rt.lastFailure = undefined;
        rt.workerLabel = undefined;
    } else {
        rt.reworkCycles += 1;
        rt.lastFailure = failed.map(f => `${f.name}: ${f.summary || `exit ${f.exitCode}`}`).join('; ');
        rt.status = rt.reworkCycles >= taskDef.maxReworkCycles ? 'escalated' : 'rework';
    }

    state.updatedAt = now;
    refreshReadyStatuses(manifest, state);
    state.phase = derivePhase(manifest, state);
    writeJsonAtomic(statePath(rootDir), state);

    return buildSnapshot(rootDir, manifest, state);
}

export function pauseEpic(rootDir: string, reason?: string): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    state.paused = true;
    state.pauseReason = reason?.trim() || undefined;
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath(rootDir), state);
    return buildSnapshot(rootDir, manifest, state);
}

export function resumeEpic(rootDir: string): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    state.paused = false;
    state.pauseReason = undefined;
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath(rootDir), state);
    return buildSnapshot(rootDir, manifest, state);
}

export function convergeEpic(
    rootDir: string,
    baselineResults?: EpicCheckResultInput[],
    summary?: string,
    opts?: { allowEscalated?: boolean }
): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    const incomplete = manifest.milestones.flatMap(m =>
        m.tasks.filter(t => {
            const st = state.tasks[t.id]?.status;
            if (isTaskSatisfied(st)) return false;
            if (st === 'escalated' && opts?.allowEscalated) return false;
            return true;
        })
    );
    if (incomplete.length > 0) {
        throw new EpicError(
            `Cannot converge: ${incomplete.length} task(s) not done (${incomplete.map(t => t.id).join(', ')}).`,
            409
        );
    }

    const now = new Date().toISOString();
    if (Array.isArray(baselineResults) && baselineResults.length > 0) {
        const failed = baselineResults.filter(c => !c.passed);
        if (failed.length > 0) {
            throw new EpicError(
                `Baseline verification failed: ${failed.map(f => f.name).join(', ')}`,
                409
            );
        }
        state.baselineResults = baselineResults.map(c => ({
            ...c,
            passed: true,
            recordedAt: now,
        }));
    }

    state.phase = 'completed';
    state.paused = false;
    state.convergeSummary = summary?.trim() || 'All milestones verified and converged';
    state.updatedAt = now;
    writeJsonAtomic(statePath(rootDir), state);
    return buildSnapshot(rootDir, manifest, state);
}

export function archiveEpic(rootDir: string): { archivedTo: string } {
    const src = epicDir(rootDir);
    if (!fs.existsSync(src)) {
        throw new EpicError('No active epic to archive.', 404);
    }
    const manifest = fs.existsSync(manifestPath(rootDir))
        ? readJson<EpicManifest>(manifestPath(rootDir))
        : null;
    const slug = (manifest?.title || 'epic')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) || 'epic';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dstRoot = path.join(path.resolve(rootDir), ARCHIVE_DIR_REL);
    fs.mkdirSync(dstRoot, { recursive: true });
    const dst = path.join(dstRoot, `${stamp}-${slug}`);
    fs.renameSync(src, dst);
    return { archivedTo: dst };
}

export function deleteEpic(rootDir: string): { deleted: boolean } {
    const src = epicDir(rootDir);
    if (!fs.existsSync(src)) return { deleted: false };
    fs.rmSync(src, { recursive: true, force: true });
    return { deleted: true };
}

function recomputeSpecHash(rootDir: string, manifest: EpicManifest): string {
    const content = fs.existsSync(specPath(rootDir))
        ? fs.readFileSync(specPath(rootDir), 'utf8')
        : `# ${manifest.title}\n\n${manifest.goal}\n`;
    return crypto
        .createHash('sha256')
        .update(content)
        .update('\n---\n')
        .update(JSON.stringify(manifest.milestones))
        .update('\n---\n')
        .update(JSON.stringify(manifest.steeringNotes ?? []))
        .digest('hex');
}

export function steerEpic(rootDir: string, direction: string): EpicSnapshot {
    const text = typeof direction === 'string' ? direction.trim() : '';
    if (!text) {
        throw new EpicError('Steering direction must be a non-empty string.', 400);
    }
    const { manifest, state } = loadManifestAndState(rootDir);
    const now = new Date().toISOString();
    manifest.revision = (manifest.revision ?? 1) + 1;
    manifest.steeringNotes = [...(manifest.steeringNotes ?? []), text];
    const rec: EpicAmendmentRecord = {
        revision: manifest.revision,
        kind: 'steer',
        reason: text,
        summary: `Steered direction (rev #${manifest.revision})`,
        recordedAt: now,
    };
    manifest.amendments = [...(manifest.amendments ?? []), rec];

    // Append auditable steering note to spec-freeze.md if present
    fs.mkdirSync(epicDir(rootDir), { recursive: true });
    const appendix = `\n\n## Revision #${manifest.revision} — Steering (${now})\n\n${text}\n`;
    if (fs.existsSync(specPath(rootDir))) {
        fs.appendFileSync(specPath(rootDir), appendix, 'utf8');
    } else {
        fs.writeFileSync(specPath(rootDir), `# ${manifest.title}\n\n${manifest.goal}${appendix}`, 'utf8');
    }

    manifest.specHash = recomputeSpecHash(rootDir, manifest);
    manifest.updatedAt = now;
    if (state.phase === 'completed') {
        state.phase = 'build';
    }
    state.updatedAt = now;

    writeJsonAtomic(manifestPath(rootDir), manifest);
    writeJsonAtomic(statePath(rootDir), state);
    return buildSnapshot(rootDir, manifest, state);
}

export function amendEpic(rootDir: string, ops: EpicAmendOp[], reason?: string): EpicSnapshot {
    if (!Array.isArray(ops) || ops.length === 0) {
        throw new EpicError('amendEpic requires a non-empty ops array.', 400);
    }
    const { manifest, state } = loadManifestAndState(rootDir);
    const nextManifest: EpicManifest = JSON.parse(JSON.stringify(manifest));
    const nextState: EpicState = JSON.parse(JSON.stringify(state));
    const now = new Date().toISOString();
    const summaries: string[] = [];

    const findTask = (taskId: string) => {
        for (const m of nextManifest.milestones) {
            const t = m.tasks.find(x => x.id === taskId);
            if (t) return { milestone: m, task: t };
        }
        return null;
    };

    let maxPrio = 0;
    for (const rt of Object.values(nextState.tasks)) {
        if ((rt.priority ?? 0) > maxPrio) maxPrio = rt.priority ?? 0;
    }

    for (const op of ops) {
        switch (op.op) {
            case 'add_milestone': {
                const mIn = op.milestone;
                const mId = typeof mIn?.id === 'string' ? mIn.id.trim() : '';
                const mTitle = typeof mIn?.title === 'string' ? mIn.title.trim() : '';
                if (!mId || !mTitle || !Array.isArray(mIn.tasks) || mIn.tasks.length === 0) {
                    throw new EpicError('add_milestone requires id, title, and non-empty tasks.', 400);
                }
                if (nextManifest.milestones.some(m => m.id === mId)) {
                    throw new EpicError(`Duplicate milestone id "${mId}"`, 400);
                }
                const newTasks: EpicTaskDef[] = mIn.tasks.map(t => ({
                    id: String(t.id).trim(),
                    title: String(t.title).trim(),
                    instructions: String(t.instructions).trim(),
                    acceptance: Array.isArray(t.acceptance) ? t.acceptance.map(String) : [],
                    deps: Array.isArray(t.deps) ? t.deps.map(String) : [],
                    worktree: Boolean(t.worktree),
                    maxReworkCycles:
                        typeof t.maxReworkCycles === 'number' && t.maxReworkCycles > 0
                            ? Math.floor(t.maxReworkCycles)
                            : DEFAULT_MAX_REWORK,
                }));
                for (const t of newTasks) {
                    if (nextState.tasks[t.id]) {
                        throw new EpicError(`Duplicate task id "${t.id}"`, 400);
                    }
                    nextState.tasks[t.id] = {
                        status: 'pending',
                        runs: 0,
                        verifyRuns: 0,
                        reworkCycles: 0,
                        lastChecks: [],
                        updatedAt: now,
                    };
                }
                nextManifest.milestones.push({
                    id: mId,
                    title: mTitle,
                    deps: Array.isArray(mIn.deps) ? mIn.deps.map(String) : [],
                    verifyGates: Array.isArray(mIn.verifyGates)
                        ? mIn.verifyGates.map(g => ({ name: String(g.name), command: String(g.command) }))
                        : [],
                    tasks: newTasks,
                });
                summaries.push(`+milestone ${mId}`);
                break;
            }
            case 'add_task': {
                const ms = nextManifest.milestones.find(m => m.id === op.milestoneId);
                if (!ms) throw new EpicError(`Unknown milestone "${op.milestoneId}"`, 404);
                const t = op.task;
                const tId = typeof t?.id === 'string' ? t.id.trim() : '';
                const tTitle = typeof t?.title === 'string' ? t.title.trim() : '';
                const tInst = typeof t?.instructions === 'string' ? t.instructions.trim() : '';
                if (!tId || !tTitle || !tInst) {
                    throw new EpicError('add_task requires non-empty id, title, and instructions.', 400);
                }
                if (nextState.tasks[tId]) {
                    throw new EpicError(`Duplicate task id "${tId}"`, 400);
                }
                ms.tasks.push({
                    id: tId,
                    title: tTitle,
                    instructions: tInst,
                    acceptance: Array.isArray(t.acceptance) ? t.acceptance.map(String) : [],
                    deps: Array.isArray(t.deps) ? t.deps.map(String) : [],
                    worktree: Boolean(t.worktree),
                    maxReworkCycles:
                        typeof t.maxReworkCycles === 'number' && t.maxReworkCycles > 0
                            ? Math.floor(t.maxReworkCycles)
                            : DEFAULT_MAX_REWORK,
                });
                nextState.tasks[tId] = {
                    status: 'pending',
                    runs: 0,
                    verifyRuns: 0,
                    reworkCycles: 0,
                    lastChecks: [],
                    updatedAt: now,
                };
                summaries.push(`+task ${tId}`);
                break;
            }
            case 'update_task': {
                const found = findTask(op.taskId);
                if (!found) throw new EpicError(`Unknown task "${op.taskId}"`, 404);
                if (typeof op.title === 'string' && op.title.trim()) found.task.title = op.title.trim();
                if (typeof op.instructions === 'string' && op.instructions.trim()) {
                    found.task.instructions = op.instructions.trim();
                }
                if (Array.isArray(op.acceptance)) found.task.acceptance = op.acceptance.map(String);
                if (Array.isArray(op.deps)) found.task.deps = op.deps.map(String);
                if (typeof op.worktree === 'boolean') found.task.worktree = op.worktree;
                if (typeof op.maxReworkCycles === 'number' && op.maxReworkCycles > 0) {
                    found.task.maxReworkCycles = Math.floor(op.maxReworkCycles);
                }
                summaries.push(`~task ${op.taskId}`);
                break;
            }
            case 'skip_task': {
                const rt = nextState.tasks[op.taskId];
                if (!rt) throw new EpicError(`Unknown task "${op.taskId}"`, 404);
                rt.status = 'skipped';
                rt.skipReason = op.reason?.trim() || 'Skipped by user';
                rt.workerLabel = undefined;
                rt.updatedAt = now;
                summaries.push(`skip ${op.taskId}`);
                break;
            }
            case 'reopen_task': {
                const rt = nextState.tasks[op.taskId];
                if (!rt) throw new EpicError(`Unknown task "${op.taskId}"`, 404);
                rt.status = 'pending';
                rt.skipReason = undefined;
                rt.blockedReason = undefined;
                rt.reworkCycles = 0;
                rt.lastFailure = undefined;
                rt.workerLabel = undefined;
                rt.updatedAt = now;
                if (nextState.phase === 'completed') {
                    nextState.phase = 'build';
                }
                summaries.push(`reopen ${op.taskId}`);
                break;
            }
            case 'prioritize_task': {
                const rt = nextState.tasks[op.taskId];
                if (!rt) throw new EpicError(`Unknown task "${op.taskId}"`, 404);
                maxPrio += 1;
                rt.priority = typeof op.priority === 'number' ? op.priority : maxPrio;
                rt.updatedAt = now;
                summaries.push(`prio ${op.taskId}`);
                break;
            }
            default:
                throw new EpicError(`Unsupported amend op`, 400);
        }
    }

    // Re-validate full milestone & task DAG before committing
    validateAndNormalizeInput({
        title: nextManifest.title,
        goal: nextManifest.goal,
        nanoRules: nextManifest.nanoRules,
        baselineChecks: nextManifest.baselineChecks,
        milestones: nextManifest.milestones,
    });

    nextManifest.revision = (nextManifest.revision ?? 1) + 1;
    const summaryText = summaries.join(', ');
    nextManifest.amendments = [
        ...(nextManifest.amendments ?? []),
        {
            revision: nextManifest.revision,
            kind: 'amend',
            reason: reason?.trim() || summaryText,
            summary: summaryText,
            recordedAt: now,
        },
    ];
    nextManifest.specHash = recomputeSpecHash(rootDir, nextManifest);
    nextManifest.updatedAt = now;

    refreshReadyStatuses(nextManifest, nextState);
    if (nextState.phase !== 'freeze') {
        nextState.phase = derivePhase(nextManifest, nextState);
    }
    nextState.updatedAt = now;

    writeJsonAtomic(manifestPath(rootDir), nextManifest);
    writeJsonAtomic(statePath(rootDir), nextState);
    return buildSnapshot(rootDir, nextManifest, nextState);
}
