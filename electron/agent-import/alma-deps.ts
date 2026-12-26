import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pickAutomatedTurnModel } from '../automated-turn-model';
import { databaseService } from '../database-sqlite';
import type { ImporterDeps, PersistImportedThreadInput, WorkspaceCandidate } from './importer';
import { AgentImportRegistry } from './registry';
import type { AgentId } from './types';

function readImportedMapFromDb(): Map<string, string> {
    const map = new Map<string, string>();
    try {
        const sqlite = databaseService.getSqlite();
        if (!sqlite) return map;
        const rows = sqlite
            .prepare(
                `SELECT id,
                        json_extract(metadata, '$.importedFrom.agent') AS agent,
                        json_extract(metadata, '$.importedFrom.sessionId') AS sessionId
                 FROM chat_threads
                 WHERE json_extract(metadata, '$.importedFrom.sessionId') IS NOT NULL
                 ORDER BY updated_at DESC`
            )
            .all() as Array<{ id: string; agent: string | null; sessionId: string | null }>;
        for (const r of rows) {
            if (r.agent && r.sessionId) {
                const key = AgentImportRegistry.importKey(r.agent as AgentId, r.sessionId);
                if (!map.has(key)) {
                    map.set(key, r.id);
                }
            }
        }
    } catch {
        // Ignore if db is not ready
    }
    return map;
}

function readRecentThreadModels(): Array<string | null> {
    try {
        const sqlite = databaseService.getSqlite();
        if (!sqlite) return [];
        const rows = sqlite
            .prepare(
                `SELECT model FROM chat_threads
                 WHERE model IS NOT NULL AND trim(model) <> ''
                 ORDER BY updated_at DESC
                 LIMIT 20`
            )
            .all() as Array<{ model: string | null }>;
        return rows.map(r => r.model);
    } catch {
        return [];
    }
}

function normalizeRealPath(p: string): string {
    try {
        return fs.realpathSync(p);
    } catch {
        return path.resolve(p);
    }
}

function findWorkspacePreferActive(resolvedPath: string): WorkspaceCandidate | undefined {
    const all = databaseService.getAllWorkspaces({
        includeHiddenTemporary: true,
        includeWorktrees: true,
        includeArchived: true,
    });
    const target = normalizeRealPath(resolvedPath);
    const matches = all.filter(w => !w.remoteHostId && normalizeRealPath(w.path) === target);
    if (matches.length === 0) return undefined;
    // Prefer an active, non-temporary workspace if multiple rows share the same path.
    const active = matches.find(w => !w.archivedAt && !w.isTemporary);
    return active ?? matches[0];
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
            recentThreadModels: readRecentThreadModels,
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
        findWorkspaceByPath: findWorkspacePreferActive,
        createWorkspace: data => databaseService.createWorkspace({ path: data.path, name: data.name, showInList: true }),
        ensureWorkspaceVisible: workspaceId => databaseService.updateWorkspace(workspaceId, { showInList: true }),
        persistImportedThread: persistImportedThreadAtomic,
        broadcast,
    };
}
