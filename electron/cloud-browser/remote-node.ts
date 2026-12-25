import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { BrowserIssue } from './observe';

const execFileAsync = promisify(execFile);
const SAFE_HOST_RE = /^[A-Za-z0-9._@:-]{1,128}$/;

export interface RemoteNodeConfig {
    host: string;
    jumpHost?: string;
    remotePort?: number;
    localPort?: number;
}

export interface RemoteNodeStatus {
    running: boolean;
    host: string;
    jumpHost: string;
    endpoint: string;
    browser: string;
    error?: string;
}

function validateHost(value: string, label: string): string {
    const trimmed = value.trim();
    if (!trimmed || !SAFE_HOST_RE.test(trimmed) || trimmed.startsWith('-')) {
        throw new BrowserIssue(`Invalid ${label}. Use user@host or hostname.`, 'INVALID_REQUEST');
    }
    return trimmed;
}

function validatePort(value: unknown, fallback: number): number {
    const n = value === undefined || value === '' ? fallback : Number(value);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
        throw new BrowserIssue('Port must be an integer between 1024 and 65535.', 'INVALID_REQUEST');
    }
    return n;
}

// Manages an isolated remote Chromium CDP node over SSH with a local port
// forward. Never invokes a local shell — all arguments are passed as arrays.
export class RemoteCdpNodeManager {
    private tunnel?: ChildProcess;
    private host = '';
    private jumpHost = '';
    private localPort = 19222;
    private browser = '';

    status(): RemoteNodeStatus {
        const alive = !!this.tunnel && this.tunnel.exitCode === null && !this.tunnel.killed;
        return {
            running: alive,
            host: this.host,
            jumpHost: this.jumpHost,
            endpoint: alive ? `http://127.0.0.1:${this.localPort}` : '',
            browser: alive ? this.browser : '',
        };
    }

    async stop(): Promise<RemoteNodeStatus> {
        const proc = this.tunnel;
        this.tunnel = undefined;
        this.browser = '';
        if (proc && proc.exitCode === null && !proc.killed) {
            proc.kill('SIGTERM');
            await new Promise<void>(resolve => {
                const t = setTimeout(() => {
                    try { proc.kill('SIGKILL'); } catch {}
                    resolve();
                }, 1500);
                proc.once('exit', () => { clearTimeout(t); resolve(); });
            });
        }
        return this.status();
    }

    async start(cfg: RemoteNodeConfig): Promise<RemoteNodeStatus> {
        const host = validateHost(cfg.host || '', 'SSH host');
        const jumpHost = cfg.jumpHost?.trim() ? validateHost(cfg.jumpHost, 'SSH jump host') : '';
        const remotePort = validatePort(cfg.remotePort, 9222);
        const localPort = validatePort(cfg.localPort, 19222);

        await this.stop();

        const sshBase = ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes'];
        if (jumpHost) sshBase.push('-J', jumpHost);

        // Start or verify isolated headless Chrome/Chromium on the remote host (bound to 127.0.0.1 only).
        const remoteStartCmd = [
            `curl -sf http://127.0.0.1:${remotePort}/json/version >/dev/null 2>&1 || (`,
            `BIN=$(command -v google-chrome || command -v google-chrome-stable || command -v chromium || command -v chromium-browser);`,
            `test -n "$BIN" && mkdir -p /tmp/alma-cdp-node && chmod 700 /tmp/alma-cdp-node &&`,
            `setsid "$BIN" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --remote-debugging-address=127.0.0.1 --remote-debugging-port=${remotePort} --user-data-dir=/tmp/alma-cdp-node about:blank >/tmp/alma-cdp-node.log 2>&1 </dev/null &`,
            `sleep 1.5 && curl -sf http://127.0.0.1:${remotePort}/json/version >/dev/null 2>&1)`,
        ].join(' ');

        try {
            await execFileAsync('ssh', [...sshBase, host, remoteStartCmd], { timeout: 18000 });
        } catch {
            throw new BrowserIssue('Could not start remote Chromium over SSH. Check SSH access and that Chrome/Chromium is installed.', 'CDP_UNAVAILABLE');
        }

        const tunnelArgs = [
            '-N',
            '-o', 'ExitOnForwardFailure=yes',
            '-o', 'ServerAliveInterval=30',
            '-o', 'BatchMode=yes',
            '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        ];
        if (jumpHost) tunnelArgs.push('-J', jumpHost);
        tunnelArgs.push(host);

        const proc = spawn('ssh', tunnelArgs, { stdio: 'ignore' });
        this.tunnel = proc;
        this.host = host;
        this.jumpHost = jumpHost;
        this.localPort = localPort;

        proc.once('exit', () => {
            if (this.tunnel === proc) {
                this.tunnel = undefined;
                this.browser = '';
            }
        });

        // Probe local forwarded port until Chrome CDP answers.
        const endpoint = `http://127.0.0.1:${localPort}`;
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
            if (proc.exitCode !== null) break;
            try {
                const resp = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1500) });
                if (resp.ok) {
                    const info = (await resp.json()) as { Browser?: string };
                    this.browser = info.Browser || 'Chromium';
                    return this.status();
                }
            } catch {
                // Retry until tunnel binds
            }
            await new Promise(r => setTimeout(r, 250));
        }

        await this.stop();
        throw new BrowserIssue('SSH tunnel opened but remote CDP port did not respond.', 'CDP_UNAVAILABLE');
    }
}
