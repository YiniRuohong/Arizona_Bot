import { describe, expect, it, vi } from 'vitest';

const executeScript = vi.fn();
(globalThis as Record<string, unknown>).chrome = {
    scripting: { executeScript },
    debugger: {
        sendCommand: vi.fn().mockResolvedValue({}),
        attach: vi.fn().mockResolvedValue(undefined),
        detach: vi.fn().mockResolvedValue(undefined),
        onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
        onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
    },
};

describe('chrome-extension cursor & point probe', () => {
    it('detects secret and consequential targets at point and never snaps away from them', async () => {
        const { resolveProbeTarget } = await import('./chrome-extension/cursor.js');
        const re = /付款|支付|删除|pay|delete/i;

        const pwd = resolveProbeTarget(
            { interactive: true, secret: true, name: 'Password', role: 'textbox', x: 200, y: 150 },
            [],
            200,
            150,
            re
        );
        expect(pwd).toMatchObject({ secret: true, consequential: false, x: 200, y: 150, snapped: false });

        const pay = resolveProbeTarget(
            { interactive: true, secret: false, name: '确认支付', role: 'button', x: 300, y: 400 },
            [],
            300,
            400,
            re
        );
        expect(pay).toMatchObject({ secret: false, consequential: true, x: 300, y: 400, snapped: false });
    });

    it('micro-snaps within 6px only when center hit is non-interactive', async () => {
        const { resolveProbeTarget } = await import('./chrome-extension/cursor.js');
        const re = /pay|delete/i;

        const direct = resolveProbeTarget(
            { interactive: true, secret: false, name: 'Search', role: 'button', x: 100, y: 100 },
            [{ interactive: true, secret: false, name: 'Other', role: 'button', x: 103, y: 100 }],
            100,
            100,
            re
        );
        expect(direct).toMatchObject({ x: 100, y: 100, snapped: false });

        const snapped = resolveProbeTarget(
            { interactive: false, secret: false, name: '', role: 'container', x: 100, y: 100 },
            [{ interactive: true, secret: false, name: 'Submit', role: 'button', x: 104, y: 102 }],
            100,
            100,
            re
        );
        expect(snapped).toMatchObject({ x: 104, y: 102, snapped: true, name: 'Submit', role: 'button' });
    });

    it('swallows chrome.scripting errors on restricted or closed tabs', async () => {
        executeScript.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
        const { cursorGlide, cursorHide, probePoint } = await import('./chrome-extension/cursor.js');
        await expect(
            cursorGlide(1, {
                from: { x: 0, y: 0 },
                c1: { x: 10, y: 10 },
                c2: { x: 20, y: 20 },
                to: { x: 30, y: 30 },
                durationMs: 120,
            })
        ).resolves.toBeUndefined();
        executeScript.mockRejectedValueOnce(new Error('No tab with id'));
        await expect(cursorHide(1)).resolves.toBeUndefined();
        executeScript.mockRejectedValueOnce(new Error('Cannot access'));
        await expect(probePoint(1, 50, 60)).resolves.toMatchObject({
            x: 50,
            y: 60,
            snapped: false,
            secret: false,
            consequential: false,
        });
    });
});

describe('chrome-extension human.js low-latency curve & cursor hooks', () => {
    it('plans fast Bezier curves within low-latency step and duration bounds', async () => {
        const { planCurve } = await import('./chrome-extension/human.js');

        const far = planCurve({ x: 100, y: 100 }, { x: 600, y: 400 }, { fast: true });
        expect(far.from).toEqual({ x: 100, y: 100 });
        expect(far.to).toEqual({ x: 600, y: 400 });
        expect(far.steps).toBeGreaterThanOrEqual(6);
        expect(far.steps).toBeLessThanOrEqual(16);
        expect(far.durationMs).toBeGreaterThanOrEqual(90);
        expect(far.durationMs).toBeLessThanOrEqual(220);
        expect(Number.isFinite(far.c1.x) && Number.isFinite(far.c2.y)).toBe(true);

        const near = planCurve({ x: 100, y: 100 }, { x: 101, y: 101 }, { fast: true });
        expect(near.steps).toBeGreaterThanOrEqual(1);
        expect(near.durationMs).toBeLessThanOrEqual(120);
    });

    it('invokes onGlide and onClick hooks and completes fast click under 450ms', async () => {
        const { click } = await import('./chrome-extension/human.js');
        const onGlide = vi.fn();
        const onClick = vi.fn();
        const t = { tabId: 42, mouse: { x: 100, y: 100 }, stoppedByUser: false };

        const start = Date.now();
        await click(t, 320, 220, { fast: true, label: '搜索', onGlide, onClick });
        const elapsed = Date.now() - start;

        expect(onGlide).toHaveBeenCalledTimes(1);
        expect(onGlide.mock.calls[0][0]).toMatchObject({
            from: { x: 100, y: 100 },
            to: { x: 320, y: 220 },
            label: '搜索',
        });
        expect(onClick).toHaveBeenCalledTimes(1);
        expect(onClick).toHaveBeenCalledWith({ x: 320, y: 220, double: false, label: '搜索' });
        expect(t.mouse).toEqual({ x: 320, y: 220 });
        expect(elapsed).toBeLessThan(450);
    });
});
