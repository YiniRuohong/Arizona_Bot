import type express from 'express';
import * as fs from 'fs';
import * as path from 'path';
import * as epic from './core';
import type { EpicAmendOp, EpicCheckResultInput, EpicInitInput } from './types';

export interface EpicRouteDeps {
    spawn?: epic.EpicSpawn;
    resume?: (snapshot: epic.EpicSnapshot) => void;
    resolveThreadWorkspaceDir: (threadId: string) => string | null;
    broadcast: (type: string, data: Record<string, unknown>) => void;
}

export function registerEpicRoutes(app: express.Application, deps: EpicRouteDeps): void {
    const resolveRoot = (dir?: unknown, threadId?: unknown): string | null => {
        if (typeof dir === 'string' && dir.trim()) {
            const found = epic.findEpicRoot(dir);
            if (found) return found;
        }
        if (typeof threadId === 'string' && threadId.trim()) {
            const wsDir = deps.resolveThreadWorkspaceDir(threadId.trim());
            if (wsDir) return epic.findEpicRoot(wsDir) ?? wsDir;
        }
        if (typeof dir === 'string' && dir.trim() && fs.existsSync(dir)) {
            return path.resolve(dir);
        }
        return null;
    };

    const broadcastUpdate = (rootDir: string, threadId?: string) => {
        try {
            const snapshot = epic.getEpicSnapshot(rootDir);
            deps.broadcast('epic_update', {
                threadId: threadId || snapshot.ownerThreadId || null,
                workspacePath: rootDir,
                snapshot,
            });
        } catch (error) {
            console.error('[Epic] Failed to broadcast epic_update:', error);
        }
    };

    const handle = async (
        req: express.Request,
        res: express.Response,
        action: (rootDir: string, threadId?: string) => unknown,
        options?: { broadcast?: boolean; claimOwner?: boolean }
    ) => {
        const params = { ...req.query, ...(req.body ?? {}) } as Record<string, unknown>;
        try {
            const rootDir = resolveRoot(params.dir, params.threadId);
            if (!rootDir) {
                return res.status(400).json({ error: 'Cannot resolve a workspace — pass "dir" (workspace path) or "threadId".' });
            }
            const threadId = typeof params.threadId === 'string' && params.threadId.trim() ? params.threadId.trim() : undefined;
            if (req.method === 'POST' && /\/(init|freeze|dispatch|claim|submit|verify|converge|amend)$/.test(req.path)) {
                const live = epic.getEpicSnapshot(rootDir);
                if (live.automation && live.phase !== 'completed') throw new epic.EpicError('Automatic Epic owns this run. Use pause, resume or steer.', 409);
            }
            if (options?.claimOwner) epic.claimEpicOwnership(rootDir, threadId);
            const result = await action(rootDir, threadId);
            if (options?.broadcast !== false) broadcastUpdate(rootDir, threadId);
            return res.json(result);
        } catch (error) {
            if (error instanceof epic.EpicError) {
                return res.status(error.statusCode).json({ error: error.message });
            }
            console.error('[Epic] API error:', error);
            return res.status(500).json({ error: String(error) });
        }
    };

    app.get('/api/epic/template', (_req, res) => {
        res.json(epic.getEpicTemplate());
    });

    app.get('/api/epic', (req, res) => {
        handle(req, res, (rootDir, threadId) => (threadId ? epic.getEpicSnapshotForThread(rootDir, threadId) : epic.getEpicSnapshot(rootDir)), {
            broadcast: false,
        });
    });

    app.post('/api/epic/init', (req, res) => {
        handle(req, res, (rootDir, threadId) => {
            const owner = epic.getEpicSnapshot(rootDir).ownerThreadId;
            if (owner && threadId && owner !== threadId) throw new epic.EpicError('This epic belongs to another thread.', 409);
            return epic.initEpic(rootDir, (req.body?.epic ?? req.body) as EpicInitInput, {
                force: req.body?.force === true,
                ownerThreadId: threadId,
            });
        });
    });

    app.post('/api/epic/freeze', (req, res) => {
        handle(
            req,
            res,
            (rootDir, threadId) =>
                epic.freezeEpic(rootDir, typeof req.body?.spec === 'string' ? req.body.spec : '', {
                    ownerThreadId: threadId,
                }),
            { claimOwner: true }
        );
    });

    app.post('/api/epic/dispatch', (req, res) => {
        handle(req, res, (rootDir, threadId) => {
            if (!deps.spawn) throw new epic.EpicError('Lead service unavailable', 503);
            if (!threadId) throw new epic.EpicError('Run dispatch inside the owning Alma thread.', 409);
            return epic.dispatchEpic(rootDir, threadId, deps.spawn, req.body?.limit);
        });
    });

    app.post('/api/epic/claim', (req, res) => {
        handle(
            req,
            res,
            rootDir =>
                epic.claimEpicTask(rootDir, {
                    taskId: typeof req.body?.taskId === 'string' ? req.body.taskId : undefined,
                    workerLabel: typeof req.body?.workerLabel === 'string' ? req.body.workerLabel : undefined,
                }),
            { claimOwner: true }
        );
    });

    app.post('/api/epic/submit', (req, res) => {
        handle(
            req,
            res,
            rootDir =>
                epic.submitEpicTask(rootDir, String(req.body?.taskId ?? ''), typeof req.body?.report === 'string' ? req.body.report : '', req.body?.attempt),
            { claimOwner: true }
        );
    });

    app.post('/api/epic/verify', (req, res) => {
        handle(
            req,
            res,
            rootDir => epic.verifyEpicTask(rootDir, String(req.body?.taskId ?? ''), (req.body?.checks ?? []) as EpicCheckResultInput[], req.body?.attempt),
            { claimOwner: true }
        );
    });

    app.post('/api/epic/pause', (req, res) => {
        handle(req, res, rootDir => epic.pauseEpic(rootDir, typeof req.body?.reason === 'string' ? req.body.reason : undefined), { claimOwner: true });
    });

    app.post('/api/epic/resume', (req, res) => {
        handle(
            req,
            res,
            rootDir => {
                const snapshot = epic.resumeEpic(rootDir);
                deps.resume?.(snapshot);
                return snapshot;
            },
            { claimOwner: true }
        );
    });

    app.post('/api/epic/steer', (req, res) => {
        handle(req, res, rootDir => epic.steerEpic(rootDir, typeof req.body?.direction === 'string' ? req.body.direction : ''), { claimOwner: true });
    });

    app.post('/api/epic/amend', (req, res) => {
        handle(
            req,
            res,
            rootDir => epic.amendEpic(rootDir, (req.body?.ops ?? []) as EpicAmendOp[], typeof req.body?.reason === 'string' ? req.body.reason : undefined),
            { claimOwner: true }
        );
    });

    app.post('/api/epic/converge', (req, res) => {
        handle(
            req,
            res,
            rootDir =>
                epic.convergeEpic(
                    rootDir,
                    Array.isArray(req.body?.baselineResults) ? (req.body.baselineResults as EpicCheckResultInput[]) : undefined,
                    typeof req.body?.summary === 'string' ? req.body.summary : undefined,
                    { allowEscalated: req.body?.allowEscalated === true }
                ),
            { claimOwner: true }
        );
    });

    app.post('/api/epic/archive', (req, res) => {
        handle(req, res, rootDir => epic.archiveEpic(rootDir), { claimOwner: true });
    });

    app.delete('/api/epic', (req, res) => {
        handle(req, res, rootDir => epic.deleteEpic(rootDir), { claimOwner: true });
    });
}
