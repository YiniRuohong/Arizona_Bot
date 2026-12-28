import * as fs from 'node:fs';
import * as path from 'node:path';
import * as epic from './core';
import type { EpicCheckResultInput, EpicInitInput, EpicObjective, EpicSnapshot } from './types';

interface Host {
    registry?: string;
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
                  'Provide reproducible commands for final measurements. Each objective maps to a responsible repair task. Use >=, <= or =. Split independent work into disjoint literal write paths, use dependencies for shared inputs and integration. No worktrees.',
                  'Schema: {"title":"...","goal":"...","nanoRules":[],"objectives":[{"name":"...","command":"...","operator":">=","target":1,"unit":"cases","taskId":"T1"}],"milestones":[{"id":"M1","title":"...","deps":[],"tasks":[{"id":"T1","title":"...","instructions":"...","acceptance":["..."],"writes":["src/example"],"deps":[]}]}]}',
              ]
            : [
                  'Audit the integrated result from scratch. Execute each measurement exactly, inspect outputs and report the actual numeric value and exit code. Include concrete repair findings. Never invent results. passed means exitCode === 0. The engine compares thresholds.',
                  'Objectives: ' + JSON.stringify(snap.automation!.objectives),
                  'Schema: {"checks":[{"name":"...","command":"...","value":0,"exitCode":0,"passed":true,"summary":"observed evidence"}]}',
              ]),
    ].join('\n');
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
            fs.writeFileSync(file, JSON.stringify({ id: snap.id, owner: snap.ownerThreadId, root: snap.workspacePath }));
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
            if (this.host.registry) fs.rmSync(path.join(this.host.registry, encodeURIComponent(id) + '.json'), { force: true });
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
                else epic.convergeEpic(root, decode<{ checks: EpicCheckResultInput[] }>(reply).checks);
            } catch (error) {
                epic.setEpicControl(root);
                throw error;
            }
            return;
        }
        if (snap.phase === 'freeze' || snap.phase === 'converge') {
            const role = snap.phase === 'freeze' ? 'planner' : 'auditor';
            const { ref, n } = await this.host.spawn({
                lead: 'alma:' + owner,
                title: role + ': ' + snap.title,
                agent: 'alma',
                isolated: true,
                brief: brief(snap),
            });
            if (epic.getEpicSnapshot(root).id === snap.id) epic.setEpicControl(root, { role, revision: snap.revision, ref, n });
            return;
        }
        for (const task of snap.milestones.flatMap(m => m.tasks)) {
            const job = task.assignment;
            if (!job || (task.status === 'verifying' && job.role === 'builder')) continue;
            if (!job.ref) throw new Error('Interrupted launch: ' + task.id + '. Inspect Lead and reopen this task.');
            try {
                const reply = this.reply(job.ref);
                if (!reply) continue;
                if (job.role === 'builder') epic.submitEpicTask(root, task.id, reply, job.attempt);
                else epic.verifyEpicTask(root, task.id, decode<{ checks: EpicCheckResultInput[] }>(reply).checks, job.attempt);
            } catch (error) {
                epic.resetFailedAssignment(root, task.id, job.attempt, String(error));
                throw error;
            }
        }
        const current = epic.getEpicSnapshot(root);
        if (current.nextWave?.length) {
            const result = await epic.dispatchEpic(root, owner, this.host.spawn);
            if (result.errors.length) throw new Error(result.errors.join('; '));
        } else if (!current.progress.activeWorkers && current.phase !== 'converge') {
            throw new Error('No dispatchable jobs. Inspect dependencies and manual tasks.');
        }
    }
}
