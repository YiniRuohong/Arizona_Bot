export type EpicPhase = 'freeze' | 'build' | 'verify' | 'converge' | 'completed';

export type EpicTaskStatus = 'pending' | 'ready' | 'in_progress' | 'verifying' | 'rework' | 'done' | 'skipped' | 'blocked' | 'escalated';

export type EpicMilestoneStatus = 'pending' | 'ready' | 'in_progress' | 'verifying' | 'done';

export interface EpicObjective {
    name: string;
    command: string;
    taskId: string;
    operator: '>=' | '<=' | '=';
    target: number;
    unit: string;
}

export interface EpicAutomation {
    requestId: string;
    prompt: string;
    objectives: EpicObjective[];
}

export interface EpicControl {
    role: 'planner' | 'auditor';
    fingerprint?: string;
    revision: number;
    ref: string;
    n: number;
}

export interface EpicCheckDef {
    name: string;
    command: string;
}

export interface EpicCheckResultInput {
    name: string;
    command?: string;
    value?: number;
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
    writes?: string[];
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
    writes?: string[];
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

export interface EpicAmendmentRecord {
    revision: number;
    kind: 'steer' | 'amend';
    reason: string;
    summary: string;
    recordedAt: string;
}

export type EpicAmendOp =
    | { op: 'add_milestone'; milestone: EpicMilestoneInput }
    | { op: 'add_task'; milestoneId: string; task: EpicTaskInput }
    | {
          op: 'update_task';
          taskId: string;
          title?: string;
          instructions?: string;
          acceptance?: string[];
          deps?: string[];
          writes?: string[];
          worktree?: boolean;
          maxReworkCycles?: number;
      }
    | { op: 'skip_task'; taskId: string; reason?: string }
    | { op: 'reopen_task'; taskId: string }
    | { op: 'prioritize_task'; taskId: string; priority?: number };

export interface EpicManifest {
    automation?: EpicAutomation;
    version: 'alma-epic/v1';
    id: string;
    ownerThreadId?: string;
    revision: number;
    title: string;
    goal: string;
    nanoRules: string[];
    baselineChecks: EpicCheckDef[];
    milestones: EpicMilestoneDef[];
    steeringNotes: string[];
    amendments: EpicAmendmentRecord[];
    createdAt: string;
    updatedAt: string;
    frozenAt?: string;
    specHash?: string;
}

export interface EpicTrial {
    finished?: string[];
    stage: 'building' | 'voting' | 'selected';
    sibling?: { ref: string; n: number };
    judge?: { ref: string; n: number };
    receipt?: string;
    votes: { choice: string; reason: string; ref: string }[];
    winner?: string;
}

export interface EpicAssignment {
    revision?: number;
    trial?: EpicTrial;
    attempt: string;
    role: 'builder' | 'reviewer';
    ref?: string;
    n?: number;
}

export interface EpicTaskRuntime {
    reportHash?: string;
    files?: Record<string, string>;
    builder?: EpicAssignment;
    status: EpicTaskStatus;
    runs: number;
    verifyRuns: number;
    reworkCycles: number;
    priority?: number;
    skipReason?: string;
    assignment?: EpicAssignment;
    workerLabel?: string;
    claimedAt?: string;
    lastFailure?: string;
    lastChecks: EpicCheckRecord[];
    blockedReason?: string;
    updatedAt?: string;
}

export interface EpicState {
    control?: EpicControl;
    retry?: { reason: string; count: number };
    evaluations?: number;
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
    writes?: string[];
    worktree: boolean;
    runs: number;
    reworkCycles: number;
    maxReworkCycles: number;
    priority: number;
    skipReason?: string;
    assignment?: EpicAssignment;
    workerLabel?: string;
    lastFailure?: string;
    lastChecks: EpicCheckRecord[];
    blockedReason?: string;
}

export interface EpicSnapshotMilestone {
    id: string;
    title: string;
    verifyGates: EpicCheckDef[];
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
    skipped: number;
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
    automation?: EpicAutomation;
    control?: EpicControl;
    retry?: { reason: string; count: number };
    evaluations?: number;
    baselineResults?: EpicCheckRecord[];
    exists: boolean;
    workspacePath: string;
    ownerThreadId?: string;
    id?: string;
    revision: number;
    title?: string;
    goal?: string;
    baselineChecks?: EpicCheckDef[];
    phase: EpicPhase;
    paused: boolean;
    pauseReason?: string;
    specHash?: string;
    nanoRules: string[];
    steeringNotes: string[];
    amendments: EpicAmendmentRecord[];
    milestones: EpicSnapshotMilestone[];
    progress: EpicProgress;
    nextWave?: { taskId: string; role: EpicAssignment['role'] }[];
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
    steeringNotes: string[];
    parallelReadyTaskIds: string[];
    specPath: string;
    snapshot: EpicSnapshot;
}
