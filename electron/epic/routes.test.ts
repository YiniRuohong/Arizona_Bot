import express from 'express';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerEpicRoutes } from './routes';

function reqJson(
    baseUrl: string,
    method: string,
    urlPath: string,
    body?: unknown
): Promise<{ status: number; data: any }> {
    return new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : undefined;
        const req = http.request(
            `${baseUrl}${urlPath}`,
            {
                method,
                headers: payload
                    ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
                    : undefined,
            },
            res => {
                let raw = '';
                res.on('data', chunk => {
                    raw += chunk;
                });
                res.on('end', () => {
                    try {
                        resolve({ status: res.statusCode ?? 0, data: raw ? JSON.parse(raw) : null });
                    } catch {
                        resolve({ status: res.statusCode ?? 0, data: raw });
                    }
                });
            }
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

describe('electron/epic REST routes', () => {
    let dir: string;
    let server: http.Server;
    let baseUrl: string;
    let broadcasts: Array<{ type: string; data: any }>;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-epic-routes-'));
        broadcasts = [];
        const app = express();
        app.use(express.json());
        registerEpicRoutes(app, {
            resolveThreadWorkspaceDir: threadId => (threadId === 'thread-1' || threadId === 'thread-2' ? dir : null),
            broadcast: (type, data) => broadcasts.push({ type, data }),
        });
        server = await new Promise<http.Server>(resolve => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('returns 400 when workspace cannot be resolved', async () => {
        const res = await reqJson(baseUrl, 'GET', '/api/epic');
        expect(res.status).toBe(400);
    });

    it('runs init -> freeze -> claim -> submit -> verify -> pause -> resume -> converge and emits epic_update', async () => {
        const tpl = await reqJson(baseUrl, 'GET', '/api/epic/template');
        expect(tpl.status).toBe(200);
        expect(tpl.data.milestones.length).toBeGreaterThan(0);

        const initRes = await reqJson(baseUrl, 'POST', '/api/epic/init', {
            threadId: 'thread-1',
            epic: tpl.data,
        });
        expect(initRes.status).toBe(200);
        expect(initRes.data.phase).toBe('freeze');
        expect(broadcasts.at(-1)?.type).toBe('epic_update');
        expect(broadcasts.at(-1)?.data.threadId).toBe('thread-1');

        // Thread isolation check
        const other = await reqJson(baseUrl, 'GET', '/api/epic?threadId=thread-2');
        expect(other.status).toBe(200);
        expect(other.data.exists).toBe(false);

        const freezeRes = await reqJson(baseUrl, 'POST', '/api/epic/freeze', {
            threadId: 'thread-1',
            spec: '# Frozen Spec',
        });
        expect(freezeRes.status).toBe(200);
        expect(freezeRes.data.phase).toBe('build');

        const pauseRes = await reqJson(baseUrl, 'POST', '/api/epic/pause', {
            threadId: 'thread-1',
            reason: 'Hold',
        });
        expect(pauseRes.status).toBe(200);
        expect(pauseRes.data.paused).toBe(true);

        const blockedClaim = await reqJson(baseUrl, 'POST', '/api/epic/claim', { threadId: 'thread-1' });
        expect(blockedClaim.status).toBe(409);

        await reqJson(baseUrl, 'POST', '/api/epic/resume', { threadId: 'thread-1' });

        const claimRes = await reqJson(baseUrl, 'POST', '/api/epic/claim', {
            threadId: 'thread-1',
            workerLabel: 'agent-1',
        });
        expect(claimRes.status).toBe(200);
        expect(claimRes.data.task.id).toBe('T1');

        const submitRes = await reqJson(baseUrl, 'POST', '/api/epic/submit', {
            threadId: 'thread-1',
            taskId: 'T1',
            report: 'Done T1',
        });
        expect(submitRes.status).toBe(200);

        const verifyRes = await reqJson(baseUrl, 'POST', '/api/epic/verify', {
            threadId: 'thread-1',
            taskId: 'T1',
            checks: [{ name: 'unit', command: 'vitest', passed: true, exitCode: 0, summary: 'ok' }],
        });
        expect(verifyRes.status).toBe(200);
        expect(verifyRes.data.progress.done).toBe(1);

        const convRes = await reqJson(baseUrl, 'POST', '/api/epic/converge', {
            threadId: 'thread-1',
            summary: 'Shipped',
        });
        expect(convRes.status).toBe(200);
        expect(convRes.data.phase).toBe('completed');
    });

    it('handles POST /api/epic/steer and POST /api/epic/amend with epic_update broadcasts', async () => {
        const tpl = await reqJson(baseUrl, 'GET', '/api/epic/template');
        await reqJson(baseUrl, 'POST', '/api/epic/init', { threadId: 'thread-1', epic: tpl.data });
        await reqJson(baseUrl, 'POST', '/api/epic/freeze', { threadId: 'thread-1', spec: '# Spec' });

        const steerRes = await reqJson(baseUrl, 'POST', '/api/epic/steer', {
            threadId: 'thread-1',
            direction: 'Focus on zero-downtime rollout',
        });
        expect(steerRes.status).toBe(200);
        expect(steerRes.data.revision).toBe(2);
        expect(broadcasts.at(-1)?.type).toBe('epic_update');

        const amendRes = await reqJson(baseUrl, 'POST', '/api/epic/amend', {
            threadId: 'thread-1',
            reason: 'Skip T1 and add T2',
            ops: [
                { op: 'skip_task', taskId: 'T1', reason: 'Replaced' },
                {
                    op: 'add_task',
                    milestoneId: 'M1',
                    task: { id: 'T2', title: 'Zero-downtime switch', instructions: 'Implement switch' },
                },
            ],
        });
        expect(amendRes.status).toBe(200);
        expect(amendRes.data.revision).toBe(3);
        expect(amendRes.data.milestones[0].tasks.length).toBe(2);
    });
});
