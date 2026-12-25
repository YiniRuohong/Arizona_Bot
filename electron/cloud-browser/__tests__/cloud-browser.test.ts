import { describe, expect, it } from 'vitest';
import { decodeDecision, goalAllowsUrl } from '../agent';
import { resolveConfiguredEndpoint, hasConfiguredEndpoint } from '../session';
import { BrowserIssue } from '../observe';
import { browserURL, commandSchema } from '../actions';

describe('cloud-browser agent helpers', () => {
    it('decodes plain, fenced, think-tagged, and prose-wrapped JSON decisions', () => {
        expect(decodeDecision('{"op":"click","target":"e1"}')).toEqual({ op: 'click', target: 'e1' });
        expect(decodeDecision('```json\n{"op":"done","answer":"9am","evidence":"Open 9am"}\n```')).toEqual({
            op: 'done',
            answer: '9am',
            evidence: 'Open 9am',
        });
        expect(
            decodeDecision('<think>I should click search first.</think>\n{"op":"fill","target":"e2","text":"alma"}'),
        ).toEqual({ op: 'fill', target: 'e2', text: 'alma' });
        expect(
            decodeDecision('Next step:\n{"op":"handoff","reason":"Please enter your password"}\nWaiting for user.'),
        ).toEqual({ op: 'handoff', reason: 'Please enter your password' });
        expect(decodeDecision('not json at all')).toBeNull();
    });

    it('normalizes trailing slashes in goalAllowsUrl without allowing arbitrary domains', () => {
        expect(goalAllowsUrl('Open https://example.org and read title', 'https://example.org/')).toBe(true);
        expect(goalAllowsUrl('Open https://example.org/ and read title', 'https://example.org')).toBe(true);
        expect(goalAllowsUrl('Open https://example.org and read title', 'https://evil.example.net/')).toBe(false);
    });
});

describe('cloud-browser remote CDP endpoint resolution', () => {
    it('prefers static endpoint over dynamic resolver and validates protocol', () => {
        expect(
            resolveConfiguredEndpoint({
                dataDir: '/tmp',
                endpoint: 'http://127.0.0.1:9222',
                resolveEndpoint: () => 'http://127.0.0.1:9333',
            }),
        ).toBe('http://127.0.0.1:9222');

        expect(
            resolveConfiguredEndpoint({
                dataDir: '/tmp',
                resolveEndpoint: () => 'ws://127.0.0.1:9222/devtools/browser/abc',
            }),
        ).toBe('ws://127.0.0.1:9222/devtools/browser/abc');

        expect(hasConfiguredEndpoint({ dataDir: '/tmp', resolveEndpoint: () => '  ' })).toBe(false);
        expect(hasConfiguredEndpoint({ dataDir: '/tmp', resolveEndpoint: () => 'http://127.0.0.1:9222' })).toBe(true);

        expect(() =>
            resolveConfiguredEndpoint({
                dataDir: '/tmp',
                resolveEndpoint: () => 'file:///etc/passwd',
            }),
        ).toThrowError(BrowserIssue);
    });

    it('rejects embedded credentials in browserURL and parses task, click_at, upload, and downloads commands', () => {
        expect(() => browserURL('https://user:pass@example.org')).toThrowError(BrowserIssue);
        expect(browserURL('https://example.org/test')).toBe('https://example.org/test');
        expect(commandSchema.parse({ op: 'task', goal: 'Find hours' })).toEqual({
            op: 'task',
            goal: 'Find hours',
            steps: 12,
            vision: false,
            resumeOnRelease: false,
        });
        expect(commandSchema.parse({ op: 'click_at', x: 320, y: 240 })).toEqual({ op: 'click_at', x: 320, y: 240 });
        expect(commandSchema.parse({ op: 'upload', target: 'e3', path: '/tmp/a.pdf' })).toEqual({
            op: 'upload',
            target: 'e3',
            path: '/tmp/a.pdf',
        });
        expect(commandSchema.parse({ op: 'downloads' })).toEqual({ op: 'downloads' });
    });
});
