import { createHash } from 'node:crypto';
import { access, chmod, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Browser, BrowserContext, Download, Page } from 'playwright';
import { browserURL, capturePage, interact, type Action } from './actions';
import { BrowserIssue, PageObserver } from './observe';

export interface CloudConfig {
    dataDir: string;
    endpoint?: string;
    resolveEndpoint?: () => string | undefined;
    executablePath?: string;
}

function configuredEndpoint(config: CloudConfig) {
    return config.endpoint?.trim() || config.resolveEndpoint?.()?.trim();
}

export function resolveConfiguredEndpoint(config: CloudConfig): string | undefined {
    const raw = configuredEndpoint(config);
    if (!raw) return undefined;
    const parsed = URL.parse(raw);
    if (!parsed || !['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
        throw new BrowserIssue('Invalid remote CDP endpoint URL. Use http(s):// or ws(s)://.', 'INVALID_CDP_URL');
    }
    return raw;
}

export function hasConfiguredEndpoint(config: CloudConfig): boolean {
    return Boolean(configuredEndpoint(config));
}

export interface LaunchResult {
    context: BrowserContext;
    profileDir: string;
    storageStatePath?: string;
}

export async function launchBrowser(config: CloudConfig, thread: string): Promise<LaunchResult> {
    const { chromium } = await import('playwright');
    const id = createHash('sha256').update(thread).digest('hex');
    const profileDir = join(config.dataDir, 'cloud-browser', id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const options = { viewport: { width: 1280, height: 800 }, acceptDownloads: true };
    const endpoint = resolveConfiguredEndpoint(config);
    if (endpoint) {
        const storageStatePath = join(profileDir, 'storage-state.json');
        let hasState = false;
        try {
            await access(storageStatePath);
            hasState = true;
        } catch {
            hasState = false;
        }
        let browser: Browser | undefined;
        try {
            browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 });
            // Never attach to a provider's default context or to another thread's pages.
            const context = await browser.newContext(hasState ? { ...options, storageState: storageStatePath } : options);
            context.once('close', () => void browser?.close().catch(() => {}));
            return { context, profileDir, storageStatePath };
        } catch {
            await browser?.close().catch(() => {});
            // CDP URLs often contain provider credentials. Playwright errors include the URL.
            throw new BrowserIssue('Could not open an isolated context on the configured CDP browser.', 'CDP_UNAVAILABLE');
        }
    }
    try {
        const context = await chromium.launchPersistentContext(profileDir, {
            ...options, executablePath: config.executablePath, headless: true, timeout: 15000,
            handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
            // Lightweight headless flags to lower RAM/CPU usage and avoid /dev/shm OOM on low-spec hosts.
            args: [
                '--disable-dev-shm-usage',
                '--disable-extensions',
                '--disable-background-networking',
                '--disable-default-apps',
                '--disable-sync',
                '--disable-translate',
                '--disable-component-update',
                '--metrics-recording-only',
                '--no-first-run',
                '--mute-audio',
                '--renderer-process-limit=4',
            ],
        });
        return { context, profileDir };
    } catch {
        throw new BrowserIssue('Could not launch server Chromium. Run pnpm exec playwright install chromium or configure ALMA_CLOUD_BROWSER_EXECUTABLE.', 'LAUNCH_FAILED');
    }
}

export interface DownloadEntry {
    name: string;
    path: string;
    at: number;
}

interface Tab {
    id: string;
    page: Page;
    title: string;
}

export class BrowserSession {
    private readonly tabs = new Map<string, Tab>();
    private readonly observer = new PageObserver();
    private readonly downloads: DownloadEntry[] = [];
    private seq = 0;
    private active?: Tab;

    constructor(
        readonly context: BrowserContext,
        private readonly changed: () => void,
        private readonly profileDir?: string,
        private readonly storageStatePath?: string,
    ) {
        context.setDefaultTimeout(4000);
        context.setDefaultNavigationTimeout(15000);
        context.on('page', page => this.add(page));
        for (const page of context.pages()) this.add(page);
    }

    private async handleDownload(download: Download) {
        if (!this.profileDir) return;
        try {
            const dir = join(this.profileDir, 'downloads');
            await mkdir(dir, { recursive: true, mode: 0o700 });
            const rawName = basename(download.suggestedFilename() || `download-${Date.now()}`).replace(/[^\w.\-\u4e00-\u9fff]+/g, '_').slice(0, 120);
            const dest = join(dir, `${Date.now()}-${rawName}`);
            await download.saveAs(dest);
            await chmod(dest, 0o600).catch(() => {});
            this.downloads.push({ name: rawName, path: dest, at: Date.now() });
            if (this.downloads.length > 20) this.downloads.shift();
            this.changed();
        } catch {
            // Ignore cancelled/aborted download
        }
    }

    async saveState(): Promise<void> {
        if (!this.storageStatePath) return;
        try {
            await this.context.storageState({ path: this.storageStatePath });
            await chmod(this.storageStatePath, 0o600).catch(() => {});
        } catch {
            // Context may already be closing
        }
    }

    private add(page: Page) {
        if (this.tabs.size >= 12) {
            void page.close().catch(() => {});
            return;
        }
        const tab = { id: `t${++this.seq}`, page, title: '' };
        this.tabs.set(tab.id, tab);
        const update = () => {
            void page.title().then(title => {
                tab.title = title.slice(0, 256);
                this.changed();
            }).catch(() => {});
        };
        page.on('domcontentloaded', update);
        page.on('framenavigated', frame => {
            if (page.mainFrame() !== frame) return;
            if (this.active === tab) this.observer.clear();
            update();
        });
        page.once('close', () => {
            this.tabs.delete(tab.id);
            if (this.active === tab) this.select([...this.tabs.values()].at(-1));
            else this.changed();
        });
        page.on('download', download => void this.handleDownload(download));
        page.on('crash', () => void page.close().catch(() => {}));
        this.select(tab);
        update();
    }

    private select(tab?: Tab) {
        this.observer.clear();
        this.active = tab;
        this.changed();
    }

    get page() { return this.active?.page; }

    state() {
        return {
            activeId: this.active?.id ?? '',
            tabs: [...this.tabs.values()].map(({ id, page, title }) => ({ id, url: page.url(), title })),
            downloads: this.downloads.slice(-5).map(({ name, at }) => ({ name, at })),
        };
    }

    async newPage() {
        if (this.tabs.size >= 12) throw new BrowserIssue('Close an unused tab before opening more.', 'TAB_LIMIT');
        return this.context.newPage();
    }

    async navigate(value: string, fresh = false) {
        const url = browserURL(value);
        const page = fresh || !this.page ? await this.newPage() : this.page;
        const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
        return { httpStatus: response?.status() };
    }

    async switchTab(id: string, close: boolean) {
        const tab = this.tabs.get(id);
        if (!tab) throw new BrowserIssue('Unknown tab. Check the current tab list.', 'NO_TAB');
        if (close) {
            await tab.page.close();
        } else {
            await tab.page.bringToFront();
            this.select(tab);
        }
    }

    async observe() {
        const page = this.page;
        if (!page) throw new BrowserIssue('Open a URL first.', 'NO_TAB');
        const view = await this.observer.snapshot(page);
        if (page !== this.page || page.isClosed()) throw new BrowserIssue('Active tab changed. Observe it again.', 'STALE_REF');
        if (this.active) this.active.title = view.title;
        return view;
    }

    async execute(action: Action, signal: AbortSignal) {
        signal.throwIfAborted();
        const page = this.page;
        const before = this.state();
        if (action.op === 'tabs') return before;
        if (action.op === 'downloads') return { downloads: this.downloads.slice() };
        if (action.op === 'screenshot') {
            if (!page) throw new BrowserIssue('Open a URL first.', 'NO_TAB');
            return { png: (await capturePage(page)).toString('base64') };
        }
        if (action.op === 'snapshot' || action.op === 'read') {
            const view = await this.observe();
            return action.op === 'snapshot' ? view : { url: view.url, title: view.title, text: view.text, truncated: view.truncated };
        }
        let receipt: object = {};
        if (action.op === 'open' || action.op === 'goto') {
            if (action.url) receipt = await this.navigate(action.url, action.op === 'open' && page?.url() !== 'about:blank');
            else await this.newPage();
        } else if (action.op === 'use' || action.op === 'close') {
            await this.switchTab(action.tab ?? before.activeId, action.op === 'close');
        } else {
            if (!page) throw new BrowserIssue('Open a URL first.', 'NO_TAB');
            switch (action.op) {
                case 'back': await page.goBack({ waitUntil: 'domcontentloaded' }); break;
                case 'forward': await page.goForward({ waitUntil: 'domcontentloaded' }); break;
                case 'reload': await page.reload({ waitUntil: 'domcontentloaded' }); break;
                default: receipt = await interact(page, this.observer, action, signal);
            }
        }
        signal.throwIfAborted();
        // A popup may be announced just after Chromium acknowledged the input.
        // Observe once, never replay the input if the destination is still loading.
        await this.page?.waitForLoadState('domcontentloaded', { timeout: 2000 }).catch(() => {});
        const current = this.state();
        const opened = current.tabs.filter(t => !before.tabs.some(prev => prev.id === t.id)).map(t => t.id);
        return { op: action.op, ...receipt, ...current, opened };
    }

    async close() {
        await this.saveState();
        this.observer.clear();
        await this.context.close();
    }
}
