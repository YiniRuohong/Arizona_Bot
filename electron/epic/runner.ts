import * as fs from 'node:fs';
import Database from 'better-sqlite3';
import * as path from 'node:path';
import { advanceTrial, discardTrial } from './trial';
import { digest, inventory } from './candidates';
import * as epic from './core';
import type { EpicCheckResultInput, EpicInitInput, EpicObjective, EpicSnapshot } from './types';

interface Host {
    registry?: string;
    release?: (folder: string) => void;
    parts?: (ref: string) => unknown[];
    spawn: epic.EpicSpawn;
    status: (ref: string) => { state: string; reply?: { text: string } | null; error?: string } | null;
    publish: (snapshot: EpicSnapshot) => void;
}

function brief(snap: EpicSnapshot): string {
    const plan = snap.phase === 'freeze';
    return [
        'Independent read-only assignment. Do not edit files, delegate, or invoke Epic. Return only valid JSON. Use the user’s language for labels.',
        'Workspace: ' + snap.workspacePath,
        'User request: ' + snap.automation!.prompt,
        'Steering: ' + JSON.stringify(snap.steeringNotes),
        snap.retry ? 'Correct the previous attempt: ' + snap.retry.reason : '',
        ...(plan
            ? [
                  'Inspect the workspace. Translate every requirement into an observable outcome. Preserve explicit thresholds. For qualitative requirements count passing concrete acceptance cases. Never measure effort or number of edits.',
                  'Provide reproducible Bash commands printing only a single finite number on stdout. Include literal writes for each task, [] for read-only. Avoid protected paths (.git, .alma, node_modules). Each objective maps to a responsible repair task. Use >=, <= or =. Split independent work into disjoint literal write paths, use dependencies for shared inputs and integration. No worktrees.',
                  'Schema: {"title":"...","goal":"...","nanoRules":[],"objectives":[{"name":"...","command":"...","operator":">=","target":1,"unit":"cases","taskId":"T1"}],"milestones":[{"id":"M1","title":"...","deps":[],"tasks":[{"id":"T1","title":"...","instructions":"...","acceptance":["..."],"writes":["src/example"],"deps":[]}]}]}',
              ]
            : [
                  'Audit the integrated result from scratch. Use the Bash tool in foreground for each exact command, with numeric stdout. Never combine commands. Then inspect outputs and report the actual numeric value and exit code. Include concrete repair findings. Never invent results. passed means exitCode === 0. The engine compares thresholds.',
                  'Objectives: ' + JSON.stringify(snap.automation!.objectives),
                  'Schema: {"checks":[{"name":"...","command":"...","value":0,"exitCode":0,"passed":true,"summary":"observed evidence"}]}',
              ]),
    ].join('\n');
}

export function measuredChecks(checks: EpicCheckResultInput[], parts: unknown[], numeric = true, workspace?: string) {
    type Receipt = { stdout: string; exitCode: number; timedOut?: boolean; stdoutComplete?: boolean; cwd?: string; stderr?: string };
    const results = new Map<string, Receipt>();
    for (const raw of parts) {
        const p = raw as { type?: string; toolName?: string; input?: { command?: string }; output?: Receipt; state?: string };
        if (
            (p?.type === 'tool-Bash' || (p?.type === 'dynamic-tool' && p.toolName === 'Bash')) &&
            p.state === 'output-available' &&
            p.input?.command &&
            p.output
        )
            results.set(p.input.command, p.output);
    }
    return checks.map(check => {
        if (!check || typeof check.command !== 'string' || (!numeric && typeof check.passed !== 'boolean'))
            throw new Error('Expected a JSON report with command and verdict');
        const result = results.get(check.command);
        if (!result || !Number.isInteger(result.exitCode) || typeof result.stdout !== 'string') throw new Error('Missing Bash receipt: ' + check.command);
        if (result.timedOut || (numeric && result.stdoutComplete === false)) throw new Error('Incomplete Bash receipt: ' + check.command);
        if (workspace && result.cwd && fs.realpathSync(workspace) !== fs.realpathSync(result.cwd)) throw new Error('Wrong Bash workspace: ' + check.command);
        const output = result.stdout.trim();
        if (numeric && result.exitCode === 0 && (!output || !Number.isFinite(Number(output)))) throw new Error('Expected numeric stdout: ' + check.command);
        return {
            ...check,
            value: numeric ? (result.exitCode ? 0 : Number(output)) : undefined,
            exitCode: result.exitCode,
            passed: result.exitCode === 0 && (numeric || check.passed === true),
            summary: 'Bash: ' + (output || result.stderr || '').slice(0, 250) + ' ' + check.summary,
        };
    });
}

function fingerprint(snap: EpicSnapshot) {
    const writes = snap.milestones.flatMap(m => m.tasks.flatMap(t => t.writes ?? []));
    return digest(inventory(snap.workspacePath, writes));
}

function decode<T>(text: string): T {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error('Expected a JSON report');
    return JSON.parse(text.slice(start, end + 1)) as T;
}

// One serial scheduler per workspace. Child generation runs independently of the owner turn.
export class EpicRunner {
    private readonly running = new Set<string>();
    private readonly pending = new Set<string>();

    // A dedicated SQLite file per workspace lets the OS release the scheduler
    // lock on process death. Never lock the application's database during a run.
    private acquire(root: string): Database.Database | undefined {
        const file = path.join(this.host.registry!, digest(fs.realpathSync(root)) + '.lock');
        const lease = new Database(file, { timeout: 0 });
        try {
            lease.exec('BEGIN IMMEDIATE');
            return lease;
        } catch (error) {
            lease.close();
            if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error;
        }
    }
    constructor(private readonly host: Host) {}

    // Only restore runs registered by this server profile, never arbitrary checked-in manifests.
    restore(workspace: (owner: string) => string | null): void {
        const dir = this.host.registry;
        if (!dir || !fs.existsSync(dir)) return;
        for (const file of fs.readdirSync(dir)) {
            if (!file.endsWith('.json')) continue;
            const entry = path.join(dir, file);
            try {
                const { owner, root, id } = JSON.parse(fs.readFileSync(entry, 'utf8'));
                const current = workspace(owner);
                if (!current || epic.findEpicRoot(current) !== root) continue;
                const snap = epic.getEpicSnapshotForThread(root, owner);
                if (snap.id === id && !snap.paused && snap.phase !== 'completed') this.wake(snap);
                else fs.unlinkSync(entry);
            } catch (error) {
                console.warn('[Epic] Unable to restore run', error);
            }
        }
    }

    wake(snap: EpicSnapshot): void {
        if (!snap.automation || snap.paused || snap.phase === 'completed' || this.running.has(snap.workspacePath)) return;
        let lease: Database.Database | undefined;
        if (this.host.registry) {
            fs.mkdirSync(this.host.registry, { recursive: true });
            const file = path.join(this.host.registry, encodeURIComponent(snap.id!) + '.json');
            lease = this.acquire(snap.workspacePath);
            if (!lease) {
                if (this.pending.has(file)) return;
                this.pending.add(file);
                setTimeout(() => {
                    this.pending.delete(file);
                    const live = epic.getEpicSnapshot(snap.workspacePath);
                    if (live.id === snap.id) this.wake(live);
                }, 10000).unref();
                return;
            }
            try {
                epic.writeJsonAtomic(file, { id: snap.id, owner: snap.ownerThreadId, root: snap.workspacePath });
            } catch (error) {
                lease.close();
                throw error;
            }
        }
        this.running.add(snap.workspacePath);
        void this.loop(snap.workspacePath, snap.id!)
            .finally(() => lease?.close())
            .catch(error => console.error('[Epic] scheduler stopped', error));
    }

    private async loop(root: string, id: string) {
        let lastPublished = Date.now();
        try {
            for (;;) {
                const snap = epic.getEpicSnapshot(root);
                if (snap.id !== id || snap.paused || snap.phase === 'completed') return;
                try {
                    await this.step(snap);
                    if (snap.retry) {
                        const next = epic.getEpicSnapshot(root);
                        if (next.id === id && (next.phase !== snap.phase || (snap.control && !next.control) || next.progress.done > snap.progress.done))
                            epic.recordEpicRetry(root);
                    }
                } catch (error) {
                    const live = epic.getEpicSnapshot(root);
                    if (live.id !== id || live.paused || live.phase === 'completed') return;
                    if (
                        error instanceof SyntaxError ||
                        (error instanceof epic.EpicError && error.statusCode === 400) ||
                        /Invalid ballot|Expected a JSON report|Bash receipt|Wrong Bash workspace|Expected numeric stdout|Missing measurement|Expected exactly one result|Missing required check|Verification requires|Files changed during audit|Submitted (files|report) changed|the last message got no reply|missing child|ECONNRESET|ETIMEDOUT|rate limit|HTTP (429|50[234])|Undeclared write/i.test(
                            String(error)
                        )
                    ) {
                        epic.recordEpicRetry(root, String(error));
                        this.host.publish(epic.getEpicSnapshot(root));
                        const delay = Math.min(60000, 3000 * 2 ** Math.min(5, live.retry?.count ?? 0));
                        const until = Date.now() + delay;
                        while (Date.now() < until) {
                            await new Promise<void>(resolve => setTimeout(resolve, Math.min(2000, until - Date.now())).unref());
                            const current = epic.getEpicSnapshot(root);
                            if (current.id !== id || current.paused || current.phase === 'completed') return;
                            if (current.revision !== live.revision) break;
                            if (Date.now() - lastPublished >= 10000) {
                                this.host.publish(current);
                                lastPublished = Date.now();
                            }
                        }
                        continue;
                    }
                    this.host.publish(epic.pauseEpic(root, String(error)));
                    return;
                }
                const live = epic.getEpicSnapshot(root);
                if (live.id !== id) return;
                if (
                    live.updatedAt !== snap.updatedAt ||
                    live.phase !== snap.phase ||
                    live.control?.ref !== snap.control?.ref ||
                    Date.now() - lastPublished >= 10000
                ) {
                    this.host.publish(live);
                    lastPublished = Date.now();
                }
                if (live.paused || live.phase === 'completed') return;
                await new Promise<void>(resolve => setTimeout(resolve, 2000).unref());
            }
        } finally {
            this.running.delete(root);
            const live = epic.getEpicSnapshot(root);
            if (this.host.registry) {
                const file = path.join(this.host.registry, encodeURIComponent(id) + '.json');
                if (live.paused || live.phase === 'completed' || live.id !== id) fs.rmSync(file, { force: true });
            }
            if (live.id && live.id !== id) setImmediate(() => this.wake(live));
        }
    }

    private reply(ref: string): string | undefined {
        const status = this.host.status(ref);
        if (status?.state === 'running') return;
        if (status?.state !== 'done' || !status.reply?.text.trim()) throw new Error(ref + ': ' + (status?.error || status?.state || 'missing child'));
        return status.reply.text;
    }

    async step(snap: EpicSnapshot): Promise<void> {
        const root = snap.workspacePath;
        const owner = snap.ownerThreadId!;
        if (!snap.automation || snap.paused || snap.phase === 'completed') return;
        if (snap.control) {
            try {
                const reply = this.reply(snap.control.ref);
                if (!reply) return;
                if (snap.control.revision !== snap.revision) {
                    epic.setEpicControl(root);
                    return;
                }
                if (snap.control.role === 'planner') {
                    const plan = decode<EpicInitInput & { objectives: EpicObjective[] }>(reply);
                    if (
                        this.host.registry &&
                        Array.isArray(plan.milestones) &&
                        plan.milestones.some(m => Array.isArray(m?.tasks) && m.tasks.some(t => !Array.isArray(t?.writes)))
                    ) {
                        throw new epic.EpicError('Every task must declare explicit writes, [] only for read-only tasks');
                    }
                    epic.acceptEpicPlan(root, plan);
                } else {
                    if (snap.control.fingerprint && fingerprint(snap) !== snap.control.fingerprint) throw new Error('Files changed during audit');
                    const { checks } = decode<{ checks: EpicCheckResultInput[] }>(reply);
                    if (!Array.isArray(checks)) throw new Error('Expected a JSON report with checks');
                    epic.convergeEpic(root, this.host.parts ? measuredChecks(checks, this.host.parts(snap.control.ref), true, root) : checks);
                }
            } catch (error) {
                epic.setEpicControl(root);
                throw error;
            }
            return;
        }
        if (snap.phase === 'freeze' || snap.phase === 'converge') {
            const role = snap.phase === 'freeze' ? 'planner' : 'auditor';
            const hash = role === 'auditor' ? fingerprint(snap) : undefined;
            const { ref, n } = await this.host.spawn({
                lead: 'alma:' + owner,
                title: role + ': ' + snap.title,
                agent: 'alma',
                isolated: true,
                brief: brief(snap),
            });
            if (epic.getEpicSnapshot(root).id === snap.id) epic.setEpicControl(root, { role, revision: snap.revision, ref, n, fingerprint: hash });
            return;
        }
        for (const task of snap.milestones.flatMap(m => m.tasks)) {
            const job = task.assignment;
            if (!job || (task.status === 'verifying' && job.role === 'builder')) continue;
            // A sibling launch or directory cleanup may have yielded to pause/steer.
            const latest = epic.getEpicSnapshot(root);
            if (latest.id !== snap.id || latest.paused || latest.revision !== snap.revision) return;
            if (job.trial && this.host.registry) {
                try {
                    await advanceTrial(snap, task, this.host.registry, this.host.spawn, ref => this.reply(ref), this.host.release);
                } catch (error) {
                    if (
                        job.trial.judge &&
                        (error instanceof SyntaxError || /Invalid ballot/.test(String(error)) || String(error).includes(job.trial.judge.ref + ':'))
                    ) {
                        job.trial.judge = undefined;
                        epic.saveTrial(root, task.id, job, 'Retry vote');
                        throw error;
                    }
                    const refs = [job.ref, job.trial.sibling?.ref, job.trial.judge?.ref];
                    if (refs.some(ref => ref && this.host.status(ref)?.state === 'running')) continue;
                    epic.resetFailedAssignment(root, task.id, job.attempt, String(error));
                    await discardTrial(this.host.registry, job.attempt, this.host.release);
                    if (/Evidence changed|Owner files changed|Stale candidate|Concurrent edit|Workspace changed during capture/.test(String(error))) return;
                    throw error;
                }
                continue;
            }
            if (!job.ref) {
                epic.resetFailedAssignment(root, task.id, job.attempt, 'Interrupted launch');
                continue;
            }
            try {
                const reply = this.reply(job.ref);
                if (!reply) continue;
                if (job.revision && job.revision !== snap.revision) {
                    epic.resetFailedAssignment(root, task.id, job.attempt, 'Revision changed');
                    continue;
                }
                if (job.role === 'builder') epic.submitEpicTask(root, task.id, reply, job.attempt);
                else {
                    const { checks } = decode<{ checks: EpicCheckResultInput[] }>(reply);
                    if (!Array.isArray(checks)) throw new Error('Expected a JSON report with checks');
                    epic.verifyEpicTask(root, task.id, this.host.parts ? measuredChecks(checks, this.host.parts(job.ref), false, root) : checks, job.attempt);
                }
            } catch (error) {
                epic.resetFailedAssignment(root, task.id, job.attempt, String(error));
                throw error;
            }
        }
        const current = epic.getEpicSnapshot(root);
        if (current.paused || current.id !== snap.id || current.revision !== snap.revision) return;
        if (current.nextWave?.length) {
            const result = await epic.dispatchEpic(root, owner, this.host.spawn, 3, this.host.registry);
            if (result.errors.length) throw new Error(result.errors.join('; '));
        } else if (!current.progress.inProgress && !current.progress.verifying && current.phase !== 'converge') {
            throw new Error('No dispatchable jobs. Inspect dependencies and manual tasks.');
        }
    }
}
