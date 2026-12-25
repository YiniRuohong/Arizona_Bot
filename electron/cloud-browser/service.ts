import os from 'node:os';
import type { WebSocket } from 'ws';
import { capturePage, commandSchema, type Action, type Command } from './actions';
import { GoalState, runGoal, type Planner, type TaskProgress } from './agent';
import { LiveFrames, send, viewerInput } from './live';
import { BrowserIssue } from './observe';
import { BrowserSession, hasConfiguredEndpoint, launchBrowser, resolveConfiguredEndpoint, type CloudConfig } from './session';

const LOW_MEM_HOST = os.totalmem() <= 8 * 1024 * 1024 * 1024;
const IDLE_MS = Math.max(60_000, Number(process.env.ALMA_CLOUD_BROWSER_IDLE_MS) || (LOW_MEM_HOST ? 10 * 60 * 1000 : 30 * 60 * 1000));
const MAX_SESSIONS = Math.max(1, Math.min(8, Number(process.env.ALMA_CLOUD_BROWSER_MAX_SESSIONS) || (LOW_MEM_HOST ? 2 : 4)));
const busy = () => new BrowserIssue('This browser is busy. Check status before issuing another command.', 'BUSY');
const paused = () => new BrowserIssue('The user has control. Wait for them to return control in Cloud Browser.', 'PAUSED');

interface Config extends CloudConfig {
    plan: Planner;
    address: (value: string) => string;
    opened?: (thread: string) => void;
}

export function describeIssue(error: unknown) {
    if (error instanceof BrowserIssue) return { code: error.code, error: error.message };
    // A Playwright error can include the complete URL, field contents and call log.
    if (error instanceof Error && error.name === 'TimeoutError') {
        return { code: 'TIMEOUT', error: 'Timed out. Check the current page before attempting another action.' };
    }
    return { code: 'ACTION_FAILED', error: 'Could not complete this action. Check the page and take a new snapshot.' };
}

function threadKey(thread: string) {
    if (!thread || thread.length > 200 || /[\x00-\x1f\x7f]/.test(thread)) throw new BrowserIssue('Invalid thread.', 'INVALID_REQUEST');
    return thread;
}

// One room per Alma thread, with a single writer and any number of viewers.
// Watching is passive: Chromium starts only on explicit start or navigation.
class Room {
    private session?: BrowserSession;
    private backend?: 'cdp' | 'server';
    private starting?: Promise<BrowserSession>;
    private stopping?: Promise<void>;
    private automation?: AbortController;
    private serial = Promise.resolve();
    private queued = 0;
    private idle?: NodeJS.Timeout;
    private manual = false;
    private inputVersion = 0;
    private suspended?: GoalState;
    private taskResult?: Awaited<ReturnType<typeof runGoal>> | ReturnType<typeof describeIssue>;
    private taskProgress?: TaskProgress;
    private handoffReason?: string;
    private readonly live = new LiveFrames();
    private readonly history: { at: number; actor: string; op: string; host: string; result: string; thumb?: string }[] = [];

    constructor(
        private readonly thread: string, private readonly config: Config,
        private readonly canLaunch: () => boolean, private readonly discard: () => void,
    ) {}

    get active() { return !!(this.session || this.starting || this.stopping); }

    private state() {
        return {
            backend: this.backend ?? (hasConfiguredEndpoint(this.config) ? 'cdp' : 'server'),
            running: !!this.session, manual: this.manual, busy: !!this.automation || !!this.starting || !!this.stopping,
            taskStep: this.taskProgress ? `${this.taskProgress.step}/${this.taskProgress.maxSteps}` : '',
            taskAction: this.taskProgress?.action ?? '',
            taskPaused: !!this.suspended,
            handoffReason: this.handoffReason ?? '',
            stream: this.live.stats(),
            timeline: this.history.slice(-12).map(({ at, actor, op, host, result }) => ({ at, actor, op, host, result })),
            last: this.history.at(-1) ? (({ at, actor, op, host, result }) => ({ at, actor, op, host, result }))(this.history.at(-1)!) : undefined,
            ...this.session?.state(),
        };
    }

    private changed = () => {
        if (!this.live.size) return;
        const state = this.state();
        const active = state.tabs?.find(t => t.id === state.activeId);
        this.live.broadcast({ type: 'status', bound: !!active, url: active?.url ?? '', title: active?.title ?? '', ...state });
        this.live.broadcast({ type: 'tabs', tabs: state.tabs ?? [], activeId: state.activeId ?? '' });
        this.live.show(this.session?.page);
    };

    private record(actor: string, op: string, result: string, thumb?: string) {
        // Never copy prompts, form values, page text, paths or query strings to history.
        const host = URL.parse(this.session?.page?.url() || '')?.hostname ?? '';
        this.history.push({ at: Date.now(), actor, op, host, result, ...(thumb ? { thumb } : {}) });
        if (this.history.length > 80) this.history.shift();
        // Keep only the latest 8 thumbnails in memory to bound RAM.
        let keptThumbs = 0;
        for (let i = this.history.length - 1; i >= 0; i--) {
            if (this.history[i].thumb) {
                keptThumbs++;
                if (keptThumbs > 8) delete this.history[i].thumb;
            }
        }
        this.changed();
    }

    private schedule() {
        clearTimeout(this.idle);
        if (this.live.size || this.automation || this.starting || this.stopping || this.queued) return;
        if (!this.session) return this.discard();
        this.idle = setTimeout(() => void this.stop(), IDLE_MS);
        this.idle.unref();
    }

    private async start(): Promise<BrowserSession> {
        if (this.stopping) throw busy();
        if (this.starting) return this.starting;
        if (this.session) return this.session;
        if (!this.canLaunch()) throw new BrowserIssue(`Stop another cloud browser first. ${MAX_SESSIONS} sessions are active.`, 'SESSION_LIMIT');
        this.starting = this.launch();
        this.changed();
        try {
            return await this.starting;
        } finally {
            this.starting = undefined;
            if (!this.session) this.backend = undefined;
            this.changed();
            this.schedule();
        }
    }

    private async launch() {
        // Bind this room to the endpoint chosen at launch. A settings edit
        // applies to the next launch, even if this browser is still running.
        const endpoint = resolveConfiguredEndpoint(this.config);
        this.backend = endpoint ? 'cdp' : 'server';
        const { dataDir, executablePath } = this.config;
        const { context, profileDir, storageStatePath } = await launchBrowser({ dataDir, executablePath, endpoint }, this.thread);
        const session = new BrowserSession(context, this.changed, profileDir, storageStatePath);
        this.session = session;
        context.once('close', () => {
            if (this.session !== session) return;
            this.session = undefined;
            this.backend = undefined;
            this.manual = false;
            this.suspended = undefined;
            this.taskResult = undefined;
            this.handoffReason = undefined;
            this.automation?.abort(new BrowserIssue('The cloud browser closed.', 'DISCONNECTED'));
            this.changed();
            this.schedule();
        });
        try {
            if (!session.page) await session.newPage();
            this.config.opened?.(this.thread);
            return session;
        } catch (error) {
            await session.close().catch(() => {});
            throw error;
        }
    }

    async stop() {
        if (this.stopping) return this.stopping;
        this.suspended = undefined;
        this.taskResult = undefined;
        this.automation?.abort(new BrowserIssue('The browser was stopped.', 'STOPPED'));
        this.stopping = (async () => {
            await this.starting?.catch(() => {});
            await this.session?.close().catch(() => {});
            this.session = undefined;
            this.backend = undefined;
            this.manual = false;
            this.taskProgress = undefined;
            this.handoffReason = undefined;
        })();
        try {
            await this.stopping;
        } finally {
            this.stopping = undefined;
            this.changed();
            this.schedule();
        }
    }

    private takeover() {
        this.inputVersion++;
        if (this.manual) return;
        this.manual = true;
        this.automation?.abort(paused());
        this.changed();
    }

    private resumeIfReady() {
        const goal = this.suspended;
        if (!goal || this.manual || this.automation || this.queued || this.stopping || !this.session) return;
        this.suspended = undefined;
        goal.attempted.clear();
        goal.consecutiveFailures = 0;
        const steer = goal.pendingSteer?.trim();
        goal.pendingSteer = undefined;
        goal.history.push({
            action: 'handoff',
            result: steer
                ? `The user returned control with guidance: ${steer.slice(0, 500)}. Inspect the new page before continuing. Do not repeat a submission.`
                : 'The user returned control. Inspect the new page before continuing. Do not repeat a submission.',
        });
        // The initiating call already returned HANDOFF or PAUSED. The caller
        // can retrieve the verified result via status, never via broadcasts.
        void this.run(goal.task, new AbortController().signal, goal).catch(() => {
            // run records the outcome, including a possible second handoff.
        });
    }

    // Do not run an agent input and a person's keystroke concurrently. The model
    // call itself is outside this queue so takeover never waits on inference.
    private async enqueue<T>(fn: () => Promise<T>) {
        if (this.queued >= 128) throw busy();
        this.queued++;
        const result = this.serial.then(fn);
        this.serial = result.then(() => {}, () => {});
        try {
            return await result;
        } finally {
            this.queued--;
            this.schedule();
        }
    }

    async run(command: Command, request: AbortSignal, continuation?: GoalState) {
        try {
            if (command.op === 'status') return { ...this.state(), taskResult: this.taskResult };
            if (command.op === 'history') return { history: this.history.slice() };
            if (command.op === 'stop') {
                await this.stop();
                return this.state();
            }
            if (command.op === 'pause') {
                if (this.active) this.takeover();
                return this.state();
            }
            if (this.manual) throw paused();
            if (this.automation || this.stopping || this.queued) throw busy();
            if (!this.active && !['open', 'goto', 'task'].includes(command.op)) throw new BrowserIssue('Open a cloud browser first.', 'NO_SESSION');
            const controller = new AbortController();
            this.automation = controller;
            const goal = command.op === 'task' ? continuation ?? new GoalState(command) : undefined;
            if (goal) this.taskResult = undefined;
            this.handoffReason = undefined;
            const signal = AbortSignal.any([request, controller.signal, AbortSignal.timeout(180000)]);
            this.changed();
            try {
                const session = await this.start();
                signal.throwIfAborted();
                const execute = async (action: Action) => {
                    const result = await this.enqueue(() => session.execute(action, signal));
                    signal.throwIfAborted();
                    let thumb: string | undefined;
                    if (session.page && !['tabs', 'downloads', 'snapshot', 'read', 'screenshot'].includes(action.op)) {
                        const buf = await capturePage(session.page, true).catch(() => null);
                        if (buf && buf.length <= 120_000) thumb = buf.toString('base64');
                    }
                    this.record('agent', action.op, 'ok', thumb);
                    return result;
                };
                if (goal) {
                    const result = await runGoal(session, this.thread, goal, this.config.plan, execute, signal, progress => {
                        this.taskProgress = progress;
                        this.changed();
                    });
                    signal.throwIfAborted();
                    this.taskResult = result;
                    this.record('agent', 'task', 'verified');
                    return result;
                }
                return await execute(command);
            } catch (error) {
                const issue = signal.aborted ? signal.reason : error;
                const { code, error: message } = describeIssue(issue);
                if (goal && this.session && !this.stopping && !request.aborted) {
                    if (code === 'HANDOFF' || code === 'PAUSED') this.suspended = goal;
                    else this.taskResult = { code, error: message };
                }
                if (code === 'HANDOFF' && !this.stopping) {
                    this.handoffReason = message;
                    this.takeover();
                }
                this.record('agent', command.op, code);
                throw issue;
            } finally {
                this.automation = undefined;
                this.taskProgress = undefined;
                this.resumeIfReady();
                this.changed();
            }
        } finally {
            this.schedule();
        }
    }

    watch(ws: WebSocket) {
        this.live.add(ws);
        this.schedule();
        this.changed();
        ws.once('close', () => {
            this.live.remove(ws);
            this.schedule();
        });
        ws.on('message', raw => {
            const data = raw.toString();
            if (data.length > 65536) return;
            let msg: Record<string, unknown>;
            try { msg = JSON.parse(data); } catch { return; }
            if (!msg || typeof msg.type !== 'string') return;
            if (msg.type === 'frame_ack') return this.live.ack(ws, Number(msg.seq));
            if (msg.type === 'quality' && typeof msg.quality === 'number') return this.live.setQuality(msg.quality);
            void this.input(msg).catch(error => send(ws, { type: 'error', message: describeIssue(error).error }));
        });
    }

    private async input(msg: Record<string, unknown>) {
        if (msg.type === 'stop') return this.stop();
        if (msg.type === 'start') {
            const s = await this.start();
            if (!s.page) await s.newPage();
            return;
        }
        const session = this.session;
        if (!session || this.stopping) throw new BrowserIssue('Start the cloud browser first.');
        if (msg.type === 'steer' && typeof msg.note === 'string') {
            const note = msg.note.trim().slice(0, 500);
            if (note && this.suspended) this.suspended.pendingSteer = note;
            return;
        }
        if (msg.type === 'release') {
            if (!this.manual) return;
            const note = typeof msg.note === 'string' ? msg.note.trim().slice(0, 500) : '';
            if (note && this.suspended) this.suspended.pendingSteer = note;
            const version = this.inputVersion;
            await this.serial;
            if (this.session !== session || this.stopping || !this.manual || version !== this.inputVersion) return;
            await session.saveState();
            this.manual = false;
            this.handoffReason = undefined;
            this.record('user', 'release', 'ok');
            this.resumeIfReady();
            return;
        }
        this.takeover();
        if (msg.type === 'takeover') return this.record('user', 'takeover', 'ok');
        await this.enqueue(async () => {
            if (this.session !== session || this.stopping || !this.manual) return;
            await viewerInput(session, msg, this.config.address);
            // Record that the person acted without revealing typed characters or length.
            if (!['text', 'key', 'scroll'].includes(String(msg.type))) this.record('user', String(msg.type), 'ok');
        });
    }
}

export class CloudBrowsers {
    private readonly rooms = new Map<string, Room>();
    constructor(private readonly config: Config) {}

    private room(thread: string): Room {
        const key = threadKey(thread);
        const existing = this.rooms.get(key);
        if (existing) return existing;
        const room = new Room(key, this.config, () => [...this.rooms.values()].filter(r => r.active).length < MAX_SESSIONS, () => {
            if (this.rooms.get(key) === room) this.rooms.delete(key);
        });
        this.rooms.set(key, room);
        return room;
    }

    async call(thread: string, body: unknown, signal: AbortSignal) {
        const command = commandSchema.safeParse(body);
        if (!command.success) throw new BrowserIssue('Invalid cloud browser command. See alma browser cloud help.', 'INVALID_REQUEST');
        return this.room(thread).run(command.data, signal);
    }

    watch(thread: string, ws: WebSocket) {
        try { this.room(thread).watch(ws); } catch { ws.close(4400, 'Invalid thread'); }
    }

    async close() {
        await Promise.allSettled([...this.rooms.values()].map(r => r.stop()));
    }
}
