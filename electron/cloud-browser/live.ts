import type { CDPSession, Page } from 'playwright';
import type { WebSocket } from 'ws';
import { FrameFlow } from '../screen-frame-flow';
import { BrowserIssue } from './observe';
import type { BrowserSession } from './session';

export function send(ws: WebSocket, data: object) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
}

// One CDP producer per active page. Each viewer has its own ACK window. A slow
// viewer keeps just the most recent pending JPEG, even if the page stops painting.
export class LiveFrames {
    private viewers = new Map<WebSocket, { flow: FrameFlow; pending?: string; sentAt?: number }>();
    private page?: Page;
    private cast?: CDPSession;
    private seq = 0;
    private last?: string;
    private generation = 0;
    private quality = 72;
    private everyNthFrame = 1;
    private manualQuality = false;
    private rttMs = 0;
    private lastAdaptAt = 0;

    get size() { return this.viewers.size; }

    stats() {
        return {
            quality: this.quality,
            everyNthFrame: this.everyNthFrame,
            rttMs: Math.round(this.rttMs),
            viewers: this.viewers.size,
        };
    }

    setQuality(next: number) {
        const clamped = Math.max(40, Math.min(85, Math.round(next)));
        this.manualQuality = true;
        if (clamped === this.quality) return;
        this.quality = clamped;
        this.restartCast();
    }

    private restartCast() {
        if (this.cast) {
            void this.cast.send('Page.startScreencast', {
                format: 'jpeg',
                quality: this.quality,
                everyNthFrame: this.everyNthFrame,
            }).catch(() => {});
        }
    }

    private adapt(rtt: number) {
        this.rttMs = this.rttMs ? this.rttMs * 0.7 + rtt * 0.3 : rtt;
        if (this.manualQuality || Date.now() - this.lastAdaptAt < 3000) return;
        let nextQ = this.quality;
        let nextNth = this.everyNthFrame;
        if (this.rttMs > 450) {
            nextQ = 50;
            nextNth = 2;
        } else if (this.rttMs > 240) {
            nextQ = 62;
            nextNth = 1;
        } else if (this.rttMs < 140) {
            nextQ = 74;
            nextNth = 1;
        }
        if (nextQ !== this.quality || nextNth !== this.everyNthFrame) {
            this.quality = nextQ;
            this.everyNthFrame = nextNth;
            this.lastAdaptAt = Date.now();
            this.restartCast();
        }
    }

    add(ws: WebSocket) {
        this.viewers.set(ws, { flow: new FrameFlow(Date.now, true), pending: this.last });
        this.flush(ws);
    }

    remove(ws: WebSocket) {
        this.viewers.delete(ws);
        if (!this.size) this.show(undefined);
    }

    broadcast(data: object) {
        for (const ws of this.viewers.keys()) send(ws, data);
    }

    ack(ws: WebSocket, seq: number) {
        const viewer = this.viewers.get(ws);
        if (viewer?.sentAt) {
            this.adapt(Math.max(1, Date.now() - viewer.sentAt));
            viewer.sentAt = undefined;
        }
        viewer?.flow.ack(seq);
        this.flush(ws);
    }

    private flush(ws: WebSocket) {
        const viewer = this.viewers.get(ws);
        if (!viewer?.pending || ws.readyState !== ws.OPEN || !viewer.flow.canSend(ws.bufferedAmount)) return;
        viewer.sentAt = Date.now();
        viewer.flow.noteSent(this.seq, viewer.pending.length);
        ws.send(viewer.pending);
        viewer.pending = undefined;
    }

    show(page: Page | undefined) {
        if (!this.size) page = undefined;
        if (this.page === page) return;
        this.page = page;
        const generation = ++this.generation;
        if (!page) this.last = undefined;
        for (const v of this.viewers.values()) {
            v.pending = undefined;
            v.flow.pause();
        }
        const previous = this.cast;
        this.cast = undefined;
        void previous?.detach().catch(() => {});
        if (!page) return;
        void this.start(page, generation).catch(() => {
            if (generation !== this.generation) return;
            this.broadcast({ type: 'error', message: 'Cannot stream this page. Reopen the cloud browser panel.' });
        });
    }

    private async start(page: Page, generation: number) {
        const cdp = await page.context().newCDPSession(page);
        if (generation !== this.generation) return cdp.detach();
        this.cast = cdp;
        let painted = false;
        const frame = (data: string) => {
            if (generation !== this.generation) return;
            painted = true;
            const size = page.viewportSize();
            this.last = JSON.stringify({ type: 'frame', data, ...size, seq: ++this.seq });
            for (const [ws, viewer] of this.viewers) {
                viewer.pending = this.last;
                this.flush(ws);
            }
        };
        cdp.on('Page.screencastFrame', event => {
            void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
            frame(event.data);
        });
        await cdp.send('Page.startScreencast', { format: 'jpeg', quality: this.quality, everyNthFrame: this.everyNthFrame });
        if (!painted) {
            const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: this.quality });
            if (!painted) frame(shot.data);
        }
    }
}

const coordinate = (value: unknown, max: number) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > max) throw new BrowserIssue('Invalid input position.');
    return value;
};

// The same wire as herdr.BrowserLive. No scripts, raw CDP commands, or file paths
// arrive from the viewer. The caller serializes input with the control hand-off.
export async function viewerInput(session: BrowserSession, msg: Record<string, unknown>, address: (s: string) => string) {
    if (msg.type === 'navigate' && typeof msg.url === 'string') return session.navigate(address(msg.url));
    if (msg.type === 'tab') {
        if (msg.action === 'new') return session.newPage();
        if (msg.action === 'view' || msg.action === 'close') return session.switchTab(String(msg.id), msg.action === 'close');
    }
    const page = session.page;
    if (!page) throw new BrowserIssue('Open a page first.');
    switch (msg.type) {
        case 'back': return page.goBack({ waitUntil: 'domcontentloaded' });
        case 'forward': return page.goForward({ waitUntil: 'domcontentloaded' });
        case 'reload': return page.reload({ waitUntil: 'domcontentloaded' });
        case 'tap':
        case 'double_tap':
            return page.mouse.click(coordinate(msg.x, 1280), coordinate(msg.y, 800), { clickCount: msg.type === 'tap' ? 1 : 2 });
        case 'scroll':
            await page.mouse.move(coordinate(msg.x, 1280), coordinate(msg.y, 800));
            return page.mouse.wheel(coordinate(msg.dx, 5000), coordinate(msg.dy, 5000));
        case 'text':
            if (typeof msg.text === 'string' && msg.text.length <= 16384) return page.keyboard.insertText(msg.text);
            break;
        case 'key': {
            const names: Record<string, string> = { cmd: 'ControlOrMeta', ctrl: 'Control', shift: 'Shift', alt: 'Alt' };
            if (typeof msg.key === 'string' && msg.key.length <= 64) {
                return page.keyboard.press(msg.key.split('+').map(part => names[part] ?? part).join('+'));
            }
            break;
        }
    }
    throw new BrowserIssue('Unknown browser input.');
}
