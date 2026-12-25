import type { ElementHandle, Frame, JSHandle, Page } from 'playwright';

export class BrowserIssue extends Error {
    constructor(message: string, readonly code = 'ACTION_FAILED') {
        super(message);
    }
}

// Keep real node references in the frame, not selectors or attributes on the site.
// A navigation destroys the handle. A redraw can be recovered only if the original
// and replacement controls both have a unique role and name in the same document.
function scanFrame(limit: number) {
    const selector = 'a[href], button, input, textarea, select, summary, [role], [onclick], [contenteditable=true], [tabindex]';
    const nodes: HTMLElement[] = [];
    // Methods keep this Playwright callback self-contained even when tsx
    // preserves local function names with its module-level helpers.
    const scan = {
    describe(el: HTMLElement) {
        const input = el instanceof HTMLInputElement;
        const field = input || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
        const type = input ? el.type : '';
        const roles: Record<string, string> = {
            A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button',
        };
        const inputRoles: Record<string, string> = {
            checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button', search: 'searchbox', number: 'spinbutton', range: 'slider',
        };
        const role = el.getAttribute('role') || roles[el.tagName] || (input ? inputRoles[type] || 'textbox' : el.isContentEditable ? 'textbox' : 'clickable');
        const labelledIds = el.getAttribute('aria-labelledby');
        const labelled = labelledIds
            ? labelledIds.split(/\s+/).map(id => el.ownerDocument.getElementById(id)?.textContent).join(' ').trim()
            : '';
        // Short-circuit before reading innerText to avoid unnecessary layout reflows.
        const rawName = labelled
            || el.getAttribute('aria-label')
            || (field && el.labels?.length ? Array.from(el.labels).map(l => l.textContent || '').join(' ').trim() : '')
            || (input && role === 'button' ? el.value : !field && !el.isContentEditable ? (el.innerText || el.textContent || '') : '')
            || el.getAttribute('placeholder')
            || el.title
            || el.getAttribute('name')
            || '';
        const name = rawName.replace(/\s+/g, ' ').trim().slice(0, 160);
        const secret = type === 'password' || /password|one-time-code|cc-/.test(el.getAttribute('autocomplete') || '') || /密码|验证码|passcode|verification code/i.test(name);
        return {
            role, name,
            ...(secret ? { private: true } : {}),
            ...(el.matches(':disabled,[aria-disabled=true]') ? { disabled: true } : {}),
            ...(el.matches('[readonly],[aria-readonly=true]') ? { readonly: true } : {}),
            ...(input && ['checkbox', 'radio'].includes(type) ? { checked: el.checked } : {}),
            ...(el instanceof HTMLSelectElement ? { options: Array.from(el.options).slice(0, 20).map(o => o.label.slice(0, 64)) } : {}),
        };
    },
    visit(root: Document | ShadowRoot) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
                if (!(node instanceof HTMLElement)) return NodeFilter.FILTER_SKIP;
                // Reject inert / aria-hidden subtrees in O(1) without descending.
                if (node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') {
                    return NodeFilter.FILTER_REJECT;
                }
                if (node.shadowRoot || node.matches(selector)) return NodeFilter.FILTER_ACCEPT;
                return NodeFilter.FILTER_SKIP;
            },
        });
        let current = walker.nextNode() as HTMLElement | null;
        while (current) {
            if (nodes.length >= limit) return;
            if (current.shadowRoot) scan.visit(current.shadowRoot);
            if (nodes.length >= limit) return;
            if (
                current.matches(selector)
                && !current.matches('[type=hidden],[role=none],[role=presentation]')
            ) {
                const rect = current.getBoundingClientRect();
                if (rect.width && rect.height && current.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
                    nodes.push(current);
                }
            }
            current = walker.nextNode() as HTMLElement | null;
        }
    },
    };
    scan.visit(document);
    return {
        nodes, describe: scan.describe,
        summary: { title: document.title.slice(0, 256), text: (document.body?.innerText || '').slice(0, 12000), controls: nodes.map(scan.describe) },
    };
}

type FrameScan = ReturnType<typeof scanFrame>;
type Control = FrameScan['summary']['controls'][number] & { ref: string; frame: number };
interface Target {
    frame: Frame;
    scan: JSHandle<FrameScan>;
    index: number;
    control: Control;
}

export interface Observation {
    url: string;
    title: string;
    text: string;
    controls: Control[];
    truncated: boolean;
}

const identity = (c: Control) => `${c.role}:${c.name}`.toLowerCase();
const stale = () => new BrowserIssue('The page changed. Take a new snapshot and choose a current control.', 'STALE_REF');

export class PageObserver {
    private targets = new Map<string, Target>();
    private scans: JSHandle<FrameScan>[] = [];
    private seq = 0;

    clear(): void {
        for (const scan of this.scans) void scan.dispose().catch(() => {});
        this.scans = [];
        this.targets.clear();
    }

    async snapshot(page: Page): Promise<Observation> {
        this.clear();
        const frames = page.frames();
        const controls: Control[] = [];
        const text: string[] = [];
        let title = '';
        let truncated = frames.length > 12;
        const selected = frames.slice(0, 12);
        if (selected.length === 0) {
            return { url: page.url(), title, text: '', controls, truncated };
        }

        // Snapshot main frame first so navigation errors fail fast.
        try {
            const mainScan = await selected[0].evaluateHandle(scanFrame, 180);
            this.scans.push(mainScan);
            const result = await mainScan.evaluate(s => s.summary);
            title = result.title;
            text.push(result.text);
            truncated ||= result.controls.length === 180 || result.text.length === 12000;
            for (const [index, row] of result.controls.entries()) {
                const control = { ref: `e${++this.seq}`, frame: 0, ...row };
                this.targets.set(control.ref, { scan: mainScan, index, frame: selected[0], control });
                controls.push(control);
            }
        } catch {
            throw stale();
        }

        // Snapshot sub-frames concurrently to avoid sequential CDP round-trips over remote links.
        const remainingAfterMain = 180 - controls.length;
        if (selected.length > 1 && remainingAfterMain > 0) {
            const subResults = await Promise.allSettled(
                selected.slice(1).map(async (frame, offset) => {
                    const scan = await frame.evaluateHandle(scanFrame, remainingAfterMain);
                    const result = await scan.evaluate(s => s.summary);
                    return { idx: offset + 1, frame, scan, result };
                }),
            );
            for (const settled of subResults) {
                if (settled.status !== 'fulfilled') {
                    // An ad frame may disappear while it is being read.
                    truncated = true;
                    continue;
                }
                const { idx, frame, scan, result } = settled.value;
                const remaining = 180 - controls.length;
                if (remaining <= 0) {
                    void scan.dispose().catch(() => {});
                    if (result.controls.length > 0 || result.text.length > 0) truncated = true;
                    continue;
                }
                this.scans.push(scan);
                text.push(result.text);
                const slice = result.controls.slice(0, remaining);
                truncated ||= result.controls.length > remaining || result.controls.length === remainingAfterMain || result.text.length === 12000;
                for (const [index, row] of slice.entries()) {
                    const control = { ref: `e${++this.seq}`, frame: idx, ...row };
                    this.targets.set(control.ref, { scan, index, frame, control });
                    controls.push(control);
                }
            }
        }

        const content = text.join('\n');
        return { url: page.url(), title, text: content.slice(0, 12000), controls, truncated: truncated || content.length > 12000 };
    }

    private unique(matches: Target[]): Target {
        if (!matches.length) throw new BrowserIssue('No visible match. Take a fresh snapshot.', 'NOT_FOUND');
        if (matches.length > 1) {
            const refs = matches.slice(0, 6).map(t => `${t.control.ref} ${identity(t.control)}`);
            throw new BrowserIssue(`Multiple matches: ${refs.join(', ')}. Choose a ref.`, 'AMBIGUOUS');
        }
        return matches[0];
    }

    async resolve(page: Page, name: string): Promise<{ element: ElementHandle<HTMLElement>; control: Control }> {
        let target: Target | undefined;
        if (/^e\d+$/.test(name)) {
            target = this.targets.get(name);
        } else {
            await this.snapshot(page);
            const key = name.trim().toLowerCase();
            const matches = [...this.targets.values()].filter(t => t.control.name.toLowerCase() === key || identity(t.control) === key);
            target = this.unique(matches);
        }
        if (!target || target.frame.page() !== page || target.frame.isDetached()) throw stale();
        let element = await target.scan.evaluateHandle((s, i) => s.nodes[i], target.index).catch(() => null);
        if (!element) throw stale();
        const current = await target.scan.evaluate((s, i) => s.nodes[i].isConnected ? s.describe(s.nodes[i]) : null, target.index).catch(() => { throw stale(); });
        if (!current) {
            await element.dispose();
            const { control, frame } = target;
            const same = (t: Target) => t.frame === frame && identity(t.control) === identity(control);
            if (!control.name || [...this.targets.values()].filter(same).length !== 1) throw stale();
            await this.snapshot(page);
            const matches = [...this.targets.values()].filter(same);
            if (matches.length !== 1) throw stale();
            target = matches[0];
            element = await target.scan.evaluateHandle((s, i) => s.nodes[i], target.index);
        } else if (current.name !== target.control.name || current.role !== target.control.role || current.private !== target.control.private) {
            await element.dispose();
            throw stale();
        }
        return { element, control: target.control };
    }
}
