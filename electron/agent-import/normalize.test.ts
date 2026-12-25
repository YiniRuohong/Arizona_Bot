import { describe, expect, it } from 'vitest';
import { formatToolSummaryBlock, normalizeExternalMessages, truncateText } from './normalize';
import type { ExternalTurnItem } from './types';

describe('truncateText', () => {
    it('returns original text when within limit', () => {
        expect(truncateText('hello world', 20)).toBe('hello world');
    });

    it('truncates long text with ellipsis marker', () => {
        const result = truncateText('a'.repeat(100), 20);
        expect(result.length).toBeLessThanOrEqual(20);
        expect(result.endsWith('…')).toBe(true);
    });
});

describe('formatToolSummaryBlock', () => {
    it('renders concise markdown details block and truncates long outputs to 500 chars', () => {
        const longOutput = 'x'.repeat(800);
        const block = formatToolSummaryBlock([
            {
                name: 'Bash',
                inputSummary: 'git status',
                outputSummary: longOutput,
            },
            {
                name: 'Read',
                inputSummary: '/repo/src/index.ts',
                outputSummary: 'error: ENOENT',
                isError: true,
            },
        ]);

        expect(block).toContain('<details>');
        expect(block).toContain('Tool activity (2 calls)');
        expect(block).toContain('Bash');
        expect(block).toContain('git status');
        expect(block).toContain('Read');
        expect(block).toContain('[error]');
        expect(block).not.toContain('x'.repeat(550));
    });

    it('caps total tool summary block at 4000 chars', () => {
        const manyCalls = Array.from({ length: 40 }, (_, i) => ({
            name: `tool_${i}`,
            inputSummary: 'arg '.repeat(30),
            outputSummary: 'out '.repeat(120),
        }));
        const block = formatToolSummaryBlock(manyCalls);
        expect(block.length).toBeLessThanOrEqual(4000);
    });
});

describe('normalizeExternalMessages', () => {
    it('merges consecutive same-role turns and drops empty turns', () => {
        const items: ExternalTurnItem[] = [
            { role: 'user', text: '   ', timestamp: '2026-12-25T10:00:00.000Z' },
            { role: 'user', text: 'Inspect the repo', timestamp: '2026-12-25T10:00:01.000Z' },
            {
                role: 'assistant',
                text: '',
                reasoning: 'Let me check files first.',
                toolCalls: [{ name: 'Read', inputSummary: 'README.md', outputSummary: '# Alma' }],
                timestamp: '2026-12-25T10:00:02.000Z',
            },
            {
                role: 'assistant',
                text: 'I read the README and found the setup steps.',
                timestamp: '2026-12-25T10:00:05.000Z',
            },
            { role: 'user', text: 'Now run tests', timestamp: '2026-12-25T10:01:00.000Z' },
        ];

        let seq = 0;
        const result = normalizeExternalMessages(items, () => `id-${++seq}`);

        expect(result).toHaveLength(3);
        expect(result[0].message.role).toBe('user');
        expect(result[0].parentId).toBeNull();
        expect(result[0].depth).toBe(0);

        expect(result[1].message.role).toBe('assistant');
        expect(result[1].parentId).toBe(result[0].id);
        expect(result[1].depth).toBe(1);

        // Must never emit raw foreign tool-* parts
        const partTypes = result[1].message.parts.map(p => p.type);
        expect(partTypes.every(t => t === 'text' || t === 'reasoning')).toBe(true);
        expect(partTypes).toContain('reasoning');
        expect(partTypes).toContain('text');

        const textPart = result[1].message.parts.find(p => p.type === 'text') as { type: 'text'; text: string };
        expect(textPart.text).toContain('I read the README');
        expect(textPart.text).toContain('Tool activity (1 call)');
        expect(textPart.text).toContain('README.md');

        expect(result[2].message.role).toBe('user');
        expect(result[2].parentId).toBe(result[1].id);
        expect(result[2].depth).toBe(2);
        expect(new Set(result.map(r => r.slotId)).size).toBe(3);
    });

    it('truncates oversized reasoning blocks to 4000 chars', () => {
        const items: ExternalTurnItem[] = [
            { role: 'user', text: 'Hi', timestamp: '2026-12-25T10:00:00.000Z' },
            {
                role: 'assistant',
                text: 'Done',
                reasoning: 'r'.repeat(6000),
                timestamp: '2026-12-25T10:00:02.000Z',
            },
        ];

        const result = normalizeExternalMessages(items);
        const reasoningPart = result[1].message.parts.find(p => p.type === 'reasoning') as { type: 'reasoning'; text: string };
        expect(reasoningPart.text.length).toBeLessThanOrEqual(4000);
    });
});
