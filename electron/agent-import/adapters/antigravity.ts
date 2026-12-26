import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
    AgentSessionAdapter,
    ExternalSessionDetail,
    ExternalSessionSummary,
    ExternalToolCall,
    ExternalTurnItem,
} from '../types';
import { deriveTitle, forEachLine, readHeadLines, safeJsonParse, summarizeToolInput } from './jsonl-utils';

interface AntigravityToolCall {
    name?: string;
    args?: Record<string, unknown>;
}

interface AntigravityRecord {
    source?: string;
    type?: string;
    created_at?: string;
    model?: string;
    content?: string;
    thinking?: string;
    tool_calls?: AntigravityToolCall[];
    tool_name?: string;
    name?: string;
    arguments?: unknown;
    input?: unknown;
    result?: unknown;
    output?: unknown;
    error?: unknown;
    cwd?: string;
    workspace?: string;
}

function unquoteMaybeJsonString(val: unknown): string | null {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string') return parsed.trim() || null;
        } catch {}
    }
    return trimmed;
}

function inferProjectRootFromFilePath(rawPath: string): string | null {
    const resolved = path.resolve(rawPath);
    const home = os.homedir();
    const ignoredRoots = [path.join(home, '.gemini'), path.join(home, '.agents'), path.join(home, '.claude'), path.join(home, '.codex')];
    for (const ig of ignoredRoots) {
        if (resolved === ig || resolved.startsWith(ig + path.sep)) return null;
    }

    let cur = resolved;
    try {
        const st = fs.statSync(cur);
        if (!st.isDirectory()) cur = path.dirname(cur);
    } catch {
        cur = path.dirname(cur);
    }

    let realCur = cur;
    try {
        realCur = fs.realpathSync(cur);
    } catch {
        return null;
    }

    // Walk up looking for a .git directory/file to find the workspace root
    let probe = realCur;
    for (let depth = 0; depth < 12; depth++) {
        if (fs.existsSync(path.join(probe, '.git'))) {
            return probe;
        }
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
    }
    return null;
}

function inferCwdFromToolCalls(toolCalls: AntigravityToolCall[] | undefined): string | undefined {
    if (!Array.isArray(toolCalls)) return undefined;
    for (const tc of toolCalls) {
        if (!tc?.args || typeof tc.args !== 'object') continue;
        for (const key of ['Cwd', 'cwd', 'Path', 'path', 'TargetFile', 'file_path']) {
            const candidate = unquoteMaybeJsonString(tc.args[key]);
            if (candidate && path.isAbsolute(candidate)) {
                const root = inferProjectRootFromFilePath(candidate);
                if (root) return root;
            }
        }
    }
    return undefined;
}

function findTranscriptFile(convDir: string): string | null {
    const logsDir = path.join(convDir, '.system_generated', 'logs');
    const compact = path.join(logsDir, 'transcript.jsonl');
    if (fs.existsSync(compact)) return compact;
    const full = path.join(logsDir, 'transcript_full.jsonl');
    if (fs.existsSync(full)) return full;
    return null;
}

function extractAntigravityUserText(raw: string): string {
    const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
    if (match) return match[1].trim();
    return raw
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
        .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
        .trim();
}

function scanAntigravitySummary(sessionId: string, filePath: string): ExternalSessionSummary | null {
    let stat: fs.Stats;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return null;
    }

    const lines = readHeadLines(filePath);
    let firstUserText: string | undefined;
    let model: string | undefined;
    let cwd: string | undefined;
    let createdAt: string | undefined;

    for (const line of lines) {
        const rec = safeJsonParse<AntigravityRecord>(line);
        if (!rec) continue;
        if (rec.created_at && !createdAt) createdAt = rec.created_at;
        if (rec.model && !model) model = rec.model;
        if ((rec.cwd || rec.workspace) && !cwd) cwd = rec.cwd || rec.workspace;
        if (!cwd && rec.tool_calls) {
            cwd = inferCwdFromToolCalls(rec.tool_calls);
        }
        if (rec.source === 'USER_EXPLICIT' && rec.type === 'USER_INPUT' && typeof rec.content === 'string' && !firstUserText) {
            const cleaned = extractAntigravityUserText(rec.content);
            if (cleaned) firstUserText = cleaned;
        }
    }

    const updatedAt = stat.mtime.toISOString();
    return {
        agent: 'antigravity',
        sessionId,
        title: deriveTitle(firstUserText, `Antigravity (${sessionId.slice(0, 8)})`),
        cwd,
        model,
        createdAt: createdAt || stat.birthtime.toISOString() || updatedAt,
        updatedAt,
        sourcePath: filePath,
    };
}

async function parseAntigravityDetail(sessionId: string, filePath: string): Promise<ExternalSessionDetail | null> {
    const summary = scanAntigravitySummary(sessionId, filePath);
    if (!summary) return null;

    const messages: ExternalTurnItem[] = [];
    let model = summary.model;
    let cwd = summary.cwd;
    let firstUserText: string | undefined;

    await forEachLine(filePath, line => {
        const rec = safeJsonParse<AntigravityRecord>(line);
        if (!rec) return;
        const ts = rec.created_at || summary.updatedAt;
        if (rec.model) model = rec.model;
        if ((rec.cwd || rec.workspace) && !cwd) cwd = rec.cwd || rec.workspace;
        if (!cwd && rec.tool_calls) {
            cwd = inferCwdFromToolCalls(rec.tool_calls);
        }

        if (rec.source === 'USER_EXPLICIT' && rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
            const cleaned = extractAntigravityUserText(rec.content);
            if (cleaned) {
                if (!firstUserText) firstUserText = cleaned;
                messages.push({ role: 'user', text: cleaned, timestamp: ts });
            }
        } else if (rec.source === 'MODEL' && rec.type === 'PLANNER_RESPONSE') {
            const text = typeof rec.content === 'string' ? rec.content.trim() : '';
            const reasoning = typeof rec.thinking === 'string' ? rec.thinking.trim() : undefined;
            const toolCalls: ExternalToolCall[] = [];
            if (Array.isArray(rec.tool_calls)) {
                for (const tc of rec.tool_calls) {
                    if (!tc || typeof tc !== 'object') continue;
                    const normalizedArgs: Record<string, unknown> = {};
                    if (tc.args && typeof tc.args === 'object') {
                        for (const [k, v] of Object.entries(tc.args)) {
                            normalizedArgs[k] = unquoteMaybeJsonString(v) ?? v;
                        }
                    }
                    toolCalls.push({
                        name: typeof tc.name === 'string' ? tc.name : 'tool',
                        inputSummary: summarizeToolInput(normalizedArgs),
                    });
                }
            }
            if (text || reasoning || toolCalls.length > 0) {
                messages.push({
                    role: 'assistant',
                    text,
                    reasoning,
                    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
                    timestamp: ts,
                });
            }
        } else if (rec.source === 'MODEL' && rec.type === 'GENERIC') {
            const toolName = rec.tool_name || rec.name;
            const inputSummary = summarizeToolInput(rec.arguments ?? rec.input);
            const rawOut = rec.result ?? rec.output ?? rec.content;
            const outputSummary =
                typeof rawOut === 'string' ? rawOut.trim() : rawOut != null ? JSON.stringify(rawOut) : undefined;
            if (toolName || inputSummary || outputSummary) {
                const tc: ExternalToolCall = {
                    name: toolName || 'tool',
                    inputSummary,
                    outputSummary,
                    isError: Boolean(rec.error),
                };
                messages.push({ role: 'assistant', text: '', toolCalls: [tc], timestamp: ts });
            }
        }
    });

    return {
        ...summary,
        title: deriveTitle(firstUserText, summary.title),
        cwd,
        model,
        messageCount: messages.length,
        messages,
    };
}

export function createAntigravityAdapter(
    rootDir: string = path.join(os.homedir(), '.gemini', 'antigravity', 'brain')
): AgentSessionAdapter {
    return {
        id: 'antigravity',
        name: 'Antigravity',
        defaultDataPath: rootDir,

        async isAvailable(): Promise<boolean> {
            return fs.existsSync(rootDir);
        },

        async listSessions(): Promise<ExternalSessionSummary[]> {
            if (!fs.existsSync(rootDir)) return [];
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(rootDir, { withFileTypes: true });
            } catch {
                return [];
            }

            const summaries: ExternalSessionSummary[] = [];
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const filePath = findTranscriptFile(path.join(rootDir, entry.name));
                if (!filePath) continue;
                const summary = scanAntigravitySummary(entry.name, filePath);
                if (summary) summaries.push(summary);
            }

            summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            return summaries;
        },

        async readSession(sessionId: string): Promise<ExternalSessionDetail | null> {
            const safeId = path.basename(sessionId);
            if (!safeId || safeId === '.' || safeId === '..' || safeId !== sessionId) return null;
            const filePath = findTranscriptFile(path.join(rootDir, safeId));
            if (!filePath) return null;
            return parseAntigravityDetail(safeId, filePath);
        },
    };
}
