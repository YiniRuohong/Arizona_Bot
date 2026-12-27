import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    EpicError,
    amendEpic,
    archiveEpic,
    claimEpicTask,
    convergeEpic,
    deleteEpic,
    findEpicRoot,
    freezeEpic,
    getEpicSnapshot,
    getEpicSnapshotForThread,
    getEpicTemplate,
    initEpic,
    pauseEpic,
    resumeEpic,
    steerEpic,
    submitEpicTask,
    verifyEpicTask,
} from './core';
import type { EpicInitInput } from './types';

function sampleInput(): EpicInitInput {
    return {
        title: 'Auth Overhaul',
        goal: 'Migrate auth to deterministic token refresh with zero regressions',
        nanoRules: ['Keep modules small and focused', 'No speculative abstractions'],
        baselineChecks: [{ name: 'unit', command: 'pnpm vitest run' }],
        milestones: [
            {
                id: 'M1',
                title: 'Core Engine',
                verifyGates: [{ name: 'm1-check', command: 'pnpm test:m1' }],
                tasks: [
                    {
                        id: 'T1',
                        title: 'Token store',
                        instructions: 'Implement token store',
                        acceptance: ['Persists tokens safely'],
                        maxReworkCycles: 2,
                    },
                    {
                        id: 'T2',
                        title: 'Refresh scheduler',
                        instructions: 'Implement refresh scheduler',
                        acceptance: ['Refreshes before expiry'],
                        deps: [],
                    },
                ],
            },
            {
                id: 'M2',
                title: 'Integration',
                deps: ['M1'],
                tasks: [
                    {
                        id: 'T3',
                        title: 'Wire middleware',
                        instructions: 'Hook into HTTP layer',
                        acceptance: ['Passes e2e auth flow'],
                        deps: ['T1'],
                    },
                ],
            },
        ],
    };
}

describe('electron/epic core state machine', () => {
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-epic-test-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('provides a valid template', () => {
        const tpl = getEpicTemplate();
        expect(tpl.title).toBeTruthy();
        expect(tpl.milestones.length).toBeGreaterThan(0);
    });

    it('initializes an epic in freeze phase and rejects cyclic or invalid DAGs', () => {
        const bad = sampleInput();
        bad.milestones[0].tasks[0].deps = ['T2'];
        bad.milestones[0].tasks[1].deps = ['T1'];
        expect(() => initEpic(dir, bad)).toThrow(EpicError);

        const snap = initEpic(dir, sampleInput(), { ownerThreadId: 'thread-A' });
        expect(snap.exists).toBe(true);
        expect(snap.phase).toBe('freeze');
        expect(snap.ownerThreadId).toBe('thread-A');
        expect(snap.progress.total).toBe(3);
        expect(snap.progress.done).toBe(0);
        expect(findEpicRoot(dir)).toBe(path.resolve(dir));
    });

    it('freezes spec with sha256 hash, enters build phase, and blocks re-init without force', () => {
        initEpic(dir, sampleInput(), { ownerThreadId: 'thread-A' });
        const frozen = freezeEpic(dir, '# Frozen Spec\nAll tokens rotate cleanly.\n');
        expect(frozen.phase).toBe('build');
        expect(frozen.specHash).toMatch(/^[a-f0-9]{64}$/);
        expect(fs.existsSync(path.join(dir, '.alma', 'epic', 'spec-freeze.md'))).toBe(true);

        // Re-init after freeze without force fails with 409
        let caught: unknown;
        try {
            initEpic(dir, sampleInput());
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(EpicError);
        expect((caught as EpicError).statusCode).toBe(409);

        // With force: true it succeeds
        const forced = initEpic(dir, sampleInput(), { force: true, ownerThreadId: 'thread-A' });
        expect(forced.phase).toBe('freeze');
    });

    it('supports concurrent claims, blocks claims while paused, and enforces thread isolation', () => {
        initEpic(dir, sampleInput(), { ownerThreadId: 'thread-A' });
        freezeEpic(dir, '# Frozen Spec');

        const c1 = claimEpicTask(dir, { workerLabel: 'worker-1' });
        expect(c1.task.id).toBe('T1');
        const c2 = claimEpicTask(dir, { workerLabel: 'worker-2' });
        expect(c2.task.id).toBe('T2');

        const snap = getEpicSnapshot(dir);
        expect(snap.progress.activeWorkers).toBe(2);

        // Thread isolation: thread-B must see exists: false
        const other = getEpicSnapshotForThread(dir, 'thread-B');
        expect(other.exists).toBe(false);
        const owner = getEpicSnapshotForThread(dir, 'thread-A');
        expect(owner.exists).toBe(true);

        // Pause blocks further claims with 409
        const paused = pauseEpic(dir, 'Waiting for staging creds');
        expect(paused.paused).toBe(true);
        expect(paused.smartStatus.kind).toBe('paused');
        try {
            claimEpicTask(dir);
            expect.unreachable('should have thrown 409');
        } catch (err) {
            expect(err).toBeInstanceOf(EpicError);
            expect((err as EpicError).statusCode).toBe(409);
        }

        const resumed = resumeEpic(dir);
        expect(resumed.paused).toBe(false);
    });

    it('handles submit -> verify pass -> unblock dependent -> rework -> escalate -> converge', () => {
        initEpic(dir, sampleInput(), { ownerThreadId: 'thread-A' });
        freezeEpic(dir, '# Frozen Spec');

        // Claim T1 and T2
        claimEpicTask(dir, { taskId: 'T1', workerLabel: 'w1' });
        claimEpicTask(dir, { taskId: 'T2', workerLabel: 'w2' });

        // Submit T1 -> verifying
        const afterSubmit = submitEpicTask(dir, 'T1', 'Implemented token store');
        expect(afterSubmit.milestones[0].tasks[0].status).toBe('verifying');

        // Fail T1 once -> rework (cycle 1/2)
        const fail1 = verifyEpicTask(dir, 'T1', [
            { name: 'unit', command: 'vitest', passed: false, exitCode: 1, durationMs: 320, summary: 'Expected 200 got 401' },
        ]);
        expect(fail1.milestones[0].tasks[0].status).toBe('rework');
        expect(fail1.milestones[0].tasks[0].reworkCycles).toBe(1);
        expect(fail1.smartStatus.kind).toBe('rework');

        // Re-claim T1 in rework, resubmit, fail second time -> escalated (maxReworkCycles = 2)
        const reClaim = claimEpicTask(dir, { taskId: 'T1', workerLabel: 'w1' });
        expect(reClaim.reworkContext).toContain('Expected 200 got 401');
        submitEpicTask(dir, 'T1', 'Second attempt');
        const fail2 = verifyEpicTask(dir, 'T1', [
            { name: 'unit', command: 'vitest', passed: false, exitCode: 1, durationMs: 280, summary: 'Still 401' },
        ]);
        expect(fail2.milestones[0].tasks[0].status).toBe('escalated');
        expect(fail2.progress.escalated).toBe(1);
        expect(fail2.smartStatus.kind).toBe('escalated');

        // Pass T2
        submitEpicTask(dir, 'T2', 'Implemented scheduler');
        const passT2 = verifyEpicTask(dir, 'T2', [
            { name: 'unit', command: 'vitest', passed: true, exitCode: 0, durationMs: 120, summary: 'ok' },
        ]);
        expect(passT2.milestones[0].tasks[1].status).toBe('done');
        expect(passT2.progress.done).toBe(1);

        // Fix T1 by re-submitting + passing verify to unblock T3
        claimEpicTask(dir, { taskId: 'T1', workerLabel: 'w1' });
        submitEpicTask(dir, 'T1', 'Fixed auth header');
        const passT1 = verifyEpicTask(dir, 'T1', [
            { name: 'unit', command: 'vitest', passed: true, exitCode: 0, durationMs: 110, summary: 'all green' },
        ]);
        expect(passT1.milestones[0].tasks[0].status).toBe('done');
        expect(passT1.milestones[1].tasks[0].status).toBe('ready');

        // Converge before T3 is done must fail
        expect(() => convergeEpic(dir)).toThrow(EpicError);

        // Finish T3
        claimEpicTask(dir, { taskId: 'T3', workerLabel: 'w3' });
        submitEpicTask(dir, 'T3', 'Wired middleware');
        verifyEpicTask(dir, 'T3', [
            { name: 'e2e', command: 'vitest e2e', passed: true, exitCode: 0, durationMs: 500, summary: 'pass' },
        ]);

        const converged = convergeEpic(
            dir,
            [{ name: 'unit', command: 'pnpm vitest run', passed: true, exitCode: 0, durationMs: 800, summary: '100% green' }],
            'All milestones verified.'
        );
        expect(converged.phase).toBe('completed');
        expect(converged.progress.done).toBe(3);

        const archived = archiveEpic(dir);
        expect(fs.existsSync(archived.archivedTo)).toBe(true);
        expect(getEpicSnapshot(dir).exists).toBe(false);
        expect(deleteEpic(dir).deleted).toBe(false);
    });

    it('supports mid-flight steering and atomic task amendments (add, update, skip, reopen, prioritize)', () => {
        initEpic(dir, sampleInput(), { ownerThreadId: 'thread-A' });
        const frozen = freezeEpic(dir, '# Original Spec');
        const origHash = frozen.specHash;
        expect(frozen.revision).toBe(1);

        // Steer direction: increments revision, updates specHash, appends to spec-freeze.md
        const steered = steerEpic(dir, 'Switch cache layer to Redis and prioritize scheduler');
        expect(steered.revision).toBe(2);
        expect(steered.specHash).not.toBe(origHash);
        expect(steered.steeringNotes).toContain('Switch cache layer to Redis and prioritize scheduler');

        // Amend: prioritize T2, skip T1 (unblocks T3!), add T4 to M2
        const amended = amendEpic(
            dir,
            [
                { op: 'prioritize_task', taskId: 'T2' },
                { op: 'skip_task', taskId: 'T1', reason: 'Not needed with Redis' },
                {
                    op: 'add_task',
                    milestoneId: 'M2',
                    task: {
                        id: 'T4',
                        title: 'Redis health check',
                        instructions: 'Verify Redis ping on startup',
                        acceptance: ['Returns 200 on /health'],
                    },
                },
                { op: 'update_task', taskId: 'T3', title: 'Wire Redis middleware' },
            ],
            'Pivot to Redis'
        );
        expect(amended.revision).toBe(3);
        expect(amended.milestones[0].tasks[0].status).toBe('skipped');
        expect(amended.milestones[1].tasks[0].title).toBe('Wire Redis middleware');
        expect(amended.milestones[1].tasks[0].status).toBe('pending'); // M2 waits on M1 (T2 still ready)
        expect(amended.milestones[1].tasks.length).toBe(2);

        // Next claim must pick prioritized T2 and include steeringNotes
        const claimed = claimEpicTask(dir, { workerLabel: 'w-redis' });
        expect(claimed.task.id).toBe('T2');
        expect(claimed.steeringNotes).toContain('Switch cache layer to Redis and prioritize scheduler');

        // Reopen skipped T1 -> becomes ready again
        const reopened = amendEpic(dir, [{ op: 'reopen_task', taskId: 'T1' }], 'Need token fallback');
        expect(reopened.milestones[0].tasks[0].status).toBe('ready');

        // Reject cyclic amendment
        expect(() =>
            amendEpic(dir, [{ op: 'update_task', taskId: 'T1', deps: ['T3'] }], 'Invalid cycle')
        ).toThrow(EpicError);
    });

    it('reports parallelReadyTaskIds on claim and rejects evidence-free verification checks', () => {
        initEpic(dir, sampleInput(), { ownerThreadId: 'thread-P' });
        freezeEpic(dir, '# Spec');

        const claimed = claimEpicTask(dir, { taskId: 'T1', workerLabel: 'worker-1' });
        expect(claimed.parallelReadyTaskIds).toEqual(['T2']);

        submitEpicTask(dir, 'T1', 'Implemented store');
        expect(() => verifyEpicTask(dir, 'T1', [{ name: 'empty', passed: true }])).toThrow(EpicError);
        expect(() => verifyEpicTask(dir, 'T1', [{ name: '', command: 'pnpm test', passed: true }])).toThrow(EpicError);
    });
});
