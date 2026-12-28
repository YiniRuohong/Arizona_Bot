import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimEpicTask, convergeEpic, freezeEpic, initEpic, pauseEpic, steerEpic, submitEpicTask, verifyEpicTask } from './core';
import { buildEpicTurnContext } from './prompt';
import type { EpicInitInput } from './types';

function sampleInput(): EpicInitInput {
    return {
        title: 'Engine Upgrade',
        goal: 'Upgrade pipeline with parallel execution and verified gates',
        nanoRules: ['Keep every module lean', 'Always verify with real commands'],
        baselineChecks: [{ name: 'typecheck', command: 'pnpm typecheck' }],
        milestones: [
            {
                id: 'M1',
                title: 'Parallel Core',
                tasks: [
                    {
                        id: 'T1',
                        title: 'Worker pool',
                        writes: ['workers'],
                        instructions: 'Implement worker pool',
                        acceptance: ['Tests pass'],
                    },
                    {
                        id: 'T2',
                        title: 'Telemetry stream',
                        writes: ['metrics'],
                        instructions: 'Implement telemetry stream',
                        acceptance: ['Events stream'],
                    },
                ],
            },
        ],
    };
}

describe('electron/epic/prompt buildEpicTurnContext', () => {
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-epic-prompt-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('returns empty string for normal non-epic turns', () => {
        expect(buildEpicTurnContext({ threadId: 't1', workspaceDir: dir, userInvokedEpic: false })).toBe('');
    });

    it('returns mandatory activation directive when user invokes /epic with no active epic', () => {
        const ctx = buildEpicTurnContext({ threadId: 't1', workspaceDir: dir, userInvokedEpic: true });
        expect(ctx).toContain('<epic_mode_activation>');
        expect(ctx).toContain('alma epic init');
        expect(ctx).toContain('alma epic freeze');
    });

    it('injects active epic state, steering notes, rework failures, and parallel wave hints', () => {
        initEpic(dir, sampleInput(), { ownerThreadId: 't1' });
        freezeEpic(dir, '# Frozen Spec\nZero regressions.');
        steerEpic(dir, 'Prioritize telemetry latency');

        const waveCtx = buildEpicTurnContext({ threadId: 't1', workspaceDir: dir, userInvokedEpic: false });
        expect(waveCtx).toContain('<active_epic>');
        expect(waveCtx).toContain('Prioritize telemetry latency');
        expect(waveCtx).toContain('PARALLEL WAVE AVAILABLE: builder T1, builder T2');
        expect(waveCtx).toContain('alma epic dispatch');
        expect(waveCtx).toContain('Keep every module lean');

        // Put T1 into rework and pause epic
        claimEpicTask(dir, { taskId: 'T1', workerLabel: 'worker-a' });
        submitEpicTask(dir, 'T1', 'Implemented pool');
        verifyEpicTask(dir, 'T1', [{ name: 'unit', command: 'pnpm test', passed: false, exitCode: 1, summary: '2 failed' }]);
        pauseEpic(dir, 'Waiting for user review');

        const pausedCtx = buildEpicTurnContext({ threadId: 't1', workspaceDir: dir, userInvokedEpic: false });
        expect(pausedCtx).toContain('EPIC IS PAUSED (Waiting for user review)');
        expect(pausedCtx).toContain('[REWORK] M1/T1: Worker pool');
        expect(pausedCtx).toContain('2 failed');

        // Thread isolation: another thread should NOT receive this epic's context
        expect(buildEpicTurnContext({ threadId: 'other-thread', workspaceDir: dir, userInvokedEpic: false })).toBe('');
    });

    it('returns empty string after epic is converged unless user explicitly invokes /epic again', () => {
        initEpic(dir, sampleInput(), { ownerThreadId: 't1' });
        freezeEpic(dir, '# Spec');
        for (const id of ['T1', 'T2']) {
            claimEpicTask(dir, { taskId: id });
            submitEpicTask(dir, id, 'done');
            verifyEpicTask(dir, id, [{ name: 'unit', command: 'pnpm test', passed: true, exitCode: 0, summary: 'ok' }]);
        }
        convergeEpic(dir, [{ name: 'typecheck', command: 'pnpm typecheck', passed: true, exitCode: 0 }], 'All green');

        expect(buildEpicTurnContext({ threadId: 't1', workspaceDir: dir, userInvokedEpic: false })).toBe('');
        const reInvoke = buildEpicTurnContext({ threadId: 't1', workspaceDir: dir, userInvokedEpic: true });
        expect(reInvoke).toContain('<epic_mode_activation>');
        expect(reInvoke).toContain('alma epic archive');
    });
});
