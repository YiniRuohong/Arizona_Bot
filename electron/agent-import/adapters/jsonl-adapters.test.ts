import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAntigravityAdapter } from './antigravity';
import { createClaudeCodeAdapter } from './claude-code';
import { createCodexAdapter } from './codex';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Claude Code adapter', () => {
    it('lists and reads sessions, attaches tool_result to tool_use, skips sidechains and malformed lines', async () => {
        const root = makeTempDir('alma-claude-');
        const projDir = path.join(root, '-Users-dev-myapp');
        fs.mkdirSync(projDir, { recursive: true });

        const lines = [
            JSON.stringify({ type: 'mode', mode: 'normal', sessionId: 'sess-claude-1' }),
            '{not valid json',
            JSON.stringify({
                type: 'user',
                isSidechain: false,
                sessionId: 'sess-claude-1',
                cwd: '/Users/dev/myapp',
                timestamp: '2026-12-25T10:00:00.000Z',
                message: { role: 'user', content: 'Fix the failing auth test' },
            }),
            JSON.stringify({
                type: 'user',
                isSidechain: true,
                sessionId: 'sess-claude-1',
                timestamp: '2026-12-25T10:00:01.000Z',
                message: { role: 'user', content: 'Sidechain prompt that must be ignored' },
            }),
            JSON.stringify({
                type: 'assistant',
                isSidechain: false,
                sessionId: 'sess-claude-1',
                cwd: '/Users/dev/myapp',
                timestamp: '2026-12-25T10:00:02.000Z',
                message: {
                    role: 'assistant',
                    model: 'claude-opus-4-6',
                    content: [
                        { type: 'thinking', thinking: 'Checking auth.test.ts first.' },
                        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/auth.test.ts' } },
                    ],
                },
            }),
            JSON.stringify({
                type: 'user',
                isSidechain: false,
                sessionId: 'sess-claude-1',
                timestamp: '2026-12-25T10:00:03.000Z',
                message: {
                    role: 'user',
                    content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'test failed on line 42', is_error: false }],
                },
            }),
            JSON.stringify({
                type: 'assistant',
                isSidechain: false,
                sessionId: 'sess-claude-1',
                timestamp: '2026-12-25T10:00:05.000Z',
                message: {
                    role: 'assistant',
                    model: 'claude-opus-4-6',
                    content: [{ type: 'text', text: 'I fixed the token expiry check on line 42.' }],
                },
            }),
        ];
        fs.writeFileSync(path.join(projDir, 'sess-claude-1.jsonl'), lines.join('\n'), 'utf8');

        const adapter = createClaudeCodeAdapter(root);
        expect(await adapter.isAvailable()).toBe(true);

        const list = await adapter.listSessions();
        expect(list).toHaveLength(1);
        expect(list[0].sessionId).toBe('sess-claude-1');
        expect(list[0].title).toBe('Fix the failing auth test');
        expect(list[0].cwd).toBe('/Users/dev/myapp');

        const detail = await adapter.readSession('sess-claude-1');
        expect(detail).not.toBeNull();
        expect(detail!.model).toBe('claude-opus-4-6');
        expect(detail!.messages.some(m => m.text.includes('Sidechain prompt'))).toBe(false);

        const assistantWithTool = detail!.messages.find(m => m.toolCalls && m.toolCalls.length > 0);
        expect(assistantWithTool?.toolCalls?.[0]).toMatchObject({
            name: 'Read',
            inputSummary: expect.stringContaining('src/auth.test.ts'),
            outputSummary: expect.stringContaining('test failed on line 42'),
        });
        expect(detail!.messages.some(m => m.role === 'assistant' && m.text.includes('line 42'))).toBe(true);
    });
});

describe('Codex adapter', () => {
    it('parses rollout jsonl sessions, strips developer/environment wrappers, and links tool calls', async () => {
        const root = makeTempDir('alma-codex-');
        const dayDir = path.join(root, '2026', '12', '25');
        fs.mkdirSync(dayDir, { recursive: true });

        const lines = [
            JSON.stringify({
                timestamp: '2026-12-25T03:06:17.650Z',
                type: 'session_meta',
                payload: { session_id: 'codex-sess-1', cwd: '/Users/dev/codex-repo', model_provider: 'openai' },
            }),
            JSON.stringify({
                timestamp: '2026-12-25T03:06:18.000Z',
                type: 'response_item',
                payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<app-context>hidden</app-context>' }] },
            }),
            JSON.stringify({
                timestamp: '2026-12-25T03:06:18.500Z',
                type: 'response_item',
                payload: {
                    type: 'message',
                    role: 'user',
                    content: [{ type: 'input_text', text: '<environment_context><cwd>/Users/dev/codex-repo</cwd></environment_context>' }],
                },
            }),
            JSON.stringify({
                timestamp: '2026-12-25T03:06:19.000Z',
                type: 'response_item',
                payload: {
                    type: 'message',
                    role: 'user',
                    content: [{ type: 'input_text', text: 'Add rate limiting to the API' }],
                },
            }),
            'corrupted-json-line',
            JSON.stringify({
                timestamp: '2026-12-25T03:06:20.000Z',
                type: 'response_item',
                payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspecting router middleware' }] },
            }),
            JSON.stringify({
                timestamp: '2026-12-25T03:06:21.000Z',
                type: 'response_item',
                payload: { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"ls src"}' },
            }),
            JSON.stringify({
                timestamp: '2026-12-25T03:06:22.000Z',
                type: 'response_item',
                payload: { type: 'function_call_output', call_id: 'call_1', output: 'router.ts\nserver.ts' },
            }),
            JSON.stringify({
                timestamp: '2026-12-25T03:06:23.000Z',
                type: 'response_item',
                payload: {
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'Added token bucket middleware in router.ts.' }],
                },
            }),
        ];

        fs.writeFileSync(path.join(dayDir, 'rollout-2026-12-25T03-06-17-codex-sess-1.jsonl'), lines.join('\n'), 'utf8');

        const adapter = createCodexAdapter(root);
        expect(await adapter.isAvailable()).toBe(true);

        const list = await adapter.listSessions();
        expect(list).toHaveLength(1);
        expect(list[0].sessionId).toBe('codex-sess-1');
        expect(list[0].title).toBe('Add rate limiting to the API');
        expect(list[0].cwd).toBe('/Users/dev/codex-repo');

        const detail = await adapter.readSession('codex-sess-1');
        expect(detail).not.toBeNull();
        expect(detail!.messages.some(m => m.text.includes('hidden'))).toBe(false);
        expect(detail!.messages.some(m => m.text.includes('<environment_context>'))).toBe(false);
        expect(detail!.messages.find(m => m.toolCalls)?.toolCalls?.[0]).toMatchObject({
            name: 'exec_command',
            outputSummary: expect.stringContaining('router.ts'),
        });
        expect(detail!.messages.some(m => m.role === 'assistant' && m.text.includes('token bucket'))).toBe(true);
    });
});

describe('Antigravity adapter', () => {
    it('reads transcript.jsonl, strips USER_REQUEST/ADDITIONAL_METADATA tags, and summarizes tool steps', async () => {
        const root = makeTempDir('alma-ag-');
        const logsDir = path.join(root, 'conv-ag-123', '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });

        const lines = [
            JSON.stringify({
                step_index: 0,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                created_at: '2026-12-25T18:12:44Z',
                content:
                    '<USER_REQUEST>\nRefactor the cache layer\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-26\n</ADDITIONAL_METADATA>',
            }),
            JSON.stringify({
                step_index: 1,
                source: 'SYSTEM_SDK',
                type: 'SYSTEM_MESSAGE',
                created_at: '2026-12-25T18:12:44Z',
                content: 'Internal system injection',
            }),
            '{broken',
            JSON.stringify({
                step_index: 2,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                created_at: '2026-12-25T18:12:46Z',
                model: 'gemini-4-neon-medium',
                content: 'I refactored the cache layer into an LRU store.',
            }),
            JSON.stringify({
                step_index: 3,
                source: 'MODEL',
                type: 'GENERIC',
                created_at: '2026-12-25T18:12:47Z',
                tool_name: 'run_command',
                arguments: { CommandLine: 'pnpm test' },
                result: 'All 12 tests passed',
            }),
        ];
        fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), lines.join('\n'), 'utf8');

        const adapter = createAntigravityAdapter(root);
        expect(await adapter.isAvailable()).toBe(true);

        const list = await adapter.listSessions();
        expect(list).toHaveLength(1);
        expect(list[0].sessionId).toBe('conv-ag-123');
        expect(list[0].title).toBe('Refactor the cache layer');

        const detail = await adapter.readSession('conv-ag-123');
        expect(detail).not.toBeNull();
        expect(detail!.model).toBe('gemini-4-neon-medium');
        expect(detail!.messages[0]).toMatchObject({ role: 'user', text: 'Refactor the cache layer' });
        expect(detail!.messages.some(m => m.text.includes('Internal system injection'))).toBe(false);
        expect(detail!.messages.some(m => m.toolCalls?.[0]?.name === 'run_command')).toBe(true);
    });

    it('rejects dot traversal sessionIds, parses PLANNER_RESPONSE tool_calls, and infers workspace cwd', async () => {
        const root = makeTempDir('alma-ag-edge-');
        const repoDir = makeTempDir('alma-ag-repo-');
        fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
        const srcFile = path.join(repoDir, 'src', 'index.ts');
        fs.mkdirSync(path.dirname(srcFile), { recursive: true });
        fs.writeFileSync(srcFile, 'export const x = 1;');

        const logsDir = path.join(root, 'conv-ag-ws', '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const lines = [
            JSON.stringify({
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                created_at: '2026-12-25T18:12:44Z',
                content: '<USER_REQUEST>\nCheck index.ts\n</USER_REQUEST>',
            }),
            JSON.stringify({
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                created_at: '2026-12-25T18:12:45Z',
                content: 'Reading index.ts now.',
                tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(srcFile) } }],
            }),
        ];
        fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), lines.join('\n'), 'utf8');

        const adapter = createAntigravityAdapter(root);
        expect(await adapter.readSession('.')).toBeNull();
        expect(await adapter.readSession('..')).toBeNull();

        const detail = await adapter.readSession('conv-ag-ws');
        expect(detail).not.toBeNull();
        expect(detail!.cwd).toBe(fs.realpathSync(repoDir));
        expect(detail!.messages.some(m => m.toolCalls?.[0]?.name === 'read_file')).toBe(true);
    });
});
