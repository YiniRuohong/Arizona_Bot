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
import { deriveTitle, readAllLines, readHeadLines, safeJsonParse, summarizeToolInput } from './jsonl-utils';

interface AntigravityRecord {
    source?: string;
    type?: string;
    created_at?: string;
    model?: string;
    content?: string;
    thinking?: string;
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

function parseAntigravityDetail(sessionId: string, filePath: string): ExternalSessionDetail | null {
    const summary = scanAntigravitySummary(sessionId, filePath);
    if (!summary) return null;

    const lines = readAllLines(filePath);
    const messages: ExternalTurnItem[] = [];
    let model = summary.model;
    let cwd = summary.cwd;
    let firstUserText: string | undefined;

    for (const line of lines) {
        const rec = safeJsonParse<AntigravityRecord>(line);
        if (!rec) continue;
        const ts = rec.created_at || summary.updatedAt;
        if (rec.model) model = rec.model;
        if ((rec.cwd || rec.workspace) && !cwd) cwd = rec.cwd || rec.workspace;

        if (rec.source === 'USER_EXPLICIT' && rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
            const cleaned = extractAntigravityUserText(rec.content);
            if (cleaned) {
                if (!firstUserText) firstUserText = cleaned;
                messages.push({ role: 'user', text: cleaned, timestamp: ts });
            }
        } else if (rec.source === 'MODEL' && rec.type === 'PLANNER_RESPONSE') {
            const text = typeof rec.content === 'string' ? rec.content.trim() : '';
            const reasoning = typeof rec.thinking === 'string' ? rec.thinking.trim() : undefined;
            if (text || reasoning) {
                messages.push({ role: 'assistant', text, reasoning, timestamp: ts });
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
    }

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
            if (!safeId || safeId !== sessionId) return null;
            const filePath = findTranscriptFile(path.join(rootDir, safeId));
            if (!filePath) return null;
            return parseAntigravityDetail(safeId, filePath);
        },
    };
}
