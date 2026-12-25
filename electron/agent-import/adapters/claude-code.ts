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

interface ClaudeRecord {
    type?: string;
    isSidechain?: boolean;
    sessionId?: string;
    cwd?: string;
    timestamp?: string;
    message?: {
        role?: string;
        model?: string;
        content?: unknown;
    };
}

function findClaudeSessionFiles(rootDir: string): string[] {
    if (!fs.existsSync(rootDir)) return [];
    const results: string[] = [];
    let projectDirs: fs.Dirent[];
    try {
        projectDirs = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
        return [];
    }
    for (const dir of projectDirs) {
        if (!dir.isDirectory()) continue;
        const fullDir = path.join(rootDir, dir.name);
        try {
            const entries = fs.readdirSync(fullDir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                    results.push(path.join(fullDir, entry.name));
                }
            }
        } catch {
            // Skip unreadable project directory
        }
    }
    return results;
}

function extractToolResultText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(item => {
                if (typeof item === 'string') return item;
                if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
                    return (item as Record<string, unknown>).text as string;
                }
                return '';
            })
            .filter(Boolean)
            .join('\n');
    }
    return '';
}

function scanClaudeSummary(filePath: string): ExternalSessionSummary | null {
    let stat: fs.Stats;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return null;
    }
    const baseSessionId = path.basename(filePath, '.jsonl');
    const lines = readHeadLines(filePath);
    let sessionId = baseSessionId;
    let cwd: string | undefined;
    let model: string | undefined;
    let createdAt: string | undefined;
    let firstUserText: string | undefined;

    for (const line of lines) {
        const rec = safeJsonParse<ClaudeRecord>(line);
        if (!rec || rec.isSidechain) continue;
        if (rec.sessionId && !sessionId) sessionId = rec.sessionId;
        if (rec.cwd && !cwd) cwd = rec.cwd;
        if (rec.timestamp && !createdAt) createdAt = rec.timestamp;
        if (rec.type === 'assistant' && rec.message?.model && !model) {
            model = rec.message.model;
        }
        if (rec.type === 'user' && !firstUserText && rec.message) {
            const c = rec.message.content;
            if (typeof c === 'string' && c.trim()) {
                firstUserText = c.trim();
            } else if (Array.isArray(c)) {
                const textBlocks = c
                    .filter(b => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text')
                    .map(b => String((b as Record<string, unknown>).text ?? '').trim())
                    .filter(Boolean);
                if (textBlocks.length > 0) {
                    firstUserText = textBlocks.join('\n');
                }
            }
        }
    }

    const updatedAt = stat.mtime.toISOString();
    return {
        agent: 'claude-code',
        sessionId,
        title: deriveTitle(firstUserText, `Claude Code (${sessionId.slice(0, 8)})`),
        cwd,
        model,
        createdAt: createdAt || stat.birthtime.toISOString() || updatedAt,
        updatedAt,
        sourcePath: filePath,
    };
}

function parseClaudeDetail(filePath: string): ExternalSessionDetail | null {
    const summary = scanClaudeSummary(filePath);
    if (!summary) return null;

    const lines = readAllLines(filePath);
    const messages: ExternalTurnItem[] = [];
    const toolById = new Map<string, ExternalToolCall>();
    let model = summary.model;
    let cwd = summary.cwd;
    let firstUserText: string | undefined;

    for (const line of lines) {
        const rec = safeJsonParse<ClaudeRecord>(line);
        if (!rec || rec.isSidechain) continue;
        if (rec.cwd && !cwd) cwd = rec.cwd;

        const ts = rec.timestamp || summary.updatedAt;

        if (rec.type === 'user' && rec.message) {
            const content = rec.message.content;
            if (typeof content === 'string') {
                const text = content.trim();
                if (text) {
                    if (!firstUserText) firstUserText = text;
                    messages.push({ role: 'user', text, timestamp: ts });
                }
            } else if (Array.isArray(content)) {
                const userTexts: string[] = [];
                for (const block of content) {
                    if (!block || typeof block !== 'object') continue;
                    const b = block as Record<string, unknown>;
                    if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
                        const existing = toolById.get(b.tool_use_id);
                        if (existing) {
                            existing.outputSummary = extractToolResultText(b.content);
                            if (b.is_error === true) existing.isError = true;
                        }
                    } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                        userTexts.push(b.text.trim());
                    }
                }
                const combined = userTexts.join('\n').trim();
                if (combined) {
                    if (!firstUserText) firstUserText = combined;
                    messages.push({ role: 'user', text: combined, timestamp: ts });
                }
            }
        } else if (rec.type === 'assistant' && rec.message) {
            if (rec.message.model) model = rec.message.model;
            const content = rec.message.content;
            const texts: string[] = [];
            const reasonings: string[] = [];
            const toolCalls: ExternalToolCall[] = [];

            if (typeof content === 'string') {
                if (content.trim()) texts.push(content.trim());
            } else if (Array.isArray(content)) {
                for (const block of content) {
                    if (!block || typeof block !== 'object') continue;
                    const b = block as Record<string, unknown>;
                    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                        texts.push(b.text.trim());
                    } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
                        reasonings.push(b.thinking.trim());
                    } else if (b.type === 'tool_use') {
                        const tc: ExternalToolCall = {
                            name: typeof b.name === 'string' ? b.name : 'tool',
                            inputSummary: summarizeToolInput(b.input),
                        };
                        toolCalls.push(tc);
                        if (typeof b.id === 'string') {
                            toolById.set(b.id, tc);
                        }
                    }
                }
            }

            if (texts.length > 0 || reasonings.length > 0 || toolCalls.length > 0) {
                messages.push({
                    role: 'assistant',
                    text: texts.join('\n\n'),
                    reasoning: reasonings.length > 0 ? reasonings.join('\n\n') : undefined,
                    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
                    timestamp: ts,
                });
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

export function createClaudeCodeAdapter(rootDir: string = path.join(os.homedir(), '.claude', 'projects')): AgentSessionAdapter {
    const fileIndex = new Map<string, string>();

    return {
        id: 'claude-code',
        name: 'Claude Code',
        defaultDataPath: rootDir,

        async isAvailable(): Promise<boolean> {
            return fs.existsSync(rootDir);
        },

        async listSessions(): Promise<ExternalSessionSummary[]> {
            const files = findClaudeSessionFiles(rootDir);
            fileIndex.clear();
            const summaries: ExternalSessionSummary[] = [];

            for (const filePath of files) {
                const summary = scanClaudeSummary(filePath);
                if (!summary) continue;
                fileIndex.set(summary.sessionId, filePath);
                summaries.push(summary);
            }

            summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            return summaries;
        },

        async readSession(sessionId: string): Promise<ExternalSessionDetail | null> {
            let filePath = fileIndex.get(sessionId);
            if (!filePath) {
                const files = findClaudeSessionFiles(rootDir);
                for (const candidate of files) {
                    const base = path.basename(candidate, '.jsonl');
                    fileIndex.set(base, candidate);
                    if (base === sessionId) {
                        filePath = candidate;
                    }
                }
            }
            if (!filePath || !fs.existsSync(filePath)) return null;
            return parseClaudeDetail(filePath);
        },
    };
}
