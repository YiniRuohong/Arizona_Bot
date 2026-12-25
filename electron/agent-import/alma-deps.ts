import crypto from 'node:crypto';
import { pickAutomatedTurnModel } from '../automated-turn-model';
import { databaseService } from '../database-sqlite';
import type { ImporterDeps, PersistImportedThreadInput } from './importer';
import { AgentImportRegistry } from './registry';
import type { AgentId } from './types';

function readImportedMapFromDb(): Map<string, string> {
    const map = new Map<string, string>();
    try {
        const threads = databaseService.getAllThreads();
        for (const t of threads) {
            const imp = t.metadata?.importedFrom;
            if (imp && typeof imp.agent === 'string' && typeof imp.sessionId === 'string') {
                const key = AgentImportRegistry.importKey(imp.agent as AgentId, imp.sessionId);
                if (!map.has(key)) {
                    map.set(key, t.id);
                }
            }
        }
    } catch {
        // Ignore if db is not ready
    }
    return map;
}

async function resolveDefaultAlmaModel(): Promise<string | null> {
    try {
        const settingsRow = databaseService.getSettings();
        let defaultModel: string | null = null;
        if (settingsRow?.settingsData) {
            try {
                const parsed = JSON.parse(settingsRow.settingsData) as { chat?: { defaultModel?: string } };
                if (typeof parsed.chat?.defaultModel === 'string') {
                    defaultModel = parsed.chat.defaultModel;
                }
            } catch {}
        }

        const providers = databaseService.getAllProviders().filter(p => p.enabled !== false);
        const enabledModels: string[] = [];
        for (const p of providers) {
            const models = Array.isArray(p.models) ? p.models : [];
            for (const m of models) {
                if (typeof m === 'string' && m.trim()) {
                    enabledModels.push(`${p.id}:${m}`);
                }
            }
        }

        const pick = await pickAutomatedTurnModel({
            defaultModel,
            recentThreadModels: () => databaseService.getAllThreads().slice(0, 20).map(t => t.model),
            enabledModels: () => enabledModels,
            resolveUnprefixed: modelId => enabledModels.find(em => em.endsWith(`:${modelId}`)) ?? null,
        });
        return pick?.model ?? null;
    } catch {
        return null;
    }
}

function persistImportedThreadAtomic(input: PersistImportedThreadInput) {
    const sqlite = databaseService.getSqlite();
    if (!sqlite) {
        throw new Error('Database not initialized');
    }

    const threadId = crypto.randomUUID();
    const tx = sqlite.transaction(() => {
        sqlite
            .prepare(
                `INSERT INTO chat_threads (
                    id, title, model, tools, workspace_id, skill_ids, metadata, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
                threadId,
                input.title,
                input.model,
                JSON.stringify(input.tools),
                input.workspaceId,
                JSON.stringify(input.skillIds),
                JSON.stringify(input.metadata),
                input.createdAt,
                input.updatedAt
            );

        const insMsg = sqlite.prepare(
            `INSERT INTO chat_messages (
                id, thread_id, parent_id, slot_id, depth, message, timestamp, metadata, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        for (const msg of input.messages) {
            insMsg.run(
                msg.id,
                threadId,
                msg.parentId,
                msg.slotId,
                msg.depth,
                JSON.stringify(msg.message),
                msg.timestamp,
                JSON.stringify({ source: 'agent-import' }),
                msg.timestamp,
                msg.timestamp
            );
        }
    });

    tx();

    const hydrated = databaseService.getThreadById(threadId);
    return (
        hydrated ?? {
            id: threadId,
            title: input.title,
            workspaceId: input.workspaceId,
            model: input.model,
            metadata: input.metadata,
        }
    );
}

export function createAlmaAgentImportDeps(
    broadcast: (event: string, payload: unknown) => void,
    registry: AgentImportRegistry = new AgentImportRegistry()
): ImporterDeps {
    return {
        registry,
        getImportedMap: readImportedMapFromDb,
        resolveDefaultModel: resolveDefaultAlmaModel,
        findWorkspaceByPath: resolvedPath => databaseService.getWorkspaceByPath(resolvedPath, null),
        createWorkspace: data => databaseService.createWorkspace({ path: data.path, name: data.name }),
        persistImportedThread: persistImportedThreadAtomic,
        broadcast,
    };
}
