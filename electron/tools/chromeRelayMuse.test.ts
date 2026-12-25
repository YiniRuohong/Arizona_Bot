import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const EXT_DIR = path.resolve(process.cwd(), 'electron/chrome-extension');

describe('Alma Muse Chrome Extension (MV3 & silent engine)', () => {
    it('passes MV3 manifest, icon, side_panel, and CSP static checks', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
        expect(manifest.manifest_version).toBe(3);
        expect(manifest.permissions).toEqual(expect.arrayContaining(['scripting', 'sidePanel', 'tabs', 'tabGroups', 'storage']));
        expect(manifest.side_panel?.default_path).toBe('sidepanel.html');
        expect(fs.existsSync(path.join(EXT_DIR, manifest.side_panel.default_path))).toBe(true);

        // Every referenced icon must exist on disk.
        for (const iconPath of Object.values<string>(manifest.icons || {})) {
            expect(fs.existsSync(path.join(EXT_DIR, iconPath))).toBe(true);
        }

        // No inline scripts or inline event handlers in extension HTML (MV3 CSP).
        for (const htmlFile of ['sidepanel.html', 'popup.html']) {
            const html = fs.readFileSync(path.join(EXT_DIR, htmlFile), 'utf8');
            expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
            expect(html).not.toMatch(/\sonclick=|\sonchange=|\sonsubmit=/i);
        }
    });

    it('decodes Muse decisions cleanly and enforces URL & consequential guards', async () => {
        // Minimal chrome stub for module import
        const g = globalThis as Record<string, unknown>;
        const prevChrome = g.chrome;
        g.chrome = {
            tabs: { onRemoved: { addListener: () => {} } },
            debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
            storage: {
                local: { get: async () => ({}), set: async () => {} },
                session: { get: async () => ({}), set: async () => {} },
            },
            runtime: { sendMessage: async () => ({}) },
        };
        try {
            const muse = await import(pathToFileURL(path.join(EXT_DIR, 'muse.js')).href);
            const silent = await import(pathToFileURL(path.join(EXT_DIR, 'silent.js')).href);

            expect(muse.decodeMuseDecision('<think>check</think>\n{"op":"click","target":"e2"}')).toEqual({
                op: 'click',
                target: 'e2',
            });
            expect(muse.decodeMuseDecision('Done: {"op":"done","answer":"ok","evidence":"Example Domain"}')).toEqual({
                op: 'done',
                answer: 'ok',
                evidence: 'Example Domain',
            });
            expect(muse.decodeMuseDecision('{"op":"handoff","reason":"Enter OTP"}')).toEqual({
                op: 'handoff',
                reason: 'Enter OTP',
            });
            expect(muse.decodeMuseDecision('invalid')).toBeNull();

            expect(muse.goalAllowsUrl('Open https://example.org and read', 'https://example.org/')).toBe(true);
            expect(muse.goalAllowsUrl('Open https://example.org and read', 'https://evil.example.net/')).toBe(false);
            expect(muse.goalAllowsUrl('Open https://user:pass@example.org', 'https://user:pass@example.org/')).toBe(false);

            expect(silent.isConsequentialName('Pay Now')).toBe(true);
            expect(silent.isConsequentialName('提交订单')).toBe(true);
            expect(silent.isConsequentialName('Search Directory')).toBe(false);
        } finally {
            g.chrome = prevChrome;
        }
    });

    it('runs a full silent background task with HANDOFF pause, steer resume, and zero debugger attach', async () => {
        const g = globalThis as Record<string, unknown>;
        const prevChrome = g.chrome;
        const prevFetch = g.fetch;
        const sessionStore: Record<string, any> = {};
        const localStore: Record<string, any> = {
            museConfig: { baseUrl: 'http://127.0.0.1:3425/v1', model: 'test-model', apiKey: 'k', strictSilent: true },
        };
        let debuggerAttachCalls = 0;
        let sawAllFrames = false;
        let notificationsSent = 0;
        let pageText = 'Initial Page';
        let planStep = 0;

        g.fetch = async (url: string) => {
            if (String(url).includes('/api/cloud-browser/muse-plan')) {
                planStep++;
                const replies = [
                    '{"op":"handoff","reason":"Please sign in on the Alma tab"}',
                    '{"op":"done","answer":"Signed in successfully","evidence":"Welcome back, Andy"}',
                ];
                return {
                    ok: true,
                    json: async () => ({ text: replies[Math.min(planStep - 1, replies.length - 1)] }),
                } as unknown as Response;
            }
            return { ok: false, status: 500, text: async () => 'unexpected fallback' } as unknown as Response;
        };

        g.chrome = {
            tabs: {
                onRemoved: { addListener: () => {} },
                query: async () => [{ id: 10, windowId: 1, active: true, url: 'https://user-work.example' }],
                create: async (opts: any) => ({ id: 42, windowId: 1, active: opts.active === true, url: opts.url, title: 'Alma Bg', status: 'complete', groupId: 7 }),
                get: async (id: number) => ({ id, windowId: 1, active: false, url: 'https://example.org/', title: 'Portal', status: 'complete', groupId: 7 }),
                group: async () => 7,
                update: async (id: number) => ({ id, windowId: 1, active: false, url: 'https://example.org/', title: 'Portal', status: 'complete', groupId: 7 }),
            },
            tabGroups: {
                query: async () => [{ id: 7, title: 'Alma', windowId: 1 }],
                get: async () => ({ id: 7, title: 'Alma', windowId: 1 }),
                update: async () => ({}),
            },
            windows: {
                getLastFocused: async () => ({ id: 1, focused: true }),
                update: async () => ({}),
            },
            scripting: {
                executeScript: async (opts: any) => {
                    if (opts?.target?.allFrames) sawAllFrames = true;
                    return [
                        {
                            frameId: 0,
                            result: { url: 'https://example.org/', title: 'Portal', text: pageText, controls: [{ localRef: 'l1', role: 'button', name: 'Continue' }], truncated: false },
                        },
                        {
                            frameId: 12,
                            result: { url: 'https://iframe.example.org/', title: 'Embedded', text: 'Iframe body', controls: [{ localRef: 'l1', role: 'textbox', name: 'Code' }], truncated: false },
                        },
                    ];
                },
            },
            notifications: {
                create: () => { notificationsSent++; },
                onClicked: { addListener: () => {} },
            },
            action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
            debugger: {
                attach: async () => { debuggerAttachCalls++; },
                onEvent: { addListener: () => {} },
                onDetach: { addListener: () => {} },
            },
            storage: {
                local: {
                    get: async (k: string) => ({ [k]: localStore[k] }),
                    set: async (o: Record<string, any>) => Object.assign(localStore, o),
                },
                session: {
                    get: async (k: string | string[]) => {
                        if (Array.isArray(k)) return Object.fromEntries(k.map(x => [x, sessionStore[x]]));
                        return { [k]: sessionStore[k] };
                    },
                    set: async (o: Record<string, any>) => Object.assign(sessionStore, o),
                },
            },
            runtime: {
                getURL: (p: string) => `chrome-extension://test/${p}`,
                sendMessage: async () => ({}),
            },
        };

        try {
            const muse = await import(`${pathToFileURL(path.join(EXT_DIR, 'muse.js')).href}?t=${Date.now()}`);
            await muse.startMuseTask({ goal: 'Sign in at https://example.org/ and confirm welcome text', fromCurrentTab: true });

            // Wait for HANDOFF pause
            for (let i = 0; i < 30; i++) {
                const st = await muse.getMuseState();
                if (st.phase === 'paused') break;
                await new Promise(r => setTimeout(r, 20));
            }
            const paused = await muse.getMuseState();
            expect(paused.phase).toBe('paused');
            expect(paused.handoffReason).toContain('sign in');
            expect(sawAllFrames).toBe(true);
            expect(notificationsSent).toBeGreaterThanOrEqual(1);

            // User finishes login in Alma tab, then clicks Return & Resume with steer guidance
            pageText = 'Welcome back, Andy';
            await muse.resumeMuseTask('I logged in, please confirm');
            for (let i = 0; i < 30; i++) {
                const st = await muse.getMuseState();
                if (st.phase === 'done') break;
                await new Promise(r => setTimeout(r, 20));
            }
            const done = await muse.getMuseState();
            expect(done.phase).toBe('done');
            expect(done.evidence).toBe('Welcome back, Andy');
            expect(done.silentMode).toBe(true);
            expect(notificationsSent).toBeGreaterThanOrEqual(2);
            // Zero chrome.debugger attachment => zero yellow infobar!
            expect(debuggerAttachCalls).toBe(0);
        } finally {
            g.chrome = prevChrome;
            g.fetch = prevFetch;
        }
    });
});
