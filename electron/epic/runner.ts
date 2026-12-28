import * as fs from 'node:fs';
import * as path from 'node:path';
import { advanceTrial } from './trial';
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

export function measuredChecks(checks: EpicCheckResultInput[], parts: unknown[]) {
    const results = new Map<string, { stdout: string; exitCode: number }>();
    for (const raw of parts) {
        const p = raw as { type?: string; toolName?: string; input?: { command?: string }; output?: { stdout: string; exitCode: number }; state?: string };
        if (
            (p?.type === 'tool-Bash' || (p?.type === 'dynamic-tool' && p.toolName === 'Bash')) &&
            p.state === 'output-available' &&
            p.input?.command &&
            p.output
        )
            results.set(p.input.command, p.output);
    }
    return checks.map(check => {
        const result = results.get(check.command ?? '');
        if (!result || !Number.isInteger(result.exitCode) || typeof result.stdout !== 'string') throw new Error('Missing Bash receipt: ' + check.command);
        const output = result.stdout.trim();
        if (result.exitCode === 0 && (!output || !Number.isFinite(Number(output)))) throw new Error('Expected numeric stdout: ' + check.command);
        return {
            ...check,
            value: result.exitCode ? 0 : Number(output),
            exitCode: result.exitCode,
            passed: result.exitCode === 0,
            summary: 'Bash: ' + output.slice(0, 250) + ' ' + check.summary,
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
    private readonly leases = new Map<string, ReturnType<typeof setInterval>>();

    // One local profile may be opened by two server processes. A live PID owns the
    // lease even during a long filesystem operation. A dead PID can be reclaimed.
    private acquire(file: string): boolean {
        const lock = file + '.lease';
        if (fs.existsSync(lock)) {
            const pid = Number(fs.readFileSync(lock, 'utf8'));
            if (!Number.isSafeInteger(pid) || pid <= 0) return false;
            try {
                process.kill(pid, 0);
                return false;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
            }
            fs.rmSync(lock, { force: true });
        }
        try {
            fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
            throw error;
        }
        this.leases.set(
            file,
            setInterval(() => {
                const now = new Date();
                fs.utimes(lock, now, now, error => {
                    if (error) console.warn('[Epic] heartbeat', error);
                });
            }, 10000).unref()
        );
        return true;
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
        if (this.host.registry) {
            fs.mkdirSync(this.host.registry, { recursive: true });
            const file = path.join(this.host.registry, encodeURIComponent(snap.id!) + '.json');
            if (!this.acquire(file)) return;
            epic.writeJsonAtomic(file, { id: snap.id, owner: snap.ownerThreadId, root: snap.workspacePath });
        }
        this.running.add(snap.workspacePath);
        void this.loop(snap.workspacePath, snap.id!).catch(error => console.error('[Epic] scheduler stopped', error));
    }

    private async loop(root: string, id: string) {
        try {
            for (;;) {
                const snap = epic.getEpicSnapshot(root);
                if (snap.id !== id || snap.paused || snap.phase === 'completed') return;
                try {
                    await this.step(snap);
                } catch (error) {
                    const live = epic.getEpicSnapshot(root);
                    if (live.id !== id || live.paused || live.phase === 'completed') return;
                    if (
                        (error instanceof SyntaxError && !live.milestones.some(m => m.tasks.some(t => t.assignment?.trial?.judge))) ||
                        /Expected a JSON report|Define measurable objectives|Missing Bash receipt|Files changed during audit|Submitted files changed/.test(
                            String(error)
                        )
                    ) {
                        this.host.publish(live);
                        await new Promise<void>(resolve => setTimeout(resolve, 3000).unref());
                        continue;
                    }
                    this.host.publish(epic.pauseEpic(root, String(error)));
                    return;
                }
                const live = epic.getEpicSnapshot(root);
                if (live.id !== id) return;
                if (live.updatedAt !== snap.updatedAt || live.phase !== snap.phase || live.control?.ref !== snap.control?.ref) this.host.publish(live);
                if (live.paused || live.phase === 'completed') return;
                await new Promise<void>(resolve => setTimeout(resolve, 2000).unref());
            }
        } finally {
            this.running.delete(root);
            const live = epic.getEpicSnapshot(root);
            if (this.host.registry) {
                const file = path.join(this.host.registry, encodeURIComponent(id) + '.json');
                clearInterval(this.leases.get(file));
                this.leases.delete(file);
                if (live.paused || live.phase === 'completed' || live.id !== id) fs.rmSync(file, { force: true });
                fs.rmSync(file + '.lease', { force: true });
            }
            if (live.id && live.id !== id) this.wake(live);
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
                if (snap.control.role === 'planner') epic.acceptEpicPlan(root, decode<EpicInitInput & { objectives: EpicObjective[] }>(reply));
                else {
                    if (snap.control.fingerprint && fingerprint(snap) !== snap.control.fingerprint) throw new Error('Files changed during audit');
                    const { checks } = decode<{ checks: EpicCheckResultInput[] }>(reply);
                    epic.convergeEpic(root, this.host.parts ? measuredChecks(checks, this.host.parts(snap.control.ref)) : checks);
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
            if (job.trial && this.host.registry) {
                try {
                    await advanceTrial(snap, task, this.host.registry, this.host.spawn, ref => this.reply(ref), this.host.release);
                } catch (error) {
                    if (job.trial.judge && (error instanceof SyntaxError || /Invalid ballot/.test(String(error)))) {
                        job.trial.judge = undefined;
                        epic.saveTrial(root, task.id, job, 'Retry vote');
                        return;
                    }
                    if (/Undeclared write|Evidence changed|Owner files changed|Stale candidate/.test(String(error))) {
                        epic.resetFailedAssignment(root, task.id, job.attempt, String(error));
                        if (!/Undeclared write/.test(String(error))) return;
                    }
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
                else epic.verifyEpicTask(root, task.id, decode<{ checks: EpicCheckResultInput[] }>(reply).checks, job.attempt);
            } catch (error) {
                epic.resetFailedAssignment(root, task.id, job.attempt, String(error));
                throw error;
            }
        }
        const current = epic.getEpicSnapshot(root);
        if (current.nextWave?.length) {
            const result = await epic.dispatchEpic(root, owner, this.host.spawn, 3, this.host.registry);
            if (result.errors.length) throw new Error(result.errors.join('; '));
        } else if (!current.progress.activeWorkers && current.phase !== 'converge') {
            throw new Error('No dispatchable jobs. Inspect dependencies and manual tasks.');
        }
    }
}
