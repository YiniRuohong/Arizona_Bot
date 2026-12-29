import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { beginEpic, getEpicSnapshot, pauseEpic, resumeEpic, steerEpic } from './core';
import { EpicRunner, measuredChecks } from './runner';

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

it('serializes two schedulers, corrects bad plans, and releases the workspace on pause', async () => {
    vi.useFakeTimers();
    const { initial, root, read, replies } = setup();
    const registry = mkdtempSync(join(tmpdir(), 'epic-reg-'));
    roots.push(registry);
    const briefs: string[] = [];
    const make = () =>
        new EpicRunner({
            registry,
            spawn: async ({ brief }) => {
                const n = briefs.push(brief);
                return { ref: 'alma:' + n, n };
            },
            status: ref => (replies.has(ref) ? { state: 'done', reply: { text: replies.get(ref)! } } : { state: 'running' }),
            publish: () => {},
        });
    const second = make();
    make().wake(initial);
    second.wake(initial);
    await vi.advanceTimersByTimeAsync(100);
    expect(briefs).toHaveLength(1);
    replies.set('alma:1', JSON.stringify({ milestones: [null] }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(read().retry?.count).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(briefs[1]).toContain('Correct the previous attempt');
    pauseEpic(root);
    await vi.advanceTimersByTimeAsync(2000);
    replies.set('alma:2', JSON.stringify({ ...plan, milestones: [{ ...plan.milestones[0], tasks: [{ ...plan.milestones[0].tasks[0], writes: [] }] }] }));
    second.wake(resumeEpic(root));
    await vi.advanceTimersByTimeAsync(100);
    expect(read().phase).toBe('build');
    expect(read().retry).toBeUndefined();
    pauseEpic(root);
    await vi.advanceTimersByTimeAsync(12000);
    expect(briefs).toHaveLength(2);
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

it('takes audit measurements from Bash and rejects missing command receipts', () => {
    const result = measuredChecks(evidence(100).checks, [
        { type: 'tool-Bash', state: 'output-available', input: { command: 'run cases' }, output: { stdout: '3\n', exitCode: 0 } },
    ]);
    expect(result[0].value).toBe(3);
    expect(() => measuredChecks(evidence(100).checks, [])).toThrow('Missing Bash');
    const receipt = { type: 'tool-Bash', state: 'output-available', input: { command: 'run cases' }, output: { stdout: '3', exitCode: 0 } };
    expect(measuredChecks(evidence(3, false).checks, [receipt], false)[0]).toMatchObject({ passed: false, exitCode: 0 });
    for (const flags of [{ timedOut: true }, { stdoutComplete: false }]) {
        expect(() => measuredChecks(evidence(100).checks, [{ ...receipt, output: { ...receipt.output, ...flags } }])).toThrow('Incomplete Bash');
    }
    expect(() => measuredChecks(evidence(100).checks, [{ ...receipt, output: { ...receipt.output, cwd: tmpdir() } }], true, process.cwd())).toThrow(
        'Wrong Bash'
    );
});

it.each(['majority', 'identical', 'concurrent', 'outside', 'base'])('isolates candidates, recovers votes and checks handoff: %s', async mode => {
    const { root, read, replies } = setup();
    const registry = mkdtempSync(join(tmpdir(), 'epic-reg-'));
    roots.push(registry);
    const file = join(root, 'answer');
    writeFileSync(file, 'original');
    const jobs: { folder?: string; brief: string; title: string }[] = [];
    const make = () =>
        new EpicRunner({
            registry,
            spawn: async request => {
                const n = jobs.push(request);
                return { n, ref: 'alma:' + n };
            },
            status: ref => (replies.has(ref) ? { state: 'done', reply: { text: replies.get(ref)! } } : { state: 'running' }),
            publish: () => {},
        });
    const step = async () => make().step(read());
    await step();
    const input = structuredClone(plan);
    Object.assign(input.milestones[0].tasks[0], { writes: ['answer'] });
    replies.set('alma:1', JSON.stringify(input));
    await step();
    await step();
    await step();
    expect(read().progress.activeWorkers).toBe(2);
    const snapshots = join(jobs[1].folder!, '.alma-snapshots');
    mkdirSync(snapshots);
    writeFileSync(join(snapshots, 'history.json'), '[]');
    for (const i of [1, 2]) {
        if (i === 2) {
            await step();
            expect(read().progress.activeWorkers).toBe(1);
            expect(read().milestones[0].tasks[0].assignment?.trial?.finished).toEqual(['A']);
        }
        writeFileSync(join(jobs[i].folder!, 'answer'), mode === 'identical' ? 'same' : String(i));
        replies.set('alma:' + (i + 1), 'report ' + i);
    }
    expect(readFileSync(file, 'utf8')).toBe('original');
    if (mode === 'outside') {
        writeFileSync(join(jobs[1].folder!, 'other'), 'bad');
        await expect(step()).rejects.toThrow('Undeclared');
        expect(existsSync(jobs[1].folder!)).toBe(false);
        expect(read().milestones[0].tasks[0].status).toBe('rework');
        return;
    }
    await step();
    if (mode !== 'identical') {
        for (const i of [4, 5]) {
            const judge = jobs[i - 1];
            expect(judge.title).toContain('judge');
            const receipt = judge.brief.match(/"receipt":"([a-f0-9]+)"/)![1];
            replies.set('alma:' + i, JSON.stringify({ receipt, choice: mode === 'base' ? 'base' : 'B', reason: 'observed' }));
            if (i === 5 && mode === 'concurrent') {
                writeFileSync(file, 'user');
                await step();
                expect(read().milestones[0].tasks[0].status).toBe('rework');
                expect(readFileSync(file, 'utf8')).toBe('user');
                return;
            }
            await step();
        }
    }
    expect(readFileSync(file, 'utf8')).toBe(mode === 'identical' ? 'same' : mode === 'base' ? 'original' : '2');
    if (mode !== 'base') expect(jobs.at(-1)?.title).toContain('reviewer');
    expect(existsSync(jobs[1].folder!)).toBe(false);
    expect(existsSync(join(root, '.alma-snapshots'))).toBe(false);
});
