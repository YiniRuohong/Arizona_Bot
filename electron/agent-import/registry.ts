import { createAntigravityAdapter } from './adapters/antigravity';
import { createClaudeCodeAdapter } from './adapters/claude-code';
import { createCodexAdapter } from './adapters/codex';
import { createMinimaxCodeAdapter } from './adapters/minimax-code';
import { createZCodeAdapter } from './adapters/zcode';
import type {
    AgentId,
    AgentSessionAdapter,
    AgentSourceInfo,
    ExternalSessionDetail,
    ExternalSessionSummary,
} from './types';

interface CacheEntry {
    detected: boolean;
    sessions: ExternalSessionSummary[];
    fetchedAt: number;
}

export function createDefaultAgentAdapters(): AgentSessionAdapter[] {
    return [
        createClaudeCodeAdapter(),
        createCodexAdapter(),
        createAntigravityAdapter(),
        createMinimaxCodeAdapter(),
        createZCodeAdapter(),
    ];
}

export class AgentImportRegistry {
    private readonly adapters: Map<AgentId, AgentSessionAdapter>;
    private readonly cache = new Map<AgentId, CacheEntry>();
    private readonly cacheTtlMs: number;

    constructor(adapters: AgentSessionAdapter[] = createDefaultAgentAdapters(), cacheTtlMs: number = 15_000) {
        this.adapters = new Map(adapters.map(a => [a.id, a]));
        this.cacheTtlMs = cacheTtlMs;
    }

    static importKey(agent: AgentId, sessionId: string): string {
        return `${agent}:${sessionId}`;
    }

    private async scanAdapter(adapter: AgentSessionAdapter, refresh: boolean): Promise<CacheEntry> {
        const now = Date.now();
        const cached = this.cache.get(adapter.id);
        if (!refresh && cached && now - cached.fetchedAt < this.cacheTtlMs) {
            return cached;
        }

        let detected = false;
        let sessions: ExternalSessionSummary[] = [];
        try {
            detected = await adapter.isAvailable();
            if (detected) {
                sessions = await adapter.listSessions();
            }
        } catch {
            // Do not cache transient scan failures (e.g. SQLITE_BUSY) as 0 sessions.
            return cached ?? { detected, sessions: [], fetchedAt: 0 };
        }

        const entry: CacheEntry = { detected, sessions, fetchedAt: now };
        this.cache.set(adapter.id, entry);
        return entry;
    }

    async listSources(opts?: { refresh?: boolean }): Promise<AgentSourceInfo[]> {
        const refresh = Boolean(opts?.refresh);
        const adapters = Array.from(this.adapters.values());
        const entries = await Promise.all(adapters.map(a => this.scanAdapter(a, refresh)));
        return adapters.map((adapter, idx) => ({
            id: adapter.id,
            name: adapter.name,
            detected: entries[idx].detected,
            sessionCount: entries[idx].sessions.length,
            dataPath: adapter.defaultDataPath,
        }));
    }

    async listSessions(opts?: {
        agent?: AgentId | 'all';
        query?: string;
        limit?: number;
        refresh?: boolean;
        importedMap?: Map<string, string>;
    }): Promise<ExternalSessionSummary[]> {
        const refresh = Boolean(opts?.refresh);
        const targetAdapters =
            opts?.agent && opts.agent !== 'all'
                ? [this.adapters.get(opts.agent)].filter((a): a is AgentSessionAdapter => Boolean(a))
                : Array.from(this.adapters.values());

        const entries = await Promise.all(targetAdapters.map(a => this.scanAdapter(a, refresh)));
        let combined = entries.flatMap(e => e.sessions);

        const q = (opts?.query ?? '').trim().toLowerCase();
        if (q) {
            combined = combined.filter(
                s =>
                    s.title.toLowerCase().includes(q) ||
                    (s.cwd && s.cwd.toLowerCase().includes(q)) ||
                    s.sessionId.toLowerCase().includes(q)
            );
        }

        combined.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

        if (opts?.limit && opts.limit > 0) {
            combined = combined.slice(0, opts.limit);
        }

        const importedMap = opts?.importedMap;
        return combined.map(s => ({
            ...s,
            importedThreadId: importedMap?.get(AgentImportRegistry.importKey(s.agent, s.sessionId)),
        }));
    }

    async readSession(agent: AgentId, sessionId: string): Promise<ExternalSessionDetail | null> {
        const adapter = this.adapters.get(agent);
        if (!adapter) return null;
        try {
            return await adapter.readSession(sessionId);
        } catch {
            return null;
        }
    }
}
