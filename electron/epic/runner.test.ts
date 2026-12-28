import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { beginEpic, getEpicSnapshot, pauseEpic, resumeEpic, steerEpic } from './core';
import { EpicRunner } from './runner';

const roots: string[] = [];
afterEach(() => {
    vi.useRealTimers();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'epic-auto-'));
    roots.push(root);
    const read = () => getEpicSnapshot(root);
    const initial = beginEpic(root, 'owner', 'request', 'Pass five acceptance cases');
    const jobs: string[] = [];
    const replies = new Map<string, string>();
    const runner = new EpicRunner({
        spawn: async ({ title }) => {
            const n = jobs.push(title);
            return { ref: 'alma:' + n, n };
        },
        status: ref => (replies.has(ref) ? { state: 'done', reply: { text: replies.get(ref)! } } : { state: 'running' }),
        publish: () => {},
    });
    const step = async (reply?: unknown) => {
        if (reply) replies.set('alma:' + jobs.length, JSON.stringify(reply));
        await runner.step(read());
        return read();
    };
    return { initial, root, runner, jobs, step, read, replies };
}

const plan = {
    title: 'Feature',
    goal: 'Pass 5 cases',
    objectives: [{ name: 'cases', command: 'run cases', taskId: 'T', target: 5, operator: '>=', unit: 'cases' }],
    milestones: [{ id: 'M', title: 'Build', tasks: [{ id: 'T', title: 'Task', instructions: 'Implement', acceptance: ['Five cases pass'] }] }],
};
const evidence = (value: number, passed = true) => ({
    checks: [{ name: 'cases', command: 'run cases', passed, exitCode: passed ? 0 : 1, value, summary: 'observed ' + value }],
});

it('plans, keeps repairing past three rounds, rejects a green exit below target and converges after fresh measurement', async () => {
    const { initial, step, root, jobs } = setup();
    expect(initial.progress.total).toBe(0);
    await step();
    expect((await step(plan)).phase).toBe('build');
    for (let i = 0; i < 6; i++) {
        await step();
        expect(jobs.at(-1)).toContain('builder');
        await step('implemented');
        expect(jobs.at(-1)).toContain('reviewer');
        const reviewed = await step(evidence(i, i >= 4));
        if (i < 4) expect(reviewed.milestones[0].tasks[0].reworkCycles).toBe(i + 1);
        else {
            expect(reviewed.phase).toBe('converge');
            await step();
            expect(jobs.at(-1)).toContain('auditor');
            const result = await step(evidence(i));
            expect(result.phase).toBe(i === 4 ? 'build' : 'completed');
            expect(result.baselineResults?.[0].passed).toBe(i === 5);
        }
    }
    expect(beginEpic(root, 'owner', 'request', 'retry').phase).toBe('completed');
    expect(beginEpic(root, 'owner', 'next', 'new prompt').phase).toBe('freeze');
});

it('resumes a paused planner and discards an obsolete contract after steering', async () => {
    const { step, root, jobs } = setup();
    await step();
    pauseEpic(root);
    expect((await step(plan)).paused).toBe(true);
    steerEpic(root, 'adjust coverage');
    resumeEpic(root);
    expect((await step()).phase).toBe('freeze');
    await step();
    expect(jobs).toHaveLength(2);
    await expect(step({ ...plan, objectives: [] })).rejects.toThrow('measurable');
});

it('serializes wakeups and stops scheduling on pause', async () => {
    vi.useFakeTimers();
    const { initial, root, runner, jobs, read, replies } = setup();
    runner.wake(initial);
    runner.wake(initial);
    await vi.advanceTimersByTimeAsync(2000);
    expect(jobs).toHaveLength(1);
    replies.set('alma:1', JSON.stringify(plan));
    pauseEpic(root);
    await vi.advanceTimersByTimeAsync(6000);
    expect(read().phase).toBe('freeze');
    runner.wake(resumeEpic(root));
    await vi.advanceTimersByTimeAsync(2500);
    expect(read().phase).toBe('build');
    expect(jobs).toHaveLength(2);
});

it('reopens only the failed objective and its dependent work', async () => {
    const { step, replies, read } = setup();
    await step();
    const task = plan.milestones[0].tasks[0];
    await step({
        ...plan,
        milestones: [
            {
                id: 'M',
                title: 'Build',
                tasks: [
                    { ...task, writes: ['one'] },
                    { ...task, id: 'B', writes: ['two'] },
                    { ...task, id: 'C', writes: ['three'], deps: ['T'] },
                ],
            },
        ],
    });
    for (let round = 0; round < 5; round++) {
        await step();
        for (const t of read().milestones[0].tasks) {
            if (t.assignment?.ref) replies.set(t.assignment.ref, JSON.stringify(evidence(5)));
        }
    }
    await step();
    const result = await step(evidence(4));
    expect(result.milestones[0].tasks.map(t => t.status)).toEqual(['rework', 'done', 'pending']);
});
