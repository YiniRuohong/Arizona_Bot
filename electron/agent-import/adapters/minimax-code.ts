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

interface MinimaxSessionRow {
    session_id: string;
    title: string | null;
    workspace_dir: string | null;
    project_workspace_dir: string | null;
    created_at_ms: number | null;
    updated_at_ms: number;
}

interface MinimaxMessageRow {
    id: number;
    role: string | null;
    created_at_ms: number | null;
    data_json: string;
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

export function createMinimaxCodeAdapter(
    dbPath: string = path.join(os.homedir(), '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite')
): AgentSessionAdapter {
    return {
        id: 'minimax-code',
        name: 'MiniMax Code',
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
                        `SELECT session_id, title, workspace_dir, project_workspace_dir, created_at_ms, updated_at_ms
                         FROM local_runtime_sessions
                         WHERE archived = 0
                           AND visibility <> 'hidden'
                           AND session_kind IN ('conversation', 'task', 'unknown')
                         ORDER BY updated_at_ms DESC`
                    )
                    .all() as MinimaxSessionRow[];

                const nowIso = new Date().toISOString();
                return rows.map(row => {
                    const updatedAt = msToIso(row.updated_at_ms, nowIso);
                    const createdAt = msToIso(row.created_at_ms, updatedAt);
                    const cwd = (row.project_workspace_dir || row.workspace_dir || undefined) ?? undefined;
                    return {
                        agent: 'minimax-code',
                        sessionId: row.session_id,
                        title: deriveTitle(row.title || undefined, `MiniMax (${row.session_id.slice(0, 10)})`),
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
                const row = db
                    .prepare(
                        `SELECT session_id, title, workspace_dir, project_workspace_dir, created_at_ms, updated_at_ms
                         FROM local_runtime_sessions
                         WHERE session_id = ?`
                    )
                    .get(sessionId) as MinimaxSessionRow | undefined;
                if (!row) return null;

                const msgRows = db
                    .prepare(
                        `SELECT id, role, created_at_ms, data_json
                         FROM local_runtime_message_rows
                         WHERE session_id = ?
                         ORDER BY id ASC`
                    )
                    .all(sessionId) as MinimaxMessageRow[];

                const nowIso = new Date().toISOString();
                const updatedAt = msToIso(row.updated_at_ms, nowIso);
                const createdAt = msToIso(row.created_at_ms, updatedAt);
                const messages: ExternalTurnItem[] = [];
                let model: string | undefined;

                for (const m of msgRows) {
                    const data = safeJsonParse<Record<string, unknown>>(m.data_json);
                    if (!data) continue;
                    const rawRole = typeof data.role === 'string' ? data.role : m.role;
                    if (rawRole !== 'user' && rawRole !== 'assistant') continue;

                    if (typeof data.model === 'string' && !model) model = data.model;
                    const text =
                        typeof data.msg_content === 'string'
                            ? data.msg_content.trim()
                            : typeof data.content === 'string'
                              ? data.content.trim()
                              : '';
                    const reasoning =
                        typeof data.thinking === 'string'
                            ? data.thinking.trim()
                            : typeof data.reasoning === 'string'
                              ? data.reasoning.trim()
                              : undefined;

                    const toolCalls: ExternalToolCall[] = [];
                    if (Array.isArray(data.tool_calls)) {
                        for (const tc of data.tool_calls) {
                            if (!tc || typeof tc !== 'object') continue;
                            const t = tc as Record<string, unknown>;
                            toolCalls.push({
                                name: typeof t.name === 'string' ? t.name : 'tool',
                                inputSummary: summarizeToolInput(t.arguments ?? t.input),
                                outputSummary: typeof t.output === 'string' ? t.output : undefined,
                                isError: Boolean(t.is_error ?? t.error),
                            });
                        }
                    }

                    if (!text && !reasoning && toolCalls.length === 0) continue;
                    const ts = msToIso(
                        typeof data.timestamp === 'number' ? data.timestamp : m.created_at_ms,
                        updatedAt
                    );
                    messages.push({
                        role: rawRole,
                        text,
                        reasoning: reasoning || undefined,
                        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
                        timestamp: ts,
                    });
                }

                const firstUser = messages.find(m => m.role === 'user')?.text;
                const cwd = (row.project_workspace_dir || row.workspace_dir || undefined) ?? undefined;
                return {
                    agent: 'minimax-code',
                    sessionId: row.session_id,
                    title: deriveTitle(row.title || firstUser, `MiniMax (${row.session_id.slice(0, 10)})`),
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
