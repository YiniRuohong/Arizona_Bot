import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { ElementHandle, Page } from 'playwright';
import { z } from 'zod';
import { BrowserIssue, PageObserver } from './observe';

const target = z.string().trim().min(1).max(256);
const text = z.string().max(4000);
const url = z.string().trim().min(1).max(8192);
const tab = z.string().regex(/^t\d+$/);
const key = z.string().regex(/^(Enter|Tab|Escape|Space|Backspace|Delete|Home|End|Arrow(Up|Down|Right|Left)|Page(Up|Down))$/);

// The CLI, the goal runner and the live viewer share the same action vocabulary.
// Only the viewer has a path for free-form key chords and text in private fields.
export const actionSchema = z.discriminatedUnion('op', [
    z.object({ op: z.literal('goto'), url }),
    z.object({ op: z.literal('open'), url: url.optional() }),
    z.object({ op: z.literal('use'), tab }),
    z.object({ op: z.literal('close'), tab: tab.optional() }),
    z.object({ op: z.enum(['back', 'forward', 'reload', 'snapshot', 'read', 'tabs', 'screenshot', 'downloads']) }),
    z.object({ op: z.enum(['click', 'hover', 'check', 'uncheck']), target }),
    z.object({ op: z.literal('click_at'), x: z.number().min(0).max(1280), y: z.number().min(0).max(800) }),
    z.object({ op: z.enum(['fill', 'select']), target, text }),
    z.object({ op: z.literal('upload'), target, path: text.trim().min(1) }),
    z.object({ op: z.literal('press'), key, target: target.optional() }),
    z.object({ op: z.literal('scroll'), dy: z.number().int().min(-4000).max(4000) }),
    z.object({ op: z.literal('wait'), text: text.min(1), timeout: z.number().int().min(100).max(20000).optional() }),
]);
export type Action = z.infer<typeof actionSchema>;
export const commandSchema = z.union([
    actionSchema,
    z.object({ op: z.literal('status') }),
    z.object({ op: z.literal('history') }),
    z.object({ op: z.literal('stop') }),
    z.object({ op: z.literal('pause') }),
    z.object({
        op: z.literal('task'),
        goal: text.trim().min(1),
        steps: z.number().int().min(1).max(30).default(12),
        vision: z.boolean().default(false),
        resumeOnRelease: z.boolean().default(false),
    }),
]);
export type Command = z.infer<typeof commandSchema>;

export function browserURL(value: string): string {
    const address = URL.parse(value);
    if (!address || !['http:', 'https:'].includes(address.protocol) || address.username || address.password) {
        throw new BrowserIssue('Use an absolute HTTP(S) URL without embedded credentials.', 'INVALID_URL');
    }
    return address.href;
}

export const handoff = () => new BrowserIssue('Complete this step in Cloud Browser, then return control to Alma.', 'HANDOFF');
const consequential = /付款|支付|购买|下单|提交订单|确认预订|转账|删除|发送|发布|授权|\b(pay|buy|place order|purchase|confirm booking|transfer|delete|send|publish|authorize)\b/i;
const secretFields = 'input[type=password],input[autocomplete*=password],input[autocomplete=one-time-code],input[autocomplete^=cc-]';

export async function capturePage(page: Page, vision = false): Promise<Buffer> {
    return page.screenshot({
        type: vision ? 'jpeg' : 'png',
        ...(vision ? { quality: 65 } : {}),
        mask: page.frames().map(frame => frame.locator(secretFields)),
        timeout: 5000,
    });
}

// Show a brief non-interactive visual pulse where Alma is acting so the live
// viewer sees clicks/fills in real time (Muse-style visual feedback).
export async function highlightAt(page: Page, x: number, y: number, label = ''): Promise<void> {
    await page.evaluate(({ x, y, label }) => {
        const ring = document.createElement('div');
        ring.setAttribute('data-alma-pulse', '1');
        ring.style.cssText = [
            'position:fixed',
            `left:${Math.round(x)}px`,
            `top:${Math.round(y)}px`,
            'width:28px',
            'height:28px',
            'margin:-14px 0 0 -14px',
            'border-radius:9999px',
            'border:2.5px solid #38bdf8',
            'background:rgba(56,189,248,0.22)',
            'box-shadow:0 0 0 4px rgba(56,189,248,0.18)',
            'pointer-events:none',
            'z-index:2147483647',
            'transition:transform 0.45s ease-out, opacity 0.45s ease-out',
            'transform:scale(0.8)',
            'opacity:1',
        ].join(';');
        if (label) {
            const tag = document.createElement('div');
            tag.textContent = label.slice(0, 28);
            tag.style.cssText = 'position:absolute;left:18px;top:-22px;padding:2px 6px;border-radius:4px;background:#0f172a;color:#e0f2fe;font:600 11px/1.2 system-ui,sans-serif;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.25);';
            ring.appendChild(tag);
        }
        document.documentElement.appendChild(ring);
        requestAnimationFrame(() => {
            ring.style.transform = 'scale(1.55)';
            ring.style.opacity = '0';
        });
        setTimeout(() => ring.remove(), 550);
    }, { x, y, label }).catch(() => {});
}

async function highlightElement(page: Page, element: ElementHandle<HTMLElement>, label: string): Promise<void> {
    const box = await element.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0) {
        await highlightAt(page, box.x + box.width / 2, box.y + box.height / 2, label);
    }
}

async function guardPoint(page: Page, x: number, y: number) {
    const facts = await page.evaluate(({ x, y, selectors }) => {
        const el = document.elementFromPoint(x, y);
        if (!(el instanceof HTMLElement)) return null;
        const priv = el.matches(selectors) || !!el.closest(selectors);
        const interactive = el.closest('button, a, [role=button], input[type=submit], input[type=button]');
        const name = interactive instanceof HTMLElement
            ? (interactive.getAttribute('aria-label') || interactive.textContent || interactive.getAttribute('value') || '').trim().slice(0, 160)
            : '';
        return { private: priv, name };
    }, { x, y, selectors: secretFields }).catch(() => null);
    if (facts && (facts.private || (facts.name && consequential.test(facts.name)))) throw handoff();
}

async function guardFocusedField(page: Page, key: string) {
    for (const frame of page.frames()) {
        const focused = frame.locator(':focus');
        if (!await focused.count()) continue;
        const facts = await focused.first().evaluate((el, selectors) => ({
            private: el.matches(selectors),
            name: el.getAttribute('aria-label') || el.textContent || '',
            submit: el.closest('form')?.querySelector('button:not([type]),[type=submit]')?.textContent || '',
        }), secretFields);
        if (facts.private || (['Enter', 'Space'].includes(key) && consequential.test(facts.name + ' ' + facts.submit))) throw handoff();
    }
}

// Return what actually happened. A successful click is input dispatched, never
// proof that a server accepted a form. The caller observes the resulting page.
export async function interact(page: Page, observer: PageObserver, action: Action, signal: AbortSignal) {
    switch (action.op) {
        case 'scroll':
            await page.mouse.wheel(0, action.dy);
            return { dy: action.dy };
        case 'wait':
            await page.getByText(action.text, { exact: false }).first().waitFor({ state: 'visible', timeout: action.timeout ?? 5000 });
            return { visible: true };
        case 'click_at':
            await guardPoint(page, action.x, action.y);
            signal.throwIfAborted();
            await highlightAt(page, action.x, action.y, 'click');
            await page.mouse.click(action.x, action.y);
            return { x: action.x, y: action.y };
        case 'press':
            if (!action.target) {
                await guardFocusedField(page, action.key);
                signal.throwIfAborted();
                await page.keyboard.press(action.key);
                return { key: action.key };
            }
            break;
    }
    if (!('target' in action) || !action.target) throw new BrowserIssue('Expected an element action.');
    const { element, control } = await observer.resolve(page, action.target);
    const receipt = { ref: control.ref, role: control.role, name: control.name };
    try {
        if (control.private || (action.op !== 'hover' && consequential.test(control.name))) throw handoff();
        if (action.op !== 'upload' && (!await element.isVisible() || !await element.isEnabled())) {
            throw new BrowserIssue('The control is hidden or disabled.', 'NOT_ACTIONABLE');
        }
        signal.throwIfAborted();
        await highlightElement(page, element, action.op);
        switch (action.op) {
            case 'click':
                await element.click();
                break;
            case 'hover':
                await element.hover();
                break;
            case 'check':
            case 'uncheck':
                await element.setChecked(action.op === 'check');
                return { ...receipt, checked: await element.isChecked() };
            case 'fill': {
                if (!await element.isEditable()) throw new BrowserIssue('The field is read-only.', 'NOT_ACTIONABLE');
                signal.throwIfAborted();
                await element.fill(action.text);
                const matched = await element.evaluate((el, expected) => {
                    const value = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.innerText;
                    return value === expected;
                }, action.text);
                if (!matched) throw new BrowserIssue('The field did not retain the requested text.', 'VALUE_MISMATCH');
                return { ...receipt, verified: true };
            }
            case 'select': {
                const selected = await element.selectOption({ label: action.text });
                return { ...receipt, selected };
            }
            case 'upload': {
                const resolved = resolve(action.path);
                const info = await stat(resolved).catch(() => null);
                if (!info || !info.isFile()) throw new BrowserIssue('Upload file does not exist or is not a regular file.', 'INVALID_REQUEST');
                signal.throwIfAborted();
                await element.setInputFiles(resolved);
                return { ...receipt, uploaded: basename(resolved) };
            }
            case 'press':
                await element.focus();
                await guardFocusedField(page, action.key);
                signal.throwIfAborted();
                await element.press(action.key);
                break;
        }
        return receipt;
    } finally {
        await element.dispose().catch(() => {});
    }
}
