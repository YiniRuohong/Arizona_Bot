import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomInt } from 'node:crypto';
import * as epic from './core';
import { digest, inspect, inventory, prepare, promote, trialDir } from './candidates';

export async function discardTrial(registry: string, attempt: string, release?: (folder: string) => void) {
    const dir = trialDir(registry, attempt);
    for (const label of ['A', 'B', 'base']) release?.(path.join(dir, label));
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

export async function advanceTrial(
    snap: epic.EpicSnapshot,
    task: epic.EpicSnapshotTask,
    registry: string,
    spawn: epic.EpicSpawn,
    reply: (ref: string) => string | undefined,
    release?: (folder: string) => void
) {
    const root = snap.workspacePath;
    const job = task.assignment!;
    const trial = job.trial!;
    const dir = trialDir(registry, job.attempt);
    const writes = task.writes!;
    const lead = 'alma:' + snap.ownerThreadId;
    const save = (label: string) => epic.saveTrial(root, task.id, job, label);
    const record = path.join(dir, 'receipt.json');
    const current = () => {
        const live = epic.getEpicSnapshot(root);
        return live.id === snap.id && !live.paused && live.revision === job.revision;
    };
    if (!fs.existsSync(record)) {
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
        const before = await prepare(root, dir, writes);
        epic.writeJsonAtomic(record, { before, revision: job.revision, owner: root });
    }
    const { before, revision, owner } = JSON.parse(fs.readFileSync(record, 'utf8'));
    if (owner !== root || revision !== job.revision) throw new Error('Mismatched trial receipt');
    if (snap.revision !== revision) {
        for (const ref of [job.ref, trial.sibling?.ref, trial.judge?.ref]) if (ref && !reply(ref)) return;
        await discardTrial(registry, job.attempt, release);
        epic.resetFailedAssignment(root, task.id, job.attempt, 'Revision changed during trial');
        return;
    }
    for (const label of ['A', 'B']) {
        if (label === 'A' ? job.ref : trial.sibling) continue;
        if (!current()) return;
        const folder = path.join(dir, label);
        const direction = label === 'A' ? 'Prefer the simplest direct solution.' : 'Explore an independent alternative and stress edge cases.';
        const child = await spawn({
            lead,
            folder,
            agent: 'alma',
            isolated: true,
            title: 'builder: ' + task.title,
            brief: epic.trialBrief(root, task.id, folder) + '\n' + direction,
        });
        if (label === 'A') Object.assign(job, child);
        else trial.sibling = child;
        save('A + B');
    }
    const reports = [reply(job.ref!), reply(trial.sibling!.ref)];
    if (!current()) return;
    if (!reports.every(Boolean)) {
        const finished = ['A', 'B'].filter((_, i) => reports[i]);
        if (finished.length !== (trial.finished?.length ?? 0)) {
            trial.finished = finished;
            save(finished.join(' + ') + ' ✓');
        }
        return;
    }
    trial.finished = ['A', 'B'];
    const ballot = trial.judge && reply(trial.judge.ref);
    if (trial.judge && !ballot) return;
    const options = inspect(dir, writes);
    if (digest(inventory(path.join(dir, 'base'), writes)) !== digest(before)) throw new Error('Stale candidate baseline');
    const receipt = digest([job.attempt, snap.specHash, options, before]);
    if (trial.receipt && trial.receipt !== receipt) throw new Error('Evidence changed after judging began');
    trial.receipt = receipt;
    const identical = options[0].hash === options[1].hash;
    if (trial.judge && ballot) {
        const vote = JSON.parse(ballot.slice(ballot.indexOf('{'), ballot.lastIndexOf('}') + 1));
        if (vote?.receipt !== receipt || !['A', 'B', 'base'].includes(vote.choice) || typeof vote.reason !== 'string' || !vote.reason.trim())
            throw new Error('Invalid ballot or receipt');
        trial.votes.push({ choice: vote.choice, reason: vote.reason, ref: trial.judge.ref });
        trial.judge = undefined;
        save('Vote ' + trial.votes.length + '/3');
    }
    const majority = ['A', 'B', 'base'].find(label => trial.votes.filter(v => v.choice === label).length >= 2);
    if (!identical && !majority && trial.votes.length < 3) {
        trial.stage = 'voting';
        save('Vote ' + trial.votes.length + '/3');
        const order = randomInt(2) ? options : options.slice().reverse();
        trial.judge = await spawn({
            lead,
            agent: 'alma',
            isolated: true,
            title: 'judge: ' + task.title,
            folder: path.join(dir, 'base'),
            brief: [
                'Independent blind judge. Read only. Do not delegate or modify files. Compare both folders against base using identical checks. Reject regressions. Select base if neither improves the result.',
                epic.trialBrief(root, task.id, path.join(dir, 'base')).split('Implement only within writes')[0],
                JSON.stringify(order.map(o => ({ ...o, path: path.join(dir, o.label) }))),
                'Return only JSON {"choice":"A" or "B" or "base","reason":"specific findings","receipt":"' + receipt + '"}',
            ].join('\n'),
        });
        save('Vote ' + trial.votes.length + '/3');
        return;
    }
    const winner = identical ? 'A' : (majority ?? 'base');
    trial.winner = winner;
    trial.stage = 'selected';
    epic.writeJsonAtomic(path.join(root, '.alma', 'epic', 'ballots', job.attempt + '.json'), { task: task.id, options, identical, trial, revision, receipt });
    if (winner === 'base') {
        epic.resetFailedAssignment(root, task.id, job.attempt, trial.votes.map(v => v.reason).join('\n'));
    } else {
        const index = winner === 'A' ? 0 : 1;
        if (digest(inventory(root, writes)) !== options[index].hash) promote(root, dir, writes, winner, before, options[index].hash);
        save(identical ? 'A = B' : winner);
        epic.submitEpicTask(root, task.id, reports[index]!, job.attempt);
    }
    await discardTrial(registry, job.attempt, release);
}
