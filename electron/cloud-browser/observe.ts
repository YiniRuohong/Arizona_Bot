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
        const labelled = (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => el.ownerDocument.getElementById(id)?.textContent).join(' ').trim();
        const label = field ? Array.from(el.labels || []).map(l => l.innerText).join(' ').trim() : '';
        const caption = input && role === 'button' ? el.value : !field && !el.isContentEditable ? el.innerText : '';
        const name = (labelled || el.getAttribute('aria-label') || label || caption || el.getAttribute('placeholder') || el.title || el.getAttribute('name') || '')
            .replace(/\s+/g, ' ').trim().slice(0, 160);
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
        for (const node of root.querySelectorAll('*')) {
            if (nodes.length >= limit) return;
            if (node.shadowRoot) scan.visit(node.shadowRoot);
            if (!(node instanceof HTMLElement) || !node.matches(selector)) continue;
            if (node.matches('[type=hidden],[inert], [role=none], [role=presentation]') || node.closest('[inert],[aria-hidden=true]')) continue;
            const rect = node.getBoundingClientRect();
            if (!rect.width || !rect.height || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
            nodes.push(node);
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
        for (const [idx, frame] of frames.slice(0, 12).entries()) {
            const remaining = 180 - controls.length;
            if (!remaining) break;
            try {
                const scan = await frame.evaluateHandle(scanFrame, remaining);
                this.scans.push(scan);
                const result = await scan.evaluate(s => s.summary);
                if (idx === 0) title = result.title;
                text.push(result.text);
                truncated ||= result.controls.length === remaining || result.text.length === 12000;
                for (const [index, row] of result.controls.entries()) {
                    const control = { ref: `e${++this.seq}`, frame: idx, ...row };
                    this.targets.set(control.ref, { scan, index, frame, control });
                    controls.push(control);
                }
            } catch {
                // An ad frame may disappear while it is being read. Never return
                // the next page's URL alongside a stale main frame's controls.
                if (idx === 0 || !this.scans.length) throw stale();
                truncated = true;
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
