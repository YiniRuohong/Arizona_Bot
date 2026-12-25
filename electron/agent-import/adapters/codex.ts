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
import { deriveTitle, extractTextContent, forEachLine, readHeadLines, safeJsonParse, summarizeToolInput } from './jsonl-utils';

interface CodexLine {
    timestamp?: string;
    type?: string;
    payload?: Record<string, unknown>;
}

function walkCodexFiles(dir: string, out: string[] = []): string[] {
    if (!fs.existsSync(dir)) return out;
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkCodexFiles(full, out);
        } else if (entry.isFile() && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.json'))) {
            out.push(full);
        }
    }
    return out;
}

function isCodexSystemWrapper(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return true;
    return (
        trimmed.startsWith('<environment_context>') ||
        trimmed.startsWith('<app-context>') ||
        trimmed.startsWith('<INSTRUCTIONS>') ||
        trimmed.startsWith('# AGENTS.md instructions')
    );
}

function sessionIdFromFilename(filePath: string): string {
    const base = path.basename(filePath).replace(/\.(jsonl|json)$/, '');
    const uuidMatch = base.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    if (uuidMatch) return uuidMatch[0];
    return base.replace(/^rollout-\d{4}-\d{2}-\d{2}(?:T\d{2}-\d{2}-\d{2})?-/, '') || base;
}

function extractReasoningText(payload: Record<string, unknown>): string {
    if (Array.isArray(payload.summary)) {
        const parts = payload.summary
            .map(item => {
                if (typeof item === 'string') return item;
                if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
                    return (item as Record<string, unknown>).text as string;
                }
                return '';
            })
            .filter(Boolean);
        if (parts.length > 0) return parts.join('\n');
    }
    if (typeof payload.text === 'string') return payload.text;
    return '';
}

function scanCodexSummary(filePath: string): ExternalSessionSummary | null {
    let stat: fs.Stats;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return null;
    }

    let sessionId = sessionIdFromFilename(filePath);
    let cwd: string | undefined;
    let model: string | undefined;
    let createdAt: string | undefined;
    let firstUserText: string | undefined;

    if (filePath.endsWith('.jsonl')) {
        const lines = readHeadLines(filePath, 128 * 1024);
        for (const line of lines) {
            const rec = safeJsonParse<CodexLine>(line);
            if (!rec) continue;
            if (rec.timestamp && !createdAt) createdAt = rec.timestamp;
            const payload = rec.payload;
            if (!payload || typeof payload !== 'object') continue;

            if (rec.type === 'session_meta') {
                if (typeof payload.session_id === 'string') sessionId = payload.session_id;
                else if (typeof payload.id === 'string') sessionId = payload.id;
                if (typeof payload.cwd === 'string') cwd = payload.cwd;
                if (typeof payload.model === 'string') model = payload.model;
                if (typeof payload.timestamp === 'string') createdAt = payload.timestamp;
            } else if (rec.type === 'turn_context') {
                if (typeof payload.cwd === 'string' && !cwd) cwd = payload.cwd;
                if (typeof payload.model === 'string' && !model) model = payload.model;
            } else if (rec.type === 'response_item' && payload.type === 'message' && payload.role === 'user' && !firstUserText) {
                const text = extractTextContent(payload.content);
                if (text && !isCodexSystemWrapper(text)) {
                    firstUserText = text;
                }
            }
        }
    } else {
        // Legacy rollout-*.json format: skip parsing oversized files during fast list scan
        if (stat.size <= 5 * 1024 * 1024) {
            try {
                const raw = fs.readFileSync(filePath, 'utf8');
                const parsed = JSON.parse(raw) as { session?: Record<string, unknown>; items?: Array<Record<string, unknown>> };
                if (parsed.session) {
                    if (typeof parsed.session.id === 'string') sessionId = parsed.session.id;
                    if (typeof parsed.session.timestamp === 'string') createdAt = parsed.session.timestamp;
                }
                if (Array.isArray(parsed.items)) {
                    for (const item of parsed.items) {
                        if (item.type === 'message' && item.role === 'user') {
                            const text = extractTextContent(item.content);
                            if (text && !isCodexSystemWrapper(text)) {
                                firstUserText = text;
                                break;
                            }
                        }
                    }
                }
            } catch {
                return null;
            }
        }
    }

    const updatedAt = stat.mtime.toISOString();
    return {
        agent: 'codex',
        sessionId,
        title: deriveTitle(firstUserText, `Codex (${sessionId.slice(0, 8)})`),
        cwd,
        model,
        createdAt: createdAt || stat.birthtime.toISOString() || updatedAt,
        updatedAt,
        sourcePath: filePath,
    };
}

function parseCodexPayloadItem(
    payload: Record<string, unknown>,
    ts: string,
    messages: ExternalTurnItem[],
    toolByCallId: Map<string, ExternalToolCall>
): void {
    const pType = payload.type;
    if (pType === 'message') {
        const role = payload.role;
        if (role !== 'user' && role !== 'assistant') return;
        const text = extractTextContent(payload.content);
        if (!text) return;
        if (role === 'user' && isCodexSystemWrapper(text)) return;
        messages.push({ role, text, timestamp: ts });
    } else if (pType === 'reasoning') {
        const reasoning = extractReasoningText(payload).trim();
        if (reasoning) {
            messages.push({ role: 'assistant', text: '', reasoning, timestamp: ts });
        }
    } else if (pType === 'function_call' || pType === 'custom_tool_call') {
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        let inputObj: unknown = payload.arguments ?? payload.input;
        if (typeof inputObj === 'string') {
            const parsed = safeJsonParse(inputObj);
            if (parsed) inputObj = parsed;
        }
        const tc: ExternalToolCall = {
            name,
            inputSummary: summarizeToolInput(inputObj),
        };
        const callId = typeof payload.call_id === 'string' ? payload.call_id : typeof payload.id === 'string' ? payload.id : undefined;
        if (callId) toolByCallId.set(callId, tc);
        messages.push({ role: 'assistant', text: '', toolCalls: [tc], timestamp: ts });
    } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
        if (!callId) return;
        const tc = toolByCallId.get(callId);
        if (!tc) return;
        const out = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '');
        tc.outputSummary = out;
    }
}

async function parseCodexDetail(filePath: string): Promise<ExternalSessionDetail | null> {
    const summary = scanCodexSummary(filePath);
    if (!summary) return null;

    const messages: ExternalTurnItem[] = [];
    const toolByCallId = new Map<string, ExternalToolCall>();
    let cwd = summary.cwd;
    let model = summary.model;

    if (filePath.endsWith('.jsonl')) {
        await forEachLine(filePath, line => {
            const rec = safeJsonParse<CodexLine>(line);
            if (!rec || !rec.payload || typeof rec.payload !== 'object') return;
            const ts = rec.timestamp || summary.updatedAt;
            if (rec.type === 'session_meta') {
                if (typeof rec.payload.cwd === 'string' && !cwd) cwd = rec.payload.cwd;
                if (typeof rec.payload.model === 'string' && !model) model = rec.payload.model;
            } else if (rec.type === 'turn_context') {
                if (typeof rec.payload.cwd === 'string' && !cwd) cwd = rec.payload.cwd;
                if (typeof rec.payload.model === 'string') model = rec.payload.model;
            } else if (rec.type === 'response_item') {
                parseCodexPayloadItem(rec.payload, ts, messages, toolByCallId);
            }
        });
    } else {
        try {
            const raw = fs.readFileSync(filePath, 'utf8');
            const parsed = JSON.parse(raw) as { items?: Array<Record<string, unknown>> };
            for (const item of parsed.items ?? []) {
                parseCodexPayloadItem(item, summary.updatedAt, messages, toolByCallId);
            }
        } catch {
            return null;
        }
    }

    const firstUser = messages.find(m => m.role === 'user')?.text;
    return {
        ...summary,
        title: deriveTitle(firstUser, summary.title),
        cwd,
        model,
        messageCount: messages.length,
        messages,
    };
}

export function createCodexAdapter(rootDir: string = path.join(os.homedir(), '.codex', 'sessions')): AgentSessionAdapter {
    const fileIndex = new Map<string, string>();

    return {
        id: 'codex',
        name: 'Codex',
        defaultDataPath: rootDir,

        async isAvailable(): Promise<boolean> {
            return fs.existsSync(rootDir);
        },

        async listSessions(): Promise<ExternalSessionSummary[]> {
            const files = walkCodexFiles(rootDir);
            fileIndex.clear();
            const summaries: ExternalSessionSummary[] = [];

            for (const filePath of files) {
                const summary = scanCodexSummary(filePath);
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
                const files = walkCodexFiles(rootDir);
                for (const candidate of files) {
                    const s = scanCodexSummary(candidate);
                    if (s) {
                        fileIndex.set(s.sessionId, candidate);
                        if (s.sessionId === sessionId) filePath = candidate;
                    }
                }
            }
            if (!filePath || !fs.existsSync(filePath)) return null;
            return parseCodexDetail(filePath);
        },
    };
}
