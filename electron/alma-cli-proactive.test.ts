import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const cliPath = path.resolve(process.cwd(), 'bin/alma');

type Req = { method: string; path: string; body: Record<string, unknown> };
type Answer = { status?: number; body: unknown };

const tmpDirs: string[] = [];

afterEach(async () => {
    while (tmpDirs.length) {
        const dir = tmpDirs.pop()!;
        await rm(dir, { recursive: true, force: true });
    }
});

async function makeTempDataDir() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'alma-proactive-test-'));
    tmpDirs.push(dir);
    return dir;
}

async function runProactive(
    args: string[],
    opts: {
        dataDir: string;
        answer?: (r: Req) => Answer | undefined;
        env?: Record<string, string>;
    }
) {
    const asked: Req[] = [];
    const server = createServer((req, res) => {
        let raw = '';
        req.on('data', d => (raw += d));
        req.on('end', () => {
            const r: Req = {
                method: req.method || 'GET',
                path: req.url || '',
                body: raw ? JSON.parse(raw) : {},
            };
            asked.push(r);
            const a = opts.answer?.(r) ?? { body: { id: 'job-default-1', ok: true } };
            res.writeHead(a.status ?? 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(a.body));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const clean = { ...process.env };
    for (const k of ['ALMA_THREAD_ID', 'ALMA_TURN_FILE', 'ALMA_MESSAGE_ID', 'HERDR_PANE_ID', 'HC_TERMINAL_ID']) {
        delete clean[k];
    }
    try {
        const r = await execFileAsync(process.execPath, [cliPath, 'proactive', ...args], {
            env: {
                ...clean,
                ALMA_API_URL: `http://127.0.0.1:${address.port}`,
                ALMA_USER_DATA_DIR: opts.dataDir,
                ...opts.env,
            },
        });
        return { code: 0, stdout: r.stdout, stderr: r.stderr, asked };
    } catch (err) {
        const e = err as { code?: number; stderr?: string; stdout?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '', asked };
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

describe('alma proactive follow-up ledger CLI', () => {
    it('adds, lists, filters due items, nudges, snoozes, and completes follow-ups', async () => {
        const dataDir = await makeTempDataDir();

        // Add an already-due follow-up (past ISO timestamp)
        const add1 = await runProactive(
            [
                'followup',
                'add',
                'Check quote reply from Alice',
                '--due',
                '2026-01-01T10:00:00Z',
                '--context',
                'Sent pricing email on Dec 27',
                '--source',
                'chat',
                '--json',
            ],
            { dataDir, env: { ALMA_THREAD_ID: 'thread-main-1' } }
        );
        expect(add1.code).toBe(0);
        const item1 = JSON.parse(add1.stdout);
        expect(item1.id).toMatch(/^fu_/);
        expect(item1.title).toBe('Check quote reply from Alice');
        expect(item1.context).toBe('Sent pricing email on Dec 27');
        expect(item1.source).toBe('chat');
        expect(item1.sourceThreadId).toBe('thread-main-1');
        expect(item1.status).toBe('open');

        // Add a future follow-up with relative --due 2h
        const add2 = await runProactive(['followup', 'add', 'Review PR in 2 hours', '--due', '2h', '--json'], { dataDir });
        expect(add2.code).toBe(0);
        const item2 = JSON.parse(add2.stdout);
        expect(Date.parse(item2.dueAt)).toBeGreaterThan(Date.now() + 100 * 60_000);

        // Add a tomorrow follow-up
        const add3 = await runProactive(['followup', 'add', 'Call dentist tomorrow', '--due', 'tomorrow', '--json'], { dataDir });
        expect(add3.code).toBe(0);
        const item3 = JSON.parse(add3.stdout);
        expect(Date.parse(item3.dueAt)).toBeGreaterThan(Date.now());

        // List all open follow-ups
        const listAll = await runProactive(['followups', '--json'], { dataDir });
        expect(listAll.code).toBe(0);
        const allItems = JSON.parse(listAll.stdout);
        expect(allItems).toHaveLength(3);

        // List only due follow-ups
        const listDue = await runProactive(['followups', '--due', '--json'], { dataDir });
        expect(listDue.code).toBe(0);
        const dueItems = JSON.parse(listDue.stdout);
        expect(dueItems.map((i: { id: string }) => i.id)).toEqual([item1.id]);

        // Nudge item1 and check digest flags recentlyNudged
        const nudge = await runProactive(['followup', 'nudge', item1.id, '--json'], { dataDir });
        expect(nudge.code).toBe(0);
        const nudged = JSON.parse(nudge.stdout);
        expect(nudged.nudgeCount).toBe(1);
        expect(nudged.lastNudgedAt).toBeTruthy();

        const digest = await runProactive(['digest', '--json'], { dataDir });
        expect(digest.code).toBe(0);
        const digestData = JSON.parse(digest.stdout);
        expect(digestData.due).toHaveLength(1);
        expect(digestData.due[0].id).toBe(item1.id);
        expect(digestData.due[0].recentlyNudged).toBe(true);
        expect(digestData.openCount).toBe(3);

        // Snooze item1 by 1d
        const snooze = await runProactive(['followup', 'snooze', item1.id, '1d', '--json'], { dataDir });
        expect(snooze.code).toBe(0);
        const snoozed = JSON.parse(snooze.stdout);
        expect(snoozed.status).toBe('snoozed');
        expect(Date.parse(snoozed.dueAt)).toBeGreaterThan(Date.now() + 20 * 3600_000);

        // Dismiss item2
        const dismiss = await runProactive(['followup', 'dismiss', item2.id, '--json'], { dataDir });
        expect(dismiss.code).toBe(0);
        expect(JSON.parse(dismiss.stdout).status).toBe('dismissed');

        // Default followups list hides dismissed
        const listAfter = await runProactive(['followups', '--json'], { dataDir });
        expect(JSON.parse(listAfter.stdout).map((i: { id: string }) => i.id)).not.toContain(item2.id);
    });

    it('rejects invalid --due values with non-zero exit code', async () => {
        const dataDir = await makeTempDataDir();
        const r = await runProactive(['followup', 'add', 'Bad date test', '--due', 'not-a-date'], { dataDir });
        expect(r.code).not.toBe(0);
        expect(r.stderr).toMatch(/invalid/i);
    });

    it('creates a --via-agent cron job when --cron is provided and disables it on done (tolerating 404)', async () => {
        const dataDir = await makeTempDataDir();
        const add = await runProactive(
            ['followup', 'add', 'Check flight price', '--cron', '0 10 * * *', '--context', 'Tokyo roundtrip', '--json'],
            {
                dataDir,
                answer: r => {
                    if (r.method === 'POST' && r.path === '/api/cron/jobs') {
                        return { body: { id: 'cron-fu-42', name: r.body.name } };
                    }
                    return undefined;
                },
            }
        );
        expect(add.code).toBe(0);
        const created = JSON.parse(add.stdout);
        expect(created.cronJobId).toBe('cron-fu-42');
        expect(add.asked).toHaveLength(1);
        expect(add.asked[0].method).toBe('POST');
        expect(add.asked[0].path).toBe('/api/cron/jobs');
        expect(add.asked[0].body).toMatchObject({
            scheduleType: 'cron',
            schedule: '0 10 * * *',
            executionMode: 'isolated',
            payload: { viaAgent: true },
        });

        // Mark done when cron job returns 404 (already deleted by user): should still succeed!
        const done = await runProactive(['followup', 'done', created.id, '--note', 'Booked it', '--json'], {
            dataDir,
            answer: r => {
                if (r.method === 'POST' && r.path === '/api/cron/jobs/cron-fu-42/toggle') {
                    return { status: 404, body: { error: 'Not found' } };
                }
                return undefined;
            },
        });
        expect(done.code).toBe(0);
        const finished = JSON.parse(done.stdout);
        expect(finished.status).toBe('done');
        expect(finished.note).toBe('Booked it');
        expect(done.asked.some(r => r.method === 'POST' && r.path === '/api/cron/jobs/cron-fu-42/toggle' && r.body.enabled === false)).toBe(true);
    });

    it('recovers cleanly when followups.json is missing or corrupted', async () => {
        const dataDir = await makeTempDataDir();
        const empty = await runProactive(['digest', '--json'], { dataDir });
        expect(empty.code).toBe(0);
        expect(JSON.parse(empty.stdout).openCount).toBe(0);

        const corruptDir = path.join(dataDir, 'proactive');
        await runProactive(['followup', 'add', 'Seed dir'], { dataDir });
        await writeFile(path.join(corruptDir, 'followups.json'), '{not valid json', 'utf8');
        const afterCorrupt = await runProactive(['followups', '--json'], { dataDir });
        expect(afterCorrupt.code).toBe(0);
        expect(JSON.parse(afterCorrupt.stdout)).toEqual([]);
    });
});

describe('alma proactive mail-watch CLI', () => {
    it('enables, updates in place, reports status/digest, and disables managed Chrome webmail patrol', async () => {
        const dataDir = await makeTempDataDir();

        // Enable with defaults
        const enable1 = await runProactive(['mail-watch', 'enable', '--json'], {
            dataDir,
            answer: r => {
                if (r.method === 'POST' && r.path === '/api/cron/jobs') {
                    return { body: { id: 'cron-mw-1', name: r.body.name } };
                }
                return undefined;
            },
        });
        expect(enable1.code).toBe(0);
        const cfg1 = JSON.parse(enable1.stdout);
        expect(cfg1).toMatchObject({
            enabled: true,
            url: 'https://mail.google.com',
            scheduleType: 'every',
            schedule: '1h',
            maxItems: 15,
            cronJobId: 'cron-mw-1',
        });
        expect(enable1.asked).toHaveLength(1);
        expect(enable1.asked[0].method).toBe('POST');
        expect(enable1.asked[0].path).toBe('/api/cron/jobs');
        expect(enable1.asked[0].body).toMatchObject({
            name: 'Webmail patrol',
            scheduleType: 'every',
            schedule: '1h',
            executionMode: 'isolated',
            payload: { viaAgent: true },
        });
        const prompt1 = String((enable1.asked[0].body.payload as Record<string, unknown>).agentTurn);
        expect(prompt1).toContain('alma browser task');
        expect(prompt1).toContain('alma proactive mail-watch seen');
        expect(prompt1).toContain('https://mail.google.com');

        // Re-enable with custom URL and interval updates existing cron job (PUT, no duplicate POST)
        const enable2 = await runProactive(
            ['mail-watch', 'enable', '--url', 'https://outlook.live.com', '--every', '2h', '--max-items', '20', '--json'],
            {
                dataDir,
                answer: r => {
                    if (r.method === 'PUT' && r.path === '/api/cron/jobs/cron-mw-1') {
                        return { body: { id: 'cron-mw-1', name: 'Webmail patrol' } };
                    }
                    return undefined;
                },
            }
        );
        expect(enable2.code).toBe(0);
        const cfg2 = JSON.parse(enable2.stdout);
        expect(cfg2).toMatchObject({
            enabled: true,
            url: 'https://outlook.live.com',
            scheduleType: 'every',
            schedule: '2h',
            maxItems: 20,
            cronJobId: 'cron-mw-1',
        });
        expect(enable2.asked.some(r => r.method === 'PUT' && r.path === '/api/cron/jobs/cron-mw-1')).toBe(true);
        expect(enable2.asked.some(r => r.method === 'POST' && r.path === '/api/cron/jobs')).toBe(false);

        // Status & digest reflect enabled mail-watch
        const status = await runProactive(['mail-watch', 'status', '--json'], { dataDir });
        expect(status.code).toBe(0);
        expect(JSON.parse(status.stdout).url).toBe('https://outlook.live.com');

        const digest = await runProactive(['digest', '--json'], { dataDir });
        expect(digest.code).toBe(0);
        expect(JSON.parse(digest.stdout).mailWatch.enabled).toBe(true);

        // Disable toggles cron job off and persists enabled=false
        const disable = await runProactive(['mail-watch', 'disable', '--json'], {
            dataDir,
            answer: r => {
                if (r.method === 'POST' && r.path === '/api/cron/jobs/cron-mw-1/toggle') {
                    return { body: { ok: true } };
                }
                return undefined;
            },
        });
        expect(disable.code).toBe(0);
        expect(JSON.parse(disable.stdout).enabled).toBe(false);
        expect(disable.asked.some(r => r.method === 'POST' && r.path === '/api/cron/jobs/cron-mw-1/toggle' && r.body.enabled === false)).toBe(true);
    });

    it('tracks seen webmail fingerprints without duplicates and prunes expired/overflow entries', async () => {
        const dataDir = await makeTempDataDir();

        const check1 = await runProactive(['mail-watch', 'seen', 'check', 'gmail:thread-1'], { dataDir });
        expect(check1.code).toBe(0);
        expect(check1.stdout.trim()).toBe('new');

        const mark1 = await runProactive(
            [
                'mail-watch',
                'seen',
                'mark',
                'gmail:thread-1',
                '--action',
                'notified',
                '--from',
                'Alice <alice@example.com>',
                '--subject',
                'Q1 budget',
                '--summary',
                'Needs review by Friday',
                '--json',
            ],
            { dataDir }
        );
        expect(mark1.code).toBe(0);
        const entry1 = JSON.parse(mark1.stdout);
        expect(entry1.fingerprint).toBe('gmail:thread-1');
        expect(entry1.action).toBe('notified');

        const check2 = await runProactive(['mail-watch', 'seen', 'check', 'gmail:thread-1'], { dataDir });
        expect(check2.code).toBe(0);
        expect(check2.stdout.trim()).toBe('seen');

        // Re-marking updates in place without duplicating
        const mark2 = await runProactive(
            ['mail-watch', 'seen', 'mark', 'gmail:thread-1', '--action', 'followup', '--json'],
            { dataDir }
        );
        expect(mark2.code).toBe(0);
        const list = await runProactive(['mail-watch', 'seen', 'list', '--json'], { dataDir });
        expect(list.code).toBe(0);
        const rows = JSON.parse(list.stdout);
        expect(rows).toHaveLength(1);
        expect(rows[0].action).toBe('followup');
        expect(rows[0].from).toBe('Alice <alice@example.com>');

        // Seed 505 entries + 1 expired (> 30 days old) and verify mark prunes to <= 500 & drops expired
        const entries: Record<string, unknown> = {
            'old:expired': {
                fingerprint: 'old:expired',
                action: 'ignored',
                firstSeenAt: '2020-01-01T00:00:00Z',
                lastSeenAt: '2020-01-01T00:00:00Z',
            },
        };
        const baseMs = Date.now() - 10_000_000;
        for (let i = 0; i < 505; i++) {
            const ts = new Date(baseMs + i * 1000).toISOString();
            entries[`fp:${i}`] = {
                fingerprint: `fp:${i}`,
                action: 'ignored',
                firstSeenAt: ts,
                lastSeenAt: ts,
            };
        }
        await writeFile(path.join(dataDir, 'proactive', 'mail-seen.json'), JSON.stringify({ version: 1, entries }), 'utf8');

        const markAfterSeed = await runProactive(['mail-watch', 'seen', 'mark', 'fp:newest', '--action', 'notified', '--json'], { dataDir });
        expect(markAfterSeed.code).toBe(0);
        const listAfterPrune = await runProactive(['mail-watch', 'seen', 'list', '--limit', '600', '--json'], { dataDir });
        const pruned = JSON.parse(listAfterPrune.stdout);
        expect(pruned.length).toBeLessThanOrEqual(500);
        expect(pruned.some((e: { fingerprint: string }) => e.fingerprint === 'old:expired')).toBe(false);
        expect(pruned.some((e: { fingerprint: string }) => e.fingerprint === 'fp:newest')).toBe(true);
    });
});
