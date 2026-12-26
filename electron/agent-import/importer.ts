import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeExternalMessages, type NormalizedAlmaMessage } from './normalize';
import { AgentImportRegistry } from './registry';
import type { AgentId, ImportedFromMetadata } from './types';

export interface WorkspaceCandidate {
    id: string;
    path: string;
    name?: string;
    archivedAt?: string | null;
    isTemporary?: boolean | null;
    showInList?: boolean | null;
}

export interface PersistImportedThreadInput {
    title: string;
    model: string | null;
    workspaceId: string | null;
    tools: '__auto__';
    skillIds: '__auto_skill__';
    createdAt: string;
    updatedAt: string;
    metadata: {
        importedFrom: ImportedFromMetadata;
        activePath: string[];
    };
    messages: NormalizedAlmaMessage[];
}

export interface ImporterDeps {
    registry: AgentImportRegistry;
    homeDir?: string;
    getImportedMap: () => Map<string, string>;
    resolveDefaultModel: () => Promise<string | null>;
    findWorkspaceByPath: (resolvedPath: string) => WorkspaceCandidate | undefined;
    createWorkspace: (data: { path: string; name: string }) => WorkspaceCandidate;
    ensureWorkspaceVisible?: (workspaceId: string) => WorkspaceCandidate | undefined;
    persistImportedThread: (input: PersistImportedThreadInput) => {
        id: string;
        title: string;
        workspaceId: string | null;
        model: string | null;
        metadata: Record<string, unknown>;
    };
    broadcast: (event: string, payload: unknown) => void;
}

export interface ImportBatchItem {
    agent: AgentId;
    sessionId: string;
}

export interface ImportBatchResult {
    imported: Array<{
        agent: AgentId;
        sessionId: string;
        threadId: string;
        title: string;
        messageCount: number;
        workspaceId: string | null;
    }>;
    skipped: Array<{
        agent: AgentId;
        sessionId: string;
        existingThreadId: string;
    }>;
    errors: Array<{
        agent: AgentId;
        sessionId: string;
        error: string;
    }>;
}

function isPathInside(target: string, base: string): boolean {
    const rel = path.relative(base, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function tryRealpath(p: string): string {
    try {
        return fs.realpathSync(p);
    } catch {
        return path.resolve(p);
    }
}

export function isSafeProjectWorkspacePath(rawPath: string | undefined, homeDir: string = os.homedir()): string | null {
    if (!rawPath || !rawPath.trim()) return null;

    let resolved: string;
    try {
        const stat = fs.statSync(path.resolve(rawPath.trim()));
        if (!stat.isDirectory()) return null;
        resolved = fs.realpathSync(path.resolve(rawPath.trim()));
    } catch {
        return null;
    }

    const resolvedHome = tryRealpath(homeDir);
    const rootDir = path.parse(resolved).root;

    if (resolved === rootDir || resolved === resolvedHome) return null;

    const tmpDirs = new Set<string>([
        tryRealpath(os.tmpdir()),
        tryRealpath('/tmp'),
        '/private/tmp',
        '/var/folders',
        '/private/var/folders',
    ]);
    for (const tmp of tmpDirs) {
        if (resolved === tmp) return null;
        if (isPathInside(resolved, tmp) && !isPathInside(resolved, resolvedHome)) return null;
    }

    // Reject internal agent scratch workspaces
    const scratchRoots = [
        path.join(resolvedHome, '.minimax', 'sessions'),
        path.join(resolvedHome, '.claude'),
        path.join(resolvedHome, '.codex'),
        path.join(resolvedHome, '.gemini'),
        path.join(resolvedHome, '.zcode'),
    ];
    for (const sr of scratchRoots) {
        if (isPathInside(resolved, sr)) return null;
    }

    return resolved;
}

export async function importAgentSessions(
    deps: ImporterDeps,
    items: ImportBatchItem[],
    mode: 'skip' | 'duplicate' = 'duplicate'
): Promise<ImportBatchResult> {
    const result: ImportBatchResult = { imported: [], skipped: [], errors: [] };
    if (!items || items.length === 0) return result;

    const importedMap = deps.getImportedMap();
    const defaultModel = await deps.resolveDefaultModel();
    const homeDir = deps.homeDir ?? os.homedir();

    for (const item of items) {
        const key = AgentImportRegistry.importKey(item.agent, item.sessionId);
        const existingThreadId = importedMap.get(key);
        if (mode === 'skip' && existingThreadId) {
            result.skipped.push({ agent: item.agent, sessionId: item.sessionId, existingThreadId });
            continue;
        }

        try {
            const detail = await deps.registry.readSession(item.agent, item.sessionId);
            if (!detail) {
                result.errors.push({ agent: item.agent, sessionId: item.sessionId, error: 'Session not found' });
                continue;
            }

            const normalized = normalizeExternalMessages(detail.messages);
            if (normalized.length === 0) {
                result.errors.push({ agent: item.agent, sessionId: item.sessionId, error: 'Session has no importable messages' });
                continue;
            }

            let workspaceId: string | null = null;
            const safeCwd = isSafeProjectWorkspacePath(detail.cwd, homeDir);
            if (safeCwd) {
                const existingWs = deps.findWorkspaceByPath(safeCwd);
                if (existingWs) {
                    if (!existingWs.archivedAt && !existingWs.isTemporary) {
                        workspaceId = existingWs.id;
                        if (existingWs.showInList === false && deps.ensureWorkspaceVisible) {
                            const updated = deps.ensureWorkspaceVisible(existingWs.id);
                            if (updated) {
                                deps.broadcast('workspace_updated', updated);
                            }
                        }
                    }
                    // If archived or temporary, deliberately leave workspaceId = null
                } else {
                    const createdWs = deps.createWorkspace({
                        path: safeCwd,
                        name: path.basename(safeCwd) || safeCwd,
                    });
                    workspaceId = createdWs.id;
                    deps.broadcast('workspace_created', createdWs);
                }
            }

            const nowIso = new Date().toISOString();
            const importedFrom: ImportedFromMetadata = {
                agent: detail.agent,
                sessionId: detail.sessionId,
                sourcePath: detail.sourcePath,
                importedAt: nowIso,
                originalModel: detail.model,
                cwd: detail.cwd,
            };

            const persisted = deps.persistImportedThread({
                title: detail.title,
                model: defaultModel,
                workspaceId,
                tools: '__auto__',
                skillIds: '__auto_skill__',
                createdAt: detail.createdAt || nowIso,
                updatedAt: nowIso,
                metadata: {
                    importedFrom,
                    activePath: normalized.map(m => m.id),
                },
                messages: normalized,
            });

            importedMap.set(key, persisted.id);
            deps.broadcast('thread_created', persisted);

            result.imported.push({
                agent: detail.agent,
                sessionId: detail.sessionId,
                threadId: persisted.id,
                title: detail.title,
                messageCount: normalized.length,
                workspaceId,
            });
        } catch (err) {
            result.errors.push({
                agent: item.agent,
                sessionId: item.sessionId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return result;
}
