import { describe, it, expect, vi } from 'vitest';
import {
    normalizeClientFingerprint,
    resolveClientFingerprint,
    buildCodexUserAgent,
    wrapFetchWithClientFingerprint,
} from './client-fingerprint';

describe('client-fingerprint resolution', () => {
    it('normalizes valid values and falls back to none for invalid values', () => {
        expect(normalizeClientFingerprint('none')).toBe('none');
        expect(normalizeClientFingerprint('codex')).toBe('codex');
        expect(normalizeClientFingerprint('claude-code')).toBe('claude-code');
        expect(normalizeClientFingerprint('')).toBe('none');
        expect(normalizeClientFingerprint(null)).toBe('none');
        expect(normalizeClientFingerprint(undefined)).toBe('none');
        expect(normalizeClientFingerprint('unknown-cli')).toBe('none');
        expect(normalizeClientFingerprint(123)).toBe('none');
    });

    it('lets explicit provider override beat global default, including explicit none', () => {
        expect(resolveClientFingerprint('none', 'codex')).toBe('none');
        expect(resolveClientFingerprint('codex', 'claude-code')).toBe('codex');
        expect(resolveClientFingerprint('claude-code', 'none')).toBe('claude-code');
        expect(resolveClientFingerprint(null, 'codex')).toBe('codex');
        expect(resolveClientFingerprint('', 'claude-code')).toBe('claude-code');
        expect(resolveClientFingerprint(undefined, undefined)).toBe('none');
        expect(resolveClientFingerprint('invalid', 'codex')).toBe('codex');
    });
});

describe('wrapFetchWithClientFingerprint', () => {
    it('returns original fetch when fingerprint is none', () => {
        const baseFetch = vi.fn() as unknown as typeof fetch;
        const wrapped = wrapFetchWithClientFingerprint(baseFetch, {
            fingerprint: 'none',
            isAnthropic: false,
        });
        expect(wrapped).toBe(baseFetch);
    });

    it('injects Codex CLI headers and Responses beta header when targeting /responses', async () => {
        let capturedHeaders: Headers | undefined;
        let capturedBody: BodyInit | null | undefined;
        const baseFetch: typeof fetch = vi.fn(async (_input, init) => {
            capturedHeaders = new Headers(init?.headers);
            capturedBody = init?.body;
            return new Response('{}', { status: 200 });
        });

        const wrapped = wrapFetchWithClientFingerprint(baseFetch, {
            fingerprint: 'codex',
            isAnthropic: false,
            sessionKey: 'thread-123',
        });

        const body = JSON.stringify({ model: 'gpt-5.2-codex', input: 'hi' });
        await wrapped('https://relay.example.com/v1/responses', {
            method: 'POST',
            headers: {
                Authorization: 'Bearer sk-test',
                'User-Agent': 'ai-sdk/openai/1.0.0',
            },
            body,
        });

        expect(capturedHeaders?.get('user-agent')).toBe(buildCodexUserAgent());
        expect(capturedHeaders?.get('originator')).toBe('codex_cli_rs');
        expect(capturedHeaders?.get('session_id')).toBeTruthy();
        expect(capturedHeaders?.get('openai-beta')).toBe('responses=experimental');
        expect(capturedHeaders?.get('authorization')).toBe('Bearer sk-test');
        expect(capturedBody).toBe(body);
    });

    it('omits OpenAI-Beta header on non-responses endpoints and keeps session_id stable per sessionKey', async () => {
        const seenSessions: string[] = [];
        let seenBeta: string | null = null;
        const baseFetch: typeof fetch = vi.fn(async (_input, init) => {
            const h = new Headers(init?.headers);
            seenSessions.push(h.get('session_id') ?? '');
            seenBeta = h.get('openai-beta');
            return new Response('{}', { status: 200 });
        });

        const wrapped = wrapFetchWithClientFingerprint(baseFetch, {
            fingerprint: 'codex',
            isAnthropic: false,
            sessionKey: 'thread-stable',
        });

        await wrapped('https://relay.example.com/v1/chat/completions', { method: 'POST', body: '{}' });
        await wrapped('https://relay.example.com/v1/chat/completions', { method: 'POST', body: '{}' });

        expect(seenBeta).toBeNull();
        expect(seenSessions[0]).toBeTruthy();
        expect(seenSessions[0]).toBe(seenSessions[1]);
    });

    it('respects explicit user customHeaders case-insensitively over fingerprint headers', async () => {
        let capturedHeaders: Headers | undefined;
        const baseFetch: typeof fetch = vi.fn(async (_input, init) => {
            capturedHeaders = new Headers(init?.headers);
            return new Response('{}', { status: 200 });
        });

        const wrapped = wrapFetchWithClientFingerprint(baseFetch, {
            fingerprint: 'codex',
            isAnthropic: false,
            sessionKey: 'thread-custom',
            protectedHeaders: {
                'user-agent': 'MyCustomUA/1.0',
                ORIGINATOR: 'my-origin',
            },
        });

        await wrapped('https://relay.example.com/v1/responses', {
            method: 'POST',
            headers: {
                'user-agent': 'MyCustomUA/1.0',
                ORIGINATOR: 'my-origin',
            },
            body: '{}',
        });

        expect(capturedHeaders?.get('user-agent')).toBe('MyCustomUA/1.0');
        expect(capturedHeaders?.get('originator')).toBe('my-origin');
        expect(capturedHeaders?.get('session_id')).toBeTruthy();
    });

    it('applies Claude Code cloaking on Anthropic Messages while preserving x-api-key', async () => {
        let capturedHeaders: Headers | undefined;
        let capturedBodyStr = '';
        const baseFetch: typeof fetch = vi.fn(async (_input, init) => {
            capturedHeaders = new Headers(init?.headers);
            capturedBodyStr = typeof init?.body === 'string' ? init.body : '';
            return new Response('{}', { status: 200 });
        });

        const wrapped = wrapFetchWithClientFingerprint(baseFetch, {
            fingerprint: 'claude-code',
            isAnthropic: true,
            sessionKey: 'thread-cc-1',
        });

        await wrapped('https://relay.example.com/v1/messages', {
            method: 'POST',
            headers: {
                'x-api-key': 'sk-ant-user-key',
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                model: 'claude-sonnet-4-5',
                stream: true,
                system: 'Be helpful.',
                messages: [{ role: 'user', content: 'Hello Claude Code fingerprint test!' }],
            }),
        });

        expect(capturedHeaders?.get('x-api-key')).toBe('sk-ant-user-key');
        expect(capturedHeaders?.get('user-agent')).toMatch(/^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/);
        expect(capturedHeaders?.get('x-app')).toBe('cli');
        expect(capturedHeaders?.get('x-claude-code-session-id')).toBeTruthy();
        expect(capturedHeaders?.get('anthropic-beta')).toContain('claude-code-20250219');

        const parsed = JSON.parse(capturedBodyStr);
        expect(Array.isArray(parsed.system)).toBe(true);
        expect(parsed.system[0]?.text).toContain('x-anthropic-billing-header:');
        expect(parsed.system[0]?.text).not.toContain('cch=00000;');
        expect(parsed.system[1]?.text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
        expect(parsed.metadata?.user_id).toBeTruthy();
    });

    it('applies Claude Code headers only (without mutating JSON body) for non-Anthropic endpoints', async () => {
        let capturedHeaders: Headers | undefined;
        let capturedBody: BodyInit | null | undefined;
        const baseFetch: typeof fetch = vi.fn(async (_input, init) => {
            capturedHeaders = new Headers(init?.headers);
            capturedBody = init?.body;
            return new Response('{}', { status: 200 });
        });

        const wrapped = wrapFetchWithClientFingerprint(baseFetch, {
            fingerprint: 'claude-code',
            isAnthropic: false,
            sessionKey: 'thread-cc-openai',
        });

        const rawBody = JSON.stringify({
            model: 'claude-sonnet-4-5',
            messages: [{ role: 'user', content: 'hi' }],
        });

        await wrapped('https://relay.example.com/v1/chat/completions', {
            method: 'POST',
            headers: { Authorization: 'Bearer sk-relay' },
            body: rawBody,
        });

        expect(capturedHeaders?.get('authorization')).toBe('Bearer sk-relay');
        expect(capturedHeaders?.get('user-agent')).toMatch(/^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/);
        expect(capturedHeaders?.get('x-app')).toBe('cli');
        expect(capturedHeaders?.get('x-claude-code-session-id')).toBeTruthy();
        expect(capturedBody).toBe(rawBody);
    });

    it('passes through non-JSON or missing bodies safely without throwing', async () => {
        const baseFetch: typeof fetch = vi.fn(async () => new Response('ok', { status: 200 }));
        const wrapped = wrapFetchWithClientFingerprint(baseFetch, {
            fingerprint: 'claude-code',
            isAnthropic: true,
            sessionKey: 'thread-bad-body',
        });

        await expect(wrapped('https://relay.example.com/v1/messages', { method: 'POST', body: 'not-json{' })).resolves.toBeInstanceOf(Response);
        await expect(wrapped('https://relay.example.com/v1/messages', { method: 'GET' })).resolves.toBeInstanceOf(Response);
    });
});
