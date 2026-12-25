import type express from 'express';
import { importAgentSessions, type ImportBatchItem, type ImporterDeps } from './importer';
import { normalizeExternalMessages } from './normalize';
import { ALL_AGENT_IDS, type AgentId } from './types';

export function isLoopbackAddress(addr: string | undefined): boolean {
    if (!addr) return false;
    const normalized = addr.trim().toLowerCase();
    return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

function isValidAgentId(value: unknown): value is AgentId {
    return typeof value === 'string' && (ALL_AGENT_IDS as readonly string[]).includes(value);
}

export function registerAgentImportRoutes(app: express.Express, deps: ImporterDeps): void {
    const loopbackOnly: express.RequestHandler = (req, res, next) => {
        if (!isLoopbackAddress(req.socket?.remoteAddress) || req.headers['x-alma-phone-proof']) {
            res.status(403).json({ error: 'Agent import is restricted to local desktop loopback requests' });
            return;
        }
        next();
    };

    app.get('/api/agent-import/sources', loopbackOnly, async (req, res) => {
        try {
            const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
            const sources = await deps.registry.listSources({ refresh });
            res.json({ sources });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    app.get('/api/agent-import/sessions', loopbackOnly, async (req, res) => {
        try {
            const rawAgent = typeof req.query.agent === 'string' ? req.query.agent : 'all';
            const agent: AgentId | 'all' = rawAgent === 'all' || isValidAgentId(rawAgent) ? rawAgent : 'all';
            const query = typeof req.query.q === 'string' ? req.query.q : undefined;
            const limitNum = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 200;
            const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(limitNum, 500) : 200;
            const refresh = req.query.refresh === '1' || req.query.refresh === 'true';

            const sessions = await deps.registry.listSessions({
                agent,
                query,
                limit,
                refresh,
                importedMap: deps.getImportedMap(),
            });
            res.json({ sessions });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    app.get('/api/agent-import/sessions/:agent/:sessionId/preview', loopbackOnly, async (req, res) => {
        try {
            const { agent, sessionId } = req.params;
            if (!isValidAgentId(agent) || !sessionId) {
                res.status(400).json({ error: 'Invalid agent or sessionId' });
                return;
            }
            const detail = await deps.registry.readSession(agent, sessionId);
            if (!detail) {
                res.status(404).json({ error: 'Session not found' });
                return;
            }
            const normalized = normalizeExternalMessages(detail.messages);
            const previewMessages = normalized.slice(0, 6).map(m => ({
                role: m.message.role,
                timestamp: m.timestamp,
                text: m.message.parts
                    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
                    .map(p => p.text)
                    .join('\n')
                    .slice(0, 600),
            }));
            res.json({
                agent: detail.agent,
                sessionId: detail.sessionId,
                title: detail.title,
                cwd: detail.cwd,
                model: detail.model,
                createdAt: detail.createdAt,
                updatedAt: detail.updatedAt,
                totalMessages: normalized.length,
                previewMessages,
            });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    app.post('/api/agent-import/import', loopbackOnly, async (req, res) => {
        try {
            const body = req.body as { items?: unknown; mode?: unknown } | undefined;
            if (!body || !Array.isArray(body.items) || body.items.length === 0) {
                res.status(400).json({ error: 'items must be a non-empty array' });
                return;
            }
            const items: ImportBatchItem[] = [];
            for (const raw of body.items) {
                if (!raw || typeof raw !== 'object') continue;
                const obj = raw as Record<string, unknown>;
                if (isValidAgentId(obj.agent) && typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
                    items.push({ agent: obj.agent, sessionId: obj.sessionId.trim() });
                }
            }
            if (items.length === 0) {
                res.status(400).json({ error: 'No valid import items provided' });
                return;
            }
            const mode: 'skip' | 'duplicate' = body.mode === 'skip' ? 'skip' : 'duplicate';
            const result = await importAgentSessions(deps, items, mode);
            res.json(result);
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });
}
