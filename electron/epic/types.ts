export type EpicPhase = 'freeze' | 'build' | 'verify' | 'converge' | 'completed';

export type EpicTaskStatus =
    | 'pending'
    | 'ready'
    | 'in_progress'
    | 'verifying'
    | 'rework'
    | 'done'
    | 'blocked'
    | 'escalated';

export type EpicMilestoneStatus = 'pending' | 'ready' | 'in_progress' | 'verifying' | 'done';

export interface EpicCheckDef {
    name: string;
    command: string;
}

export interface EpicCheckResultInput {
    name: string;
    command?: string;
    passed: boolean;
    exitCode?: number;
    durationMs?: number;
    summary?: string;
}

export interface EpicCheckRecord extends EpicCheckResultInput {
    recordedAt: string;
}

export interface EpicTaskInput {
    id: string;
    title: string;
    instructions: string;
    acceptance?: string[];
    deps?: string[];
    worktree?: boolean;
    maxReworkCycles?: number;
}

export interface EpicMilestoneInput {
    id: string;
    title: string;
    deps?: string[];
    verifyGates?: EpicCheckDef[];
    tasks: EpicTaskInput[];
}

export interface EpicInitInput {
    title: string;
    goal: string;
    nanoRules?: string[];
    baselineChecks?: EpicCheckDef[];
    milestones: EpicMilestoneInput[];
}

export interface EpicTaskDef {
    id: string;
    title: string;
    instructions: string;
    acceptance: string[];
    deps: string[];
    worktree: boolean;
    maxReworkCycles: number;
}

export interface EpicMilestoneDef {
    id: string;
    title: string;
    deps: string[];
    verifyGates: EpicCheckDef[];
    tasks: EpicTaskDef[];
}

export interface EpicManifest {
    version: 'alma-epic/v1';
    id: string;
    ownerThreadId?: string;
    title: string;
    goal: string;
    nanoRules: string[];
    baselineChecks: EpicCheckDef[];
    milestones: EpicMilestoneDef[];
    createdAt: string;
    updatedAt: string;
    frozenAt?: string;
    specHash?: string;
}

export interface EpicTaskRuntime {
    status: EpicTaskStatus;
    runs: number;
    verifyRuns: number;
    reworkCycles: number;
    workerLabel?: string;
    claimedAt?: string;
    lastFailure?: string;
    lastChecks: EpicCheckRecord[];
    blockedReason?: string;
    updatedAt?: string;
}

export interface EpicState {
    phase: EpicPhase;
    paused: boolean;
    pauseReason?: string;
    tasks: Record<string, EpicTaskRuntime>;
    lastCheck?: EpicCheckRecord & { taskId?: string };
    convergeSummary?: string;
    baselineResults?: EpicCheckRecord[];
    updatedAt: string;
}

export interface EpicSnapshotTask {
    id: string;
    title: string;
    status: EpicTaskStatus;
    deps: string[];
    worktree: boolean;
    runs: number;
    reworkCycles: number;
    maxReworkCycles: number;
    workerLabel?: string;
    lastFailure?: string;
    lastChecks: EpicCheckRecord[];
    blockedReason?: string;
}

export interface EpicSnapshotMilestone {
    id: string;
    title: string;
    status: EpicMilestoneStatus;
    deps: string[];
    done: number;
    total: number;
    tasks: EpicSnapshotTask[];
}

export interface EpicSmartStatus {
    kind: 'freeze' | 'active' | 'verifying' | 'rework' | 'paused' | 'escalated' | 'converge' | 'completed';
    headline: string;
    detail?: string;
}

export interface EpicProgress {
    done: number;
    total: number;
    inProgress: number;
    verifying: number;
    rework: number;
    escalated: number;
    activeWorkers: number;
    checksPassed: number;
    checksFailed: number;
}

export interface EpicSnapshot {
    exists: boolean;
    workspacePath: string;
    ownerThreadId?: string;
    id?: string;
    title?: string;
    goal?: string;
    phase: EpicPhase;
    paused: boolean;
    pauseReason?: string;
    specHash?: string;
    nanoRules: string[];
    milestones: EpicSnapshotMilestone[];
    progress: EpicProgress;
    smartStatus: EpicSmartStatus;
    lastCheck?: EpicCheckRecord & { taskId?: string };
    updatedAt?: string;
}

export interface EpicClaimResult {
    task: EpicTaskDef;
    milestoneId: string;
    milestoneTitle: string;
    reworkContext?: string;
    nanoRules: string[];
    specPath: string;
    snapshot: EpicSnapshot;
}
