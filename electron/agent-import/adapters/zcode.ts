import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
    AgentSessionAdapter,
    ExternalSessionDetail,
    ExternalSessionSummary,
    ExternalToolCall,
    ExternalTurnItem,
} from '../types';
import { deriveTitle, safeJsonParse, summarizeToolInput } from './jsonl-utils';

interface ZCodeSessionRow {
    id: string;
    title: string | null;
    directory: string | null;
    path: string | null;
    owner_project_path: string | null;
    time_created: number | null;
    time_updated: number | null;
}

interface ZCodeMessageRow {
    id: string;
    time_created: number | null;
    data: string;
}

interface ZCodePartRow {
    message_id: string;
    data: string;
}

function msToIso(ms: number | null | undefined, fallback: string): string {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
        return new Date(ms).toISOString();
    }
    return fallback;
}

function openReadOnly(dbPath: string): Database.Database | null {
    if (!fs.existsSync(dbPath)) return null;
    try {
        return new Database(dbPath, { readonly: true, fileMustExist: true });
    } catch {
        return null;
    }
}

export function createZCodeAdapter(
    dbPath: string = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite')
): AgentSessionAdapter {
    return {
        id: 'zcode',
        name: 'ZCode',
        defaultDataPath: dbPath,

        async isAvailable(): Promise<boolean> {
            return fs.existsSync(dbPath);
        },

        async listSessions(): Promise<ExternalSessionSummary[]> {
            const db = openReadOnly(dbPath);
            if (!db) return [];
            try {
                const rows = db
                    .prepare(
                        `SELECT id, title, directory, path, owner_project_path, time_created, time_updated
                         FROM session
                         WHERE time_deleted IS NULL
                         ORDER BY time_updated DESC`
                    )
                    .all() as ZCodeSessionRow[];

                const nowIso = new Date().toISOString();
                return rows.map(row => {
                    const updatedAt = msToIso(row.time_updated, nowIso);
                    const createdAt = msToIso(row.time_created, updatedAt);
                    const cwd = (row.directory || row.path || row.owner_project_path || undefined) ?? undefined;
                    return {
                        agent: 'zcode',
                        sessionId: row.id,
                        title: deriveTitle(row.title || undefined, `ZCode (${row.id.slice(0, 10)})`),
                        cwd,
                        createdAt,
                        updatedAt,
                        sourcePath: dbPath,
                    };
                });
            } catch {
                return [];
            } finally {
                try {
                    db.close();
                } catch {}
            }
        },

        async readSession(sessionId: string): Promise<ExternalSessionDetail | null> {
            const db = openReadOnly(dbPath);
            if (!db) return null;
            try {
                const sessionRow = db
                    .prepare(
                        `SELECT id, title, directory, path, owner_project_path, time_created, time_updated
                         FROM session
                         WHERE id = ? AND time_deleted IS NULL`
                    )
                    .get(sessionId) as ZCodeSessionRow | undefined;
                if (!sessionRow) return null;

                const msgRows = db
                    .prepare(
                        `SELECT id, time_created, data
                         FROM message
                         WHERE session_id = ?
                         ORDER BY sequence ASC, time_created ASC`
                    )
                    .all(sessionId) as ZCodeMessageRow[];

                const partRows = db
                    .prepare(
                        `SELECT message_id, data
                         FROM part
                         WHERE session_id = ?
                         ORDER BY sequence ASC, time_created ASC`
                    )
                    .all(sessionId) as ZCodePartRow[];

                const partsByMsg = new Map<string, ZCodePartRow[]>();
                for (const p of partRows) {
                    const list = partsByMsg.get(p.message_id);
                    if (list) list.push(p);
                    else partsByMsg.set(p.message_id, [p]);
                }

                const nowIso = new Date().toISOString();
                const updatedAt = msToIso(sessionRow.time_updated, nowIso);
                const createdAt = msToIso(sessionRow.time_created, updatedAt);
                const messages: ExternalTurnItem[] = [];
                let model: string | undefined;

                for (const m of msgRows) {
                    const meta = safeJsonParse<Record<string, unknown>>(m.data);
                    if (!meta) continue;
                    const role = meta.role;
                    if (role !== 'user' && role !== 'assistant') continue;
                    if (typeof meta.modelId === 'string' && !model) model = meta.modelId;
                    else if (typeof meta.model === 'string' && !model) model = meta.model;

                    const mParts = partsByMsg.get(m.id) ?? [];
                    const texts: string[] = [];
                    const reasonings: string[] = [];
                    const toolCalls: ExternalToolCall[] = [];

                    for (const pr of mParts) {
                        const p = safeJsonParse<Record<string, unknown>>(pr.data);
                        if (!p) continue;
                        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
                            texts.push(p.text.trim());
                        } else if (p.type === 'reasoning' && typeof p.text === 'string' && p.text.trim()) {
                            reasonings.push(p.text.trim());
                        } else if (p.type === 'tool' || p.type === 'tool-invocation') {
                            const state = (p.state && typeof p.state === 'object' ? p.state : p) as Record<string, unknown>;
                            const name =
                                typeof p.tool === 'string'
                                    ? p.tool
                                    : typeof p.toolName === 'string'
                                      ? p.toolName
                                      : 'tool';
                            const rawOut = state.output ?? state.result;
                            toolCalls.push({
                                name,
                                inputSummary: summarizeToolInput(state.input ?? state.args),
                                outputSummary:
                                    typeof rawOut === 'string' ? rawOut : rawOut != null ? JSON.stringify(rawOut) : undefined,
                                isError: state.status === 'error' || Boolean(state.error),
                            });
                        }
                    }

                    if (texts.length === 0 && reasonings.length === 0 && toolCalls.length === 0) continue;
                    messages.push({
                        role,
                        text: texts.join('\n\n'),
                        reasoning: reasonings.length > 0 ? reasonings.join('\n\n') : undefined,
                        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
                        timestamp: msToIso(m.time_created, updatedAt),
                    });
                }

                const firstUser = messages.find(m => m.role === 'user')?.text;
                const cwd = (sessionRow.directory || sessionRow.path || sessionRow.owner_project_path || undefined) ?? undefined;
                return {
                    agent: 'zcode',
                    sessionId: sessionRow.id,
                    title: deriveTitle(sessionRow.title || firstUser, `ZCode (${sessionRow.id.slice(0, 10)})`),
                    cwd,
                    model,
                    createdAt,
                    updatedAt,
                    messageCount: messages.length,
                    sourcePath: dbPath,
                    messages,
                };
            } catch {
                return null;
            } finally {
                try {
                    db.close();
                } catch {}
            }
        },
    };
}
