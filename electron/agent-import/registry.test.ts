import { describe, expect, it, vi } from 'vitest';
import { AgentImportRegistry } from './registry';
import type { AgentSessionAdapter, ExternalSessionDetail, ExternalSessionSummary } from './types';

function makeMockAdapter(
    id: AgentSessionAdapter['id'],
    name: string,
    sessions: ExternalSessionSummary[],
    opts?: { available?: boolean; throwOnList?: boolean }
): AgentSessionAdapter & { listSpy: ReturnType<typeof vi.fn> } {
    const listSpy = vi.fn(async () => {
        if (opts?.throwOnList) throw new Error('disk busy');
        return sessions;
    });
    return {
        id,
        name,
        defaultDataPath: `/mock/${id}`,
        listSpy,
        isAvailable: async () => opts?.available ?? true,
        listSessions: listSpy,
        readSession: async (sessionId: string): Promise<ExternalSessionDetail | null> => {
            const found = sessions.find(s => s.sessionId === sessionId);
            if (!found) return null;
            return { ...found, messages: [{ role: 'user', text: found.title, timestamp: found.createdAt }] };
        },
    };
}

describe('AgentImportRegistry', () => {
    it('scans adapters in parallel, tolerates adapter failures, and caches results for TTL', async () => {
        const a1 = makeMockAdapter('claude-code', 'Claude Code', [
            {
                agent: 'claude-code',
                sessionId: 'c1',
                title: 'Refactor auth',
                cwd: '/repo/auth',
                createdAt: '2026-12-24T10:00:00Z',
                updatedAt: '2026-12-25T10:00:00Z',
                sourcePath: '/mock/claude/c1.jsonl',
            },
        ]);
        const a2 = makeMockAdapter('codex', 'Codex', [], { throwOnList: true });
        const a3 = makeMockAdapter('zcode', 'ZCode', [], { available: false });

        const registry = new AgentImportRegistry([a1, a2, a3], 15_000);
        const sources = await registry.listSources();

        expect(sources).toEqual([
            { id: 'claude-code', name: 'Claude Code', detected: true, sessionCount: 1, dataPath: '/mock/claude-code' },
            { id: 'codex', name: 'Codex', detected: true, sessionCount: 0, dataPath: '/mock/codex' },
            { id: 'zcode', name: 'ZCode', detected: false, sessionCount: 0, dataPath: '/mock/zcode' },
        ]);
        expect(a1.listSpy).toHaveBeenCalledTimes(1);

        // Cached call does not re-scan
        await registry.listSessions();
        expect(a1.listSpy).toHaveBeenCalledTimes(1);

        // Explicit refresh busts cache
        await registry.listSessions({ refresh: true });
        expect(a1.listSpy).toHaveBeenCalledTimes(2);
    });

    it('filters by agent and search query, sorts by updatedAt desc, limits, and annotates importedThreadId', async () => {
        const a1 = makeMockAdapter('claude-code', 'Claude Code', [
            {
                agent: 'claude-code',
                sessionId: 'c1',
                title: 'Fix login bug',
                cwd: '/repo/frontend',
                createdAt: '2026-12-24T10:00:00Z',
                updatedAt: '2026-12-25T08:00:00Z',
                sourcePath: '/mock/c1',
            },
            {
                agent: 'claude-code',
                sessionId: 'c2',
                title: 'Database migration',
                cwd: '/repo/backend',
                createdAt: '2026-12-24T10:00:00Z',
                updatedAt: '2026-12-25T12:00:00Z',
                sourcePath: '/mock/c2',
            },
        ]);
        const a2 = makeMockAdapter('codex', 'Codex', [
            {
                agent: 'codex',
                sessionId: 'x1',
                title: 'Backend rate limiter',
                cwd: '/repo/api',
                createdAt: '2026-12-24T10:00:00Z',
                updatedAt: '2026-12-25T14:00:00Z',
                sourcePath: '/mock/x1',
            },
        ]);

        const registry = new AgentImportRegistry([a1, a2], 15_000);
        const importedMap = new Map<string, string>([[AgentImportRegistry.importKey('codex', 'x1'), 'thread-999']]);

        const all = await registry.listSessions({ importedMap });
        expect(all.map(s => s.sessionId)).toEqual(['x1', 'c2', 'c1']);
        expect(all[0].importedThreadId).toBe('thread-999');
        expect(all[1].importedThreadId).toBeUndefined();

        const filtered = await registry.listSessions({ query: 'BACKEND', importedMap });
        expect(filtered.map(s => s.sessionId)).toEqual(['x1', 'c2']);

        const claudeOnly = await registry.listSessions({ agent: 'claude-code', limit: 1 });
        expect(claudeOnly.map(s => s.sessionId)).toEqual(['c2']);
    });

    it('does not cache failed adapter scans as empty for TTL', async () => {
        let shouldFail = true;
        const flaky: AgentSessionAdapter = {
            id: 'minimax-code',
            name: 'MiniMax Code',
            defaultDataPath: '/mock/mm',
            isAvailable: async () => true,
            listSessions: async () => {
                if (shouldFail) throw new Error('SQLITE_BUSY');
                return [
                    {
                        agent: 'minimax-code',
                        sessionId: 'm1',
                        title: 'Recovered session',
                        createdAt: '2026-12-25T10:00:00Z',
                        updatedAt: '2026-12-25T11:00:00Z',
                        sourcePath: '/mock/mm',
                    },
                ];
            },
            readSession: async () => null,
        };

        const registry = new AgentImportRegistry([flaky], 15_000);
        expect(await registry.listSessions()).toEqual([]);

        shouldFail = false;
        const recovered = await registry.listSessions();
        expect(recovered.map(s => s.sessionId)).toEqual(['m1']);
    });
});
