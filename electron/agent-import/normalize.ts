import crypto from 'node:crypto';
import type { UIMessage } from 'ai';
import type { ExternalToolCall, ExternalTurnItem } from './types';

export const MAX_TOOL_OUTPUT_CHARS = 500;
export const MAX_TOOL_INPUT_CHARS = 240;
export const MAX_TOOL_SUMMARY_CHARS = 4000;
export const MAX_REASONING_CHARS = 4000;

export interface NormalizedAlmaMessage {
    id: string;
    parentId: string | null;
    slotId: string;
    depth: number;
    timestamp: string;
    message: UIMessage;
}

export function truncateText(text: string, maxChars: number): string {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    if (maxChars === 1) return '…';
    return `${text.slice(0, maxChars - 1)}…`;
}

function cleanInline(text: string): string {
    return text.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

export function formatToolSummaryBlock(toolCalls: ExternalToolCall[]): string {
    if (!toolCalls || toolCalls.length === 0) return '';
    const count = toolCalls.length;
    const header = `<details>\n<summary>Tool activity (${count} ${count === 1 ? 'call' : 'calls'})</summary>\n\n`;
    const footer = '\n</details>';

    const lines: string[] = [];
    let currentLen = header.length + footer.length;
    let omitted = 0;

    for (const tc of toolCalls) {
        const name = (tc.name || 'tool').trim();
        const errTag = tc.isError ? ' [error]' : '';
        const inputPart = tc.inputSummary ? `: \`${truncateText(cleanInline(tc.inputSummary), MAX_TOOL_INPUT_CHARS)}\`` : '';
        let entry = `- **${name}**${errTag}${inputPart}`;
        if (tc.outputSummary && tc.outputSummary.trim()) {
            const out = truncateText(cleanInline(tc.outputSummary), MAX_TOOL_OUTPUT_CHARS);
            entry += `\n  - Result: ${out}`;
        }

        const extraNoticeReserve = 40;
        if (currentLen + entry.length + 1 + extraNoticeReserve > MAX_TOOL_SUMMARY_CHARS) {
            omitted++;
            continue;
        }
        lines.push(entry);
        currentLen += entry.length + 1;
    }

    if (omitted > 0) {
        lines.push(`- … (${omitted} more tool ${omitted === 1 ? 'call' : 'calls'} omitted)`);
    }

    const combined = `${header}${lines.join('\n')}${footer}`;
    if (combined.length <= MAX_TOOL_SUMMARY_CHARS) {
        return combined;
    }
    const maxBody = Math.max(0, MAX_TOOL_SUMMARY_CHARS - header.length - footer.length - 1);
    return `${header}${truncateText(lines.join('\n'), maxBody)}${footer}`;
}

interface MergedTurn {
    role: 'user' | 'assistant';
    texts: string[];
    reasonings: string[];
    toolCalls: ExternalToolCall[];
    timestamp: string;
}

export function normalizeExternalMessages(
    items: ExternalTurnItem[],
    idFactory: () => string = () => crypto.randomUUID()
): NormalizedAlmaMessage[] {
    const merged: MergedTurn[] = [];

    for (const item of items) {
        const text = (item.text ?? '').trim();
        const reasoning = (item.reasoning ?? '').trim();
        const toolCalls = (item.toolCalls ?? []).filter(tc => tc && (tc.name || tc.inputSummary || tc.outputSummary));

        if (!text && !reasoning && toolCalls.length === 0) {
            continue;
        }

        const prev = merged[merged.length - 1];
        if (prev && prev.role === item.role) {
            if (text) prev.texts.push(text);
            if (reasoning) prev.reasonings.push(reasoning);
            if (toolCalls.length > 0) prev.toolCalls.push(...toolCalls);
            if (item.timestamp) prev.timestamp = item.timestamp;
        } else {
            merged.push({
                role: item.role,
                texts: text ? [text] : [],
                reasonings: reasoning ? [reasoning] : [],
                toolCalls: [...toolCalls],
                timestamp: item.timestamp || new Date().toISOString(),
            });
        }
    }

    const result: NormalizedAlmaMessage[] = [];
    let parentId: string | null = null;

    for (let i = 0; i < merged.length; i++) {
        const turn = merged[i];
        const id = idFactory();
        const slotId = idFactory();
        const parts: UIMessage['parts'] = [];

        if (turn.role === 'assistant' && turn.reasonings.length > 0) {
            const combinedReasoning = truncateText(turn.reasonings.join('\n\n'), MAX_REASONING_CHARS);
            if (combinedReasoning) {
                parts.push({ type: 'reasoning', text: combinedReasoning });
            }
        }

        const textSegments: string[] = [];
        if (turn.texts.length > 0) {
            textSegments.push(turn.texts.join('\n\n'));
        }
        if (turn.role === 'assistant' && turn.toolCalls.length > 0) {
            const toolBlock = formatToolSummaryBlock(turn.toolCalls);
            if (toolBlock) {
                textSegments.push(toolBlock);
            }
        }

        const combinedText = textSegments.join('\n\n').trim();
        if (combinedText) {
            parts.push({ type: 'text', text: combinedText });
        }

        if (parts.length === 0) continue;

        const uiMessage: UIMessage = {
            id,
            role: turn.role,
            parts,
        };

        result.push({
            id,
            parentId,
            slotId,
            depth: result.length,
            timestamp: turn.timestamp,
            message: uiMessage,
        });
        parentId = id;
    }

    return result;
}
