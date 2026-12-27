import { describe, expect, it, vi } from 'vitest';

// Provide minimal chrome stub before importing muse.js so top-level listener hooks succeed in Node.
(globalThis as Record<string, unknown>).chrome = {
    action: { setBadgeText: vi.fn().mockResolvedValue(undefined), setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined) },
    alarms: { create: vi.fn(), clear: vi.fn().mockResolvedValue(true), onAlarm: { addListener: vi.fn() } },
    notifications: { create: vi.fn(), onClicked: { addListener: vi.fn() } },
    runtime: { getURL: (p: string) => `chrome-extension://test/${p}`, sendMessage: vi.fn().mockResolvedValue(undefined) },
    storage: {
        local: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
        session: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) },
    },
    tabs: { onRemoved: { addListener: vi.fn() } },
    debugger: { onEvent: { addListener: vi.fn() }, onDetach: { addListener: vi.fn() } },
};

describe('chrome-extension muse helpers', () => {
    it('decodes standard actions, click_at, handoff, done, and strips think/fences', async () => {
        const { decodeMuseDecision } = await import('./chrome-extension/muse.js');

        expect(decodeMuseDecision('<think>reasoning</think>\n```json\n{"op":"click","target":"e4"}\n```')).toEqual({
            op: 'click',
            target: 'e4',
        });

        expect(decodeMuseDecision('Sure, clicking canvas: {"op":"click_at","x":640.4,"y":399.6}')).toEqual({
            op: 'click_at',
            x: 640,
            y: 400,
        });

        expect(decodeMuseDecision('{"op":"click_at","x":-5,"y":10}')).toBeNull();

        expect(decodeMuseDecision('{"op":"handoff","reason":"Please complete 2FA login"}')).toEqual({
            op: 'handoff',
            reason: 'Please complete 2FA login',
        });

        expect(decodeMuseDecision('{"op":"done","answer":"Shipped","evidence":"Status: Shipped"}')).toEqual({
            op: 'done',
            answer: 'Shipped',
            evidence: 'Status: Shipped',
        });

        // done without evidence must be rejected
        expect(decodeMuseDecision('{"op":"done","answer":"Shipped"}')).toBeNull();
    });

    it('decodes visual cursor ops, batched ops (max 3), and norm1000 coordinates', async () => {
        const { decodeMuseDecision } = await import('./chrome-extension/muse.js');
        const viewport = { width: 1280, height: 800 };

        expect(
            decodeMuseDecision('{"op":"type_at","x":500,"y":250,"coordSpace":"norm1000","text":"MacBook","enter":true,"label":"搜索"}', viewport)
        ).toEqual({
            op: 'type_at',
            x: 640,
            y: 200,
            text: 'MacBook',
            enter: true,
            label: '搜索',
        });

        expect(
            decodeMuseDecision(
                '{"ops":[{"op":"click_at","x":420,"y":180,"label":"点输入框"},{"op":"type","text":"Alma"},{"op":"press","key":"Enter"},{"op":"wait","ms":500}]}',
                viewport
            )
        ).toEqual({
            ops: [
                { op: 'click_at', x: 420, y: 180, label: '点输入框' },
                { op: 'type', text: 'Alma' },
                { op: 'press', key: 'Enter' },
                { op: 'wait', ms: 500 },
            ],
        });

        expect(
            decodeMuseDecision('{"op":"drag","fromX":100,"fromY":200,"toX":1500,"toY":900}', viewport)
        ).toEqual({
            op: 'drag',
            fromX: 100,
            fromY: 200,
            toX: 1279,
            toY: 799,
        });

        expect(
            decodeMuseDecision('{"op":"scroll_at","x":640,"y":400,"dx":0,"dy":500}', viewport)
        ).toEqual({
            op: 'scroll_at',
            x: 640,
            y: 400,
            dx: 0,
            dy: 500,
        });
    });

    it('validates goalAllowsUrl with trailing slash normalization and rejects credentials', async () => {
        const { goalAllowsUrl } = await import('./chrome-extension/muse.js');

        expect(goalAllowsUrl('Check https://example.org for hours', 'https://example.org/')).toBe(true);
        expect(goalAllowsUrl('打开 https://shop.example.com/orders，帮我查订单', 'https://shop.example.com/orders')).toBe(true);
        expect(goalAllowsUrl('Check https://example.org', 'https://evil.example.net')).toBe(false);
        expect(goalAllowsUrl('Check https://user:pass@example.org', 'https://user:pass@example.org')).toBe(false);
    });

    it('formats concise structured summary for Alma chat agents', async () => {
        const { formatMuseSummary } = await import('./chrome-extension/muse.js');

        const parsed = JSON.parse(
            formatMuseSummary({
                phase: 'paused',
                tabId: 88,
                step: 3,
                maxSteps: 12,
                url: 'https://bank.example.com/login',
                title: 'Sign in',
                action: 'handoff',
                handoffReason: 'Enter your password and 2FA code',
                answer: '',
                evidence: '',
                error: '',
            })
        );
        expect(parsed).toEqual({
            phase: 'paused',
            tab: 't88',
            step: '3/12',
            url: 'https://bank.example.com/login',
            title: 'Sign in',
            action: 'handoff',
            handoffReason: 'Enter your password and 2FA code',
        });
    });
});
