import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { activeWorkers, assignmentBrief, claimableTasks, planWave, workerCount } from './scheduler';
import { excluded, inventory } from './candidates';
import type {
    EpicAssignment,
    EpicAmendOp,
    EpicAutomation,
    EpicControl,
    EpicObjective,
    EpicAmendmentRecord,
    EpicCheckDef,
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

export function writeJsonAtomic(filePath: string, data: unknown): void {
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
    for (;;) {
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

function normalizeWrites(writes?: string[]): string[] | undefined {
    if (writes === undefined) return undefined;
    if (!Array.isArray(writes)) throw new EpicError('writes must be an array of workspace-relative paths');
    return writes.map(file => {
        if (typeof file !== 'string' || !file.trim() || /[?*[\]]/.test(file)) throw new EpicError('Expected literal paths in writes');
        const rel = path.posix.normalize(file.trim().replace(/\\/g, '/')).replace(/\/$/, '');
        if (rel.split('/').some(p => excluded.has(p.toLowerCase()) || /[:\0]/.test(p))) throw new EpicError('Protected write path');
        if (!rel || /^(\/|[a-z]:|\.\.(\/|$))/i.test(rel)) throw new EpicError('writes must stay in the workspace');
        return rel;
    });
}

function validateChecks(defs: { name: string; command?: string }[] = []): EpicCheckDef[] {
    if (!Array.isArray(defs)) throw new EpicError('Expected an array of checks');
    const names = new Set<string>();
    return defs.map(c => {
        if (typeof c?.name !== 'string' || !c.name.trim() || typeof c.command !== 'string' || !c.command.trim()) {
            throw new EpicError('Each check needs a name and command');
        }
        const name = c.name.trim();
        if (names.has(name)) throw new EpicError('Duplicate check: ' + name);
        names.add(name);
        return { name, command: c.command.trim() };
    });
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
            if (/[/\\\0]/.test(tId) || Object.prototype.hasOwnProperty.call(Object.prototype, tId)) throw new EpicError('Invalid task id');
            if (taskMap.has(tId)) {
                throw new EpicError(`Duplicate task id "${tId}"`, 400);
            }
            const taskDef: EpicTaskDef = {
                id: tId,
                title: tTitle,
                instructions: tInst,
                acceptance: Array.isArray(t.acceptance) ? t.acceptance.map(String) : [],
                deps: Array.isArray(t.deps) ? t.deps.map(String) : [],
                writes: normalizeWrites(t.writes),
                worktree: Boolean(t.worktree),
                maxReworkCycles: typeof t.maxReworkCycles === 'number' && t.maxReworkCycles > 0 ? Math.floor(t.maxReworkCycles) : DEFAULT_MAX_REWORK,
            };
            taskMap.set(tId, { task: taskDef, milestoneId: mId });
            tasks.push(taskDef);
        }

        milestones.push({
            id: mId,
            title: mTitle,
            deps: Array.isArray(m.deps) ? m.deps.map(String) : [],
            verifyGates: validateChecks(m.verifyGates),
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
    for (const [id, entry] of taskMap) {
        for (const dep of entry.task.deps) {
            if (!taskMap.has(dep)) {
                throw new EpicError(`Task "${id}" depends on unknown task "${dep}"`, 400);
            }
        }
    }
    // A milestone is a barrier for every task in its successors. Check mixed cycles too.
    const graph = new Map<string, string[]>();
    for (const m of milestones) {
        graph.set(
            'milestone:' + m.id,
            m.tasks.map(t => 'task:' + t.id)
        );
        for (const t of m.tasks) {
            graph.set('task:' + t.id, [...t.deps.map(id => 'task:' + id), ...m.deps.map(id => 'milestone:' + id)]);
        }
    }
    assertAcyclic(graph, 'task');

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

    if (state.paused) return { kind: 'paused', headline: state.pauseReason || 'Epic paused' };
    if (manifest.automation && state.phase === 'freeze') return { kind: 'freeze', headline: 'Defining measurable targets and planning dependencies' };
    if (manifest.automation && state.phase === 'converge') return { kind: 'converge', headline: 'Measuring the integrated result against frozen targets' };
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
            headline: `Rework ${rework.rt.reworkCycles}/${manifest.automation ? '∞' : rework.def.maxReworkCycles}: ${rework.def.title}`,
            detail: rework.rt.lastFailure || 'Verification check failed',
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
                writes: t.writes,
                assignment: rt?.assignment,
                worktree: t.worktree,
                runs: rt?.runs ?? 0,
                reworkCycles: rt?.reworkCycles ?? 0,
                maxReworkCycles: manifest.automation ? 0 : t.maxReworkCycles,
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
            verifyGates: m.verifyGates,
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
        activeWorkers: Object.values(state.tasks).reduce((n, rt) => n + activeWorkers(rt), 0) + (state.control ? 1 : 0),
        checksPassed,
        checksFailed,
    };

    return {
        exists: true,
        automation: manifest.automation,
        control: state.control,
        retry: state.retry,
        evaluations: state.evaluations,
        baselineResults: state.baselineResults,
        workspacePath: path.resolve(rootDir),
        ownerThreadId: manifest.ownerThreadId,
        id: manifest.id,
        revision: manifest.revision ?? 1,
        title: manifest.title,
        goal: manifest.goal,
        baselineChecks: manifest.baselineChecks,
        phase: state.phase,
        paused: state.paused,
        pauseReason: state.pauseReason,
        specHash: manifest.specHash,
        nanoRules: manifest.nanoRules,
        steeringNotes: manifest.steeringNotes ?? [],
        amendments: manifest.amendments ?? [],
        milestones,
        progress,
        nextWave: planWave(manifest, state).map(job => ({ taskId: job.task.id, role: job.role })),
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
    if (manifest.ownerThreadId && manifest.ownerThreadId !== threadId) {
        throw new EpicError('This epic belongs to another thread.', 409);
    }
    if (!manifest.ownerThreadId) {
        manifest.ownerThreadId = threadId;
        manifest.updatedAt = new Date().toISOString();
        writeJsonAtomic(manifestPath(rootDir), manifest);
    }
}

export function beginEpic(root: string, owner: string, requestId: string, prompt: string): EpicSnapshot {
    const existing = getEpicSnapshot(root);
    if (existing.exists) {
        if (existing.ownerThreadId !== owner) throw new EpicError('Workspace already has another Epic owner.', 409);
        if (existing.phase !== 'completed' || existing.automation?.requestId === requestId) return existing;
        archiveEpic(root);
    }
    const now = new Date().toISOString();
    const automation: EpicAutomation = { requestId, prompt, objectives: [] };
    const manifest: EpicManifest = {
        version: 'alma-epic/v1',
        id: crypto.randomUUID(),
        ownerThreadId: owner,
        revision: 1,
        title: prompt.slice(0, 100),
        goal: prompt,
        automation,
        milestones: [],
        nanoRules: [],
        baselineChecks: [],
        steeringNotes: [],
        amendments: [],
        createdAt: now,
        updatedAt: now,
    };
    const state: EpicState = { phase: 'freeze', paused: false, tasks: {}, updatedAt: now };
    writeJsonAtomic(manifestPath(root), manifest);
    writeJsonAtomic(statePath(root), state);
    return buildSnapshot(root, manifest, state);
}

export function recordEpicRetry(root: string, message?: string): void {
    const { state } = loadManifestAndState(root);
    if (!message && !state.retry) return;
    state.retry = message ? { reason: message.slice(0, 480), count: (state.retry?.count ?? 0) + 1 } : undefined;
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath(root), state);
}

export function setEpicControl(root: string, control?: EpicControl): void {
    const { state } = loadManifestAndState(root);
    state.control = control;
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath(root), state);
}

export function acceptEpicPlan(root: string, plan: EpicInitInput & { objectives: EpicObjective[] }): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(root);
    if (!manifest.automation || state.paused || manifest.frozenAt) throw new EpicError('No pending plan');
    const { milestones, taskMap } = validateAndNormalizeInput(plan);
    if (!Array.isArray(plan.objectives) || !plan.objectives.length) throw new EpicError('Define measurable objectives');
    const checks = validateChecks(plan.objectives);
    const objectives = plan.objectives.map((o, i) => {
        if (!taskMap.has(o.taskId) || !Number.isFinite(o.target) || !['>=', '<=', '='].includes(o.operator) || typeof o.unit !== 'string' || !o.unit.trim()) {
            throw new EpicError('Invalid objective: ' + o.name);
        }
        return { ...checks[i], taskId: o.taskId, operator: o.operator, target: o.target, unit: o.unit.trim() };
    });
    for (const { task } of taskMap.values()) {
        if (task.writes?.includes('.')) throw new EpicError('Use literal file or directory paths, not .');
        if (task.worktree || !task.acceptance.some(x => x.trim())) throw new EpicError('Expected automatic task with acceptance: ' + task.id);
        state.tasks[task.id] = { status: 'pending', runs: 0, verifyRuns: 0, reworkCycles: 0, lastChecks: [] };
    }
    manifest.title = plan.title.trim();
    manifest.goal = plan.goal.trim();
    manifest.automation.objectives = objectives;
    manifest.milestones = milestones;
    manifest.baselineChecks = checks;
    manifest.nanoRules = Array.isArray(plan.nanoRules) ? plan.nanoRules.map(String) : [];
    state.control = undefined;
    writeJsonAtomic(manifestPath(root), manifest);
    writeJsonAtomic(statePath(root), state);
    return freezeEpic(root, [manifest.automation.prompt, manifest.goal, JSON.stringify(objectives, null, 2)].join('\n\n'));
}

export function initEpic(rootDir: string, input: EpicInitInput, opts?: { force?: boolean; ownerThreadId?: string }): EpicSnapshot {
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
        baselineChecks: validateChecks(input.baselineChecks),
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

export function freezeEpic(rootDir: string, specMarkdown: string, opts?: { ownerThreadId?: string }): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    if (state.paused) throw new EpicError('Epic is paused.', 409);
    if (manifest.frozenAt) {
        throw new EpicError('Epic specification is already frozen.', 409);
    }
    const content = typeof specMarkdown === 'string' && specMarkdown.trim() ? specMarkdown : `# ${manifest.title}\n\n${manifest.goal}\n`;
    const now = new Date().toISOString();

    fs.mkdirSync(epicDir(rootDir), { recursive: true });
    fs.writeFileSync(specPath(rootDir), content, 'utf8');

    manifest.frozenAt = now;
    manifest.specHash = recomputeSpecHash(rootDir, manifest);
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

function requireActive(rootDir: string, manifest: EpicManifest, state: EpicState): void {
    if (state.paused) throw new EpicError('Epic is paused. Resume first.', 409);
    if (!manifest.frozenAt) throw new EpicError('Epic specification must be frozen first.', 409);
    if (state.phase === 'completed') throw new EpicError('Epic already completed.', 409);
    if (!fs.existsSync(specPath(rootDir)) || !matchesSpec(rootDir, manifest)) {
        throw new EpicError('Frozen specification changed. Restore it or record a deliberate amendment.', 409);
    }
}

export type EpicSpawn = (request: {
    lead: string;
    title: string;
    brief: string;
    agent: 'alma';
    isolated: boolean;
    folder?: string;
}) => Promise<{ ref: string; n: number }>;

// Reserve synchronously before crossing the Lead boundary. Reload after each await:
// a pause, amendment or a sibling submission may have landed during startup.
export async function dispatchEpic(rootDir: string, owner: string, spawn: EpicSpawn, limit = 3, registry?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 3) throw new EpicError('limit must be 1, 2 or 3');
    const { manifest: initial } = loadManifestAndState(rootDir);
    if (!owner || initial.ownerThreadId !== owner) throw new EpicError('Dispatch requires the owning thread.', 409);
    const started: Array<{ taskId: string; role: string; attempt: string; ref: string; n: number }> = [];
    const errors: string[] = [];
    for (let i = 0; i < limit; i++) {
        const { manifest, state } = loadManifestAndState(rootDir);
        if (manifest.id !== initial.id || manifest.revision !== initial.revision || (i > 0 && state.paused)) break;
        requireActive(rootDir, manifest, state);
        refreshReadyStatuses(manifest, state);
        const [job] = planWave(manifest, state, limit);
        if (!job) break;
        const { task, role } = job;
        const rt = state.tasks[task.id];
        const attempt = crypto.randomUUID();
        const brief = assignmentBrief(manifest, task, rt, specPath(rootDir), path.resolve(rootDir));
        const previous = { ...rt };
        const contest = registry && manifest.automation && role === 'builder' && task.writes?.length && !task.writes.includes('.');
        if (contest && Object.values(state.tasks).reduce((n, t) => n + workerCount(t), 0) + 2 > limit) break;
        rt.assignment = { attempt, role, revision: manifest.revision };
        if (contest) rt.assignment.trial = { stage: 'building', votes: [] };
        rt.workerLabel = role + '-' + task.id;
        rt.updatedAt = state.updatedAt = new Date().toISOString();
        if (role === 'builder') {
            rt.status = 'in_progress';
            rt.claimedAt = rt.updatedAt;
            rt.reportHash = undefined;
        }
        writeJsonAtomic(statePath(rootDir), state);
        let child: { ref: string; n: number } | undefined;
        try {
            if (contest) break; // The runner launches both copies from this durable reservation.
            child = await spawn({ lead: 'alma:' + owner, title: role + ': ' + task.title, brief, agent: 'alma', isolated: role === 'reviewer' });
        } catch (error) {
            errors.push(task.id + ': ' + String(error));
        }
        if (child) started.push({ taskId: task.id, role, attempt, ref: child.ref, n: child.n });
        if (!fs.existsSync(statePath(rootDir))) {
            errors.push(task.id + ': Epic archived during startup. Check lead status.');
            break;
        }
        const current = loadManifestAndState(rootDir);
        const live = current.state.tasks[task.id];
        if (live?.assignment?.attempt !== attempt) {
            errors.push(task.id + ': assignment superseded during startup. Check lead status before redispatch.');
            break;
        }
        if (child) {
            live.assignment = { ...live.assignment, ref: child.ref, n: child.n };
            live.workerLabel = role + ' #' + child.n;
        } else {
            current.state.tasks[task.id] = { ...previous, priority: live.priority };
        }
        current.state.updatedAt = new Date().toISOString();
        writeJsonAtomic(statePath(rootDir), current.state);
        if (!child) break;
    }
    return { started, errors, snapshot: getEpicSnapshotForThread(rootDir, owner) };
}

export function claimEpicTask(rootDir: string, opts?: { taskId?: string; workerLabel?: string }): EpicClaimResult {
    const { manifest, state } = loadManifestAndState(rootDir);
    requireActive(rootDir, manifest, state);
    refreshReadyStatuses(manifest, state);

    const available = claimableTasks(manifest, state, true);
    const task = opts?.taskId ? available.find(t => t.id === opts.taskId) : available[0];
    if (opts?.taskId && !state.tasks[opts.taskId]) throw new EpicError('Unknown task ' + opts.taskId, 404);
    // Explicit manual intervention can retry an escalated task. Automatic waves cannot.
    const escalated =
        opts?.taskId && state.tasks[opts.taskId]?.status === 'escalated'
            ? manifest.milestones.flatMap(m => m.tasks).find(t => t.id === opts.taskId)
            : undefined;
    const chosen = task ?? escalated;
    if (!chosen) throw new EpicError('No matching task ready to claim or write scope is busy.', 409);
    const milestone = manifest.milestones.find(m => m.tasks.includes(chosen))!;

    const now = new Date().toISOString();
    const rt = state.tasks[chosen.id];
    const reworkContext = rt.lastFailure;
    rt.assignment = undefined;
    rt.reportHash = undefined;
    rt.status = 'in_progress';
    rt.workerLabel = opts?.workerLabel || `worker-${chosen.id}`;
    rt.claimedAt = now;
    rt.updatedAt = now;
    state.updatedAt = now;

    writeJsonAtomic(statePath(rootDir), state);
    const snapshot = buildSnapshot(rootDir, manifest, state);
    const parallelReadyTaskIds = claimableTasks(manifest, state, true).map(t => t.id);
    return {
        task: chosen,
        milestoneId: milestone.id,
        milestoneTitle: milestone.title,
        reworkContext,
        nanoRules: manifest.nanoRules,
        steeringNotes: manifest.steeringNotes ?? [],
        parallelReadyTaskIds,
        specPath: specPath(rootDir),
        snapshot,
    };
}

function checkAttempt(rt: EpicTaskRuntime, attempt: string | undefined, role: 'builder' | 'reviewer'): void {
    const current = rt.assignment;
    if (current?.attempt !== attempt || (current && (!current.ref || current.role !== role))) {
        throw new EpicError('Expected the current ' + role + ' --attempt from epic status.', 409);
    }
}

export function trialBrief(root: string, id: string, folder: string) {
    const { manifest, state } = loadManifestAndState(root);
    const task = manifest.milestones.flatMap(m => m.tasks).find(t => t.id === id)!;
    return assignmentBrief(manifest, task, state.tasks[id], specPath(root), folder);
}

export function saveTrial(root: string, taskId: string, assignment: EpicAssignment, label: string) {
    const { state } = loadManifestAndState(root);
    const task = state.tasks[taskId];
    if (task?.assignment?.attempt !== assignment.attempt) throw new EpicError('Superseded trial', 409);
    task.assignment = assignment;
    task.workerLabel = label;
    task.updatedAt = state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath(root), state);
}

function fileEvidence(rootDir: string, task: EpicTaskDef): Record<string, string> {
    const root = fs.realpathSync(rootDir);
    const files: Record<string, string> = Object.create(null);
    for (const rel of task.writes ?? []) {
        const file = path.resolve(root, rel);
        if (!fs.existsSync(file)) {
            files[rel] = 'absent';
            continue;
        }
        const target = fs.realpathSync(file);
        if (target !== root && !target.startsWith(root + path.sep)) throw new EpicError('Write target outside workspace: ' + rel);
        if (fs.statSync(target).isDirectory()) {
            files[rel] = crypto
                .createHash('sha256')
                .update(JSON.stringify(inventory(root, [rel])))
                .digest('hex');
            continue;
        }
        if (!fs.statSync(target).isFile()) continue;
        const hash = crypto.createHash('sha256');
        const chunk = Buffer.allocUnsafe(64 * 1024);
        const fd = fs.openSync(target, 'r');
        try {
            for (let n = fs.readSync(fd, chunk); n > 0; n = fs.readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
        } finally {
            fs.closeSync(fd);
        }
        files[rel] = hash.digest('hex');
    }
    return files;
}

export function submitEpicTask(rootDir: string, taskId: string, report: string, attempt?: string): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    requireActive(rootDir, manifest, state);
    const rt = state.tasks[taskId];
    if (!rt) throw new EpicError(`Unknown task "${taskId}"`, 404);
    if (!report?.trim()) throw new EpicError('A non-empty report is required.');
    checkAttempt(rt, attempt, 'builder');
    if (rt.status !== 'in_progress') {
        throw new EpicError(`Task "${taskId}" is "${rt.status}", expected "in_progress".`, 409);
    }

    const now = new Date().toISOString();
    const task = manifest.milestones.flatMap(m => m.tasks).find(t => t.id === taskId);
    if (!task) throw new EpicError('Unknown task', 404);
    rt.files = fileEvidence(rootDir, task);
    rt.builder = rt.assignment;
    if (rt.assignment?.trial?.winner === 'B') rt.builder = { ...rt.assignment, ...rt.assignment.trial.sibling };
    rt.reportHash = crypto.createHash('sha256').update(report).digest('hex');
    rt.runs += 1;
    rt.status = 'verifying';
    if (rt.assignment) rt.workerLabel = undefined;
    rt.updatedAt = now;
    state.updatedAt = now;

    const reportsDir = path.join(epicDir(rootDir), 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, `${taskId}.run-${rt.runs}.md`), report || '', 'utf8');

    writeJsonAtomic(statePath(rootDir), state);
    return buildSnapshot(rootDir, manifest, state);
}

function evidence(checks: EpicCheckResultInput[], recordedAt: string): EpicCheckRecord[] {
    const defs = validateChecks(checks);
    return checks.map((c, i) => {
        if (typeof c.passed !== 'boolean' || !Number.isInteger(c.exitCode) || (c.passed && c.exitCode !== 0)) {
            throw new EpicError('Check ' + c.name + ' requires consistent passed and exitCode values');
        }
        if (c.durationMs !== undefined && (!Number.isFinite(c.durationMs) || c.durationMs < 0)) {
            throw new EpicError('Invalid check duration');
        }
        return {
            ...defs[i],
            value: c.value,
            passed: c.passed,
            exitCode: c.exitCode,
            durationMs: c.durationMs,
            summary: typeof c.summary === 'string' ? c.summary.trim() : undefined,
            recordedAt,
        };
    });
}

function requireGates(gates: EpicCheckDef[], records: EpicCheckRecord[]): void {
    if (records.some(c => !c.passed)) return;
    for (const gate of gates) {
        if (!records.some(c => c.name === gate.name && c.command === gate.command)) {
            throw new EpicError('Missing required check: ' + gate.name + ' (' + gate.command + ')', 409);
        }
    }
}

export function verifyEpicTask(rootDir: string, taskId: string, checks: EpicCheckResultInput[], attempt?: string): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    requireActive(rootDir, manifest, state);
    const rt = state.tasks[taskId];
    if (!rt) throw new EpicError(`Unknown task "${taskId}"`, 404);
    if (!Array.isArray(checks) || checks.length === 0) {
        throw new EpicError('Verification requires at least one check result.', 400);
    }

    const milestone = manifest.milestones.find(m => m.tasks.some(t => t.id === taskId));
    const taskDef = milestone?.tasks.find(t => t.id === taskId);
    if (!milestone || !taskDef) throw new EpicError('Unknown task', 404);
    const now = new Date().toISOString();
    if (rt.status !== 'verifying') throw new EpicError('Submit a claimed task before verification.', 409);
    checkAttempt(rt, attempt, 'reviewer');
    const report = path.join(epicDir(rootDir), 'reports', taskId + '.run-' + rt.runs + '.md');
    if (rt.reportHash && (!fs.existsSync(report) || crypto.createHash('sha256').update(fs.readFileSync(report)).digest('hex') !== rt.reportHash)) {
        throw new EpicError('Submitted report changed. Reopen and submit again.', 409);
    }
    if (rt.files && JSON.stringify(fileEvidence(rootDir, taskDef)) !== JSON.stringify(rt.files)) {
        throw new EpicError('Submitted files changed. Reopen and submit again.', 409);
    }
    const records = evidence(checks, now);
    if (milestone.tasks.every(t => t.id === taskId || isTaskSatisfied(state.tasks[t.id].status))) {
        requireGates(milestone.verifyGates, records);
    }

    rt.verifyRuns += 1;
    rt.lastChecks = records;
    rt.updatedAt = now;

    const verDir = path.join(epicDir(rootDir), 'verifications');
    fs.mkdirSync(verDir, { recursive: true });
    writeJsonAtomic(path.join(verDir, `${taskId}.verify-${rt.verifyRuns}.json`), {
        taskId,
        run: rt.verifyRuns,
        reportRun: rt.runs,
        reportHash: rt.reportHash,
        files: rt.files,
        builder: rt.builder,
        assignment: rt.assignment,
        recordedAt: now,
        checks: records,
    });

    rt.assignment = undefined;
    rt.workerLabel = undefined;
    const failed = records.filter(c => !c.passed);
    const last = failed[0] ?? records[records.length - 1];
    state.lastCheck = { ...last, taskId };

    if (failed.length === 0) {
        rt.status = 'done';
        rt.lastFailure = undefined;
    } else {
        rt.reworkCycles += 1;
        rt.lastFailure = failed.map(f => `${f.name}: ${f.summary || `exit ${f.exitCode}`}`).join('; ');
        rt.status = !manifest.automation && rt.reworkCycles >= taskDef.maxReworkCycles ? 'escalated' : 'rework';
    }

    state.updatedAt = now;
    refreshReadyStatuses(manifest, state);
    state.phase = derivePhase(manifest, state);
    writeJsonAtomic(statePath(rootDir), state);

    return buildSnapshot(rootDir, manifest, state);
}

export function resetFailedAssignment(root: string, taskId: string, attempt: string, reason: string): void {
    const { state } = loadManifestAndState(root);
    const task = state.tasks[taskId];
    if (task?.assignment?.attempt !== attempt) return;
    if (task.assignment.role === 'reviewer' && task.builder && !/changed|revision/i.test(reason)) {
        task.assignment = task.builder;
    } else {
        task.status = 'rework';
        task.reworkCycles++;
        task.assignment = undefined;
    }
    task.workerLabel = undefined;
    task.lastFailure = reason;
    task.updatedAt = state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath(root), state);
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

export function convergeEpic(rootDir: string, baselineResults?: EpicCheckResultInput[], summary?: string, opts?: { allowEscalated?: boolean }): EpicSnapshot {
    const { manifest, state } = loadManifestAndState(rootDir);
    requireActive(rootDir, manifest, state);
    const incomplete = manifest.milestones.flatMap(m =>
        m.tasks.filter(t => {
            const st = state.tasks[t.id]?.status;
            if (isTaskSatisfied(st)) return false;
            if (st === 'escalated' && opts?.allowEscalated) return false;
            return true;
        })
    );
    if (incomplete.length > 0) {
        throw new EpicError(`Cannot converge: ${incomplete.length} task(s) not done (${incomplete.map(t => t.id).join(', ')}).`, 409);
    }

    const now = new Date().toISOString();
    const records = evidence(baselineResults ?? [], now);
    if (manifest.automation) {
        const objectives = manifest.automation.objectives;
        if (!objectives.length || records.length !== objectives.length) throw new EpicError('Expected exactly one result per objective');
        const repairs = new Map<string, string[]>();
        for (const objective of objectives) {
            const record = records.find(c => c.name === objective.name && c.command === objective.command);
            const value = record?.value;
            if (!record?.summary || typeof value !== 'number' || !Number.isFinite(value)) throw new EpicError('Missing measurement: ' + objective.name);
            const { target, operator } = objective;
            const met = operator === '>=' ? value >= target : operator === '<=' ? value <= target : value === target;
            if (!met || !record.passed) {
                record.passed = false;
                const findings = repairs.get(objective.taskId) ?? [];
                findings.push(objective.name + ': ' + value + ' vs ' + operator + target + ' ' + objective.unit + '. ' + record.summary);
                repairs.set(objective.taskId, findings);
            }
        }
        state.evaluations = (state.evaluations ?? 0) + 1;
        writeJsonAtomic(path.join(epicDir(rootDir), 'evaluations', state.evaluations + '.json'), {
            specHash: manifest.specHash,
            reviewer: state.control,
            records,
            recordedAt: now,
        });
        state.control = undefined;
        state.baselineResults = records;
        if (repairs.size) {
            const dirty = new Set(repairs.keys());
            let count: number;
            do {
                count = dirty.size;
                for (const m of manifest.milestones) {
                    const depends = m.deps.some(id => manifest.milestones.find(x => x.id === id)?.tasks.some(t => dirty.has(t.id)));
                    for (const t of m.tasks) if (depends || t.deps.some(id => dirty.has(id))) dirty.add(t.id);
                }
            } while (dirty.size !== count);
            for (const id of dirty) {
                const rt = state.tasks[id];
                rt.status = 'pending';
                rt.lastChecks = [];
                rt.lastFailure = repairs.get(id)?.join('; ') ?? 'Reintegrate repaired prerequisites';
                rt.reworkCycles++;
                rt.updatedAt = now;
            }
            refreshReadyStatuses(manifest, state);
            for (const id of dirty) if (state.tasks[id].status === 'ready') state.tasks[id].status = 'rework';
            state.phase = 'build';
            state.updatedAt = now;
            writeJsonAtomic(statePath(rootDir), state);
            return buildSnapshot(rootDir, manifest, state);
        }
    }
    const failed = records.filter(c => !c.passed);
    if (failed.length) throw new EpicError('Baseline verification failed: ' + failed.map(c => c.name).join(', '), 409);
    requireGates(manifest.baselineChecks, records);
    // A last-minute skip can close a milestone without a final task verification.
    for (const m of manifest.milestones) {
        const done = m.tasks.map(t => state.tasks[t.id]).filter(rt => rt.status === 'done');
        if (done.length && done.length < m.tasks.length) requireGates(m.verifyGates, [...done.flatMap(rt => rt.lastChecks), ...records]);
    }
    state.baselineResults = records;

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
    const manifest = fs.existsSync(manifestPath(rootDir)) ? readJson<EpicManifest>(manifestPath(rootDir)) : null;
    const slug =
        (manifest?.title || 'epic')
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

function recomputeSpecHash(rootDir: string, manifest: EpicManifest, legacyFreeze = false): string {
    const content = fs.existsSync(specPath(rootDir)) ? fs.readFileSync(specPath(rootDir), 'utf8') : '';
    const hash = crypto.createHash('sha256').update(content).update('\n---\n').update(JSON.stringify(manifest.milestones));
    if (manifest.automation) hash.update(JSON.stringify([manifest.automation, manifest.goal, manifest.nanoRules, manifest.baselineChecks]));
    if (!legacyFreeze) hash.update('\n---\n').update(JSON.stringify(manifest.steeringNotes ?? []));
    return hash.digest('hex');
}

function matchesSpec(rootDir: string, manifest: EpicManifest): boolean {
    if (manifest.specHash === recomputeSpecHash(rootDir, manifest)) return true;
    // Original v1 freezes omitted steeringNotes, while amendments already included them.
    return manifest.specHash === recomputeSpecHash(rootDir, manifest, true);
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
        state.baselineResults = undefined;
        state.convergeSummary = undefined;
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

    const resetTask = (id: string) => {
        const rt = nextState.tasks[id];
        nextState.tasks[id] = {
            status: 'pending',
            priority: rt.priority,
            runs: rt.runs,
            verifyRuns: rt.verifyRuns,
            reworkCycles: 0,
            lastChecks: [],
            updatedAt: now,
        };
        if (nextState.lastCheck?.taskId === id) nextState.lastCheck = undefined;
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
                    writes: normalizeWrites(t.writes),
                    worktree: Boolean(t.worktree),
                    maxReworkCycles: typeof t.maxReworkCycles === 'number' && t.maxReworkCycles > 0 ? Math.floor(t.maxReworkCycles) : DEFAULT_MAX_REWORK,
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
                    verifyGates: validateChecks(mIn.verifyGates),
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
                    writes: normalizeWrites(t.writes),
                    worktree: Boolean(t.worktree),
                    maxReworkCycles: typeof t.maxReworkCycles === 'number' && t.maxReworkCycles > 0 ? Math.floor(t.maxReworkCycles) : DEFAULT_MAX_REWORK,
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
                if (op.writes !== undefined) found.task.writes = normalizeWrites(op.writes);
                if (typeof op.worktree === 'boolean') found.task.worktree = op.worktree;
                if (typeof op.maxReworkCycles === 'number' && op.maxReworkCycles > 0) {
                    found.task.maxReworkCycles = Math.floor(op.maxReworkCycles);
                }
                resetTask(op.taskId);
                summaries.push(`~task ${op.taskId}`);
                break;
            }
            case 'skip_task': {
                const rt = nextState.tasks[op.taskId];
                if (!rt) throw new EpicError(`Unknown task "${op.taskId}"`, 404);
                rt.assignment = undefined;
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
                resetTask(op.taskId);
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

    // Invalidate stale downstream results after a contract or prerequisite is reopened.
    let changed: boolean;
    do {
        changed = false;
        for (const m of nextManifest.milestones) {
            const waiting = m.deps.some(id => !isMilestoneDone(nextManifest.milestones.find(x => x.id === id)!, nextState));
            for (const t of m.tasks) {
                if (['pending', 'skipped'].includes(nextState.tasks[t.id].status)) continue;
                if (waiting || t.deps.some(id => !isTaskSatisfied(nextState.tasks[id].status))) {
                    resetTask(t.id);
                    changed = true;
                }
            }
        }
    } while (changed);
    if (nextState.phase === 'completed' && !nextManifest.milestones.every(m => isMilestoneDone(m, nextState))) {
        nextState.phase = 'build';
        nextState.baselineResults = undefined;
        nextState.convergeSummary = undefined;
    }
    refreshReadyStatuses(nextManifest, nextState);
    if (nextState.phase !== 'freeze') {
        nextState.phase = derivePhase(nextManifest, nextState);
    }
    nextState.updatedAt = now;

    writeJsonAtomic(manifestPath(rootDir), nextManifest);
    writeJsonAtomic(statePath(rootDir), nextState);
    return buildSnapshot(rootDir, nextManifest, nextState);
}
