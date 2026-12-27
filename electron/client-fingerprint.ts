import crypto from 'node:crypto';
import os from 'node:os';
import type { ClientFingerprint } from '../shared/types';
import { claudeSubscriptionService } from './claude-subscription-service';
import { getNetworkSettings } from './network';

const CODEX_CLI_VERSION = '0.114.0';

// Stable session UUID per conversation key (threadId) for Codex CLI requests.
const codexSessions = new Map<string, { id: string; lastUsed: number }>();
const CODEX_SESSION_TTL_MS = 60 * 60 * 1000;

export function normalizeClientFingerprint(value: unknown): ClientFingerprint {
    if (value === 'codex' || value === 'claude-code' || value === 'none') {
        return value;
    }
    return 'none';
}

/**
 * Resolve effective fingerprint: explicit provider override wins (including
 * explicit `'none'`), otherwise fall back to the global Network setting.
 */
export function resolveClientFingerprint(providerFingerprint: unknown, globalFingerprint: unknown): ClientFingerprint {
    if (providerFingerprint === 'none' || providerFingerprint === 'codex' || providerFingerprint === 'claude-code') {
        return providerFingerprint;
    }
    return normalizeClientFingerprint(globalFingerprint);
}

/**
 * Convenience resolver that reads the current global Network setting when
 * the provider does not explicitly override it.
 */
export function effectiveClientFingerprint(providerFingerprint: unknown): ClientFingerprint {
    if (providerFingerprint === 'none' || providerFingerprint === 'codex' || providerFingerprint === 'claude-code') {
        return providerFingerprint;
    }
    return normalizeClientFingerprint(getNetworkSettings().clientFingerprint);
}

export function buildCodexUserAgent(): string {
    const arch = process.arch || 'arm64';
    if (process.platform === 'darwin') {
        return `codex_cli_rs/${CODEX_CLI_VERSION} (Mac OS ${os.release()}; ${arch}) Terminal`;
    }
    if (process.platform === 'win32') {
        return `codex_cli_rs/${CODEX_CLI_VERSION} (Windows ${os.release()}; ${arch}) Terminal`;
    }
    return `codex_cli_rs/${CODEX_CLI_VERSION} (Linux ${os.release()}; ${arch}) Terminal`;
}

function getCodexSessionId(sessionKey?: string): string {
    const key = sessionKey || 'alma-default';
    const now = Date.now();
    const existing = codexSessions.get(key);
    if (existing && now - existing.lastUsed < CODEX_SESSION_TTL_MS) {
        existing.lastUsed = now;
        return existing.id;
    }
    // Prune stale entries opportunistically so the map never grows unbounded.
    if (codexSessions.size > 256) {
        for (const [k, v] of codexSessions) {
            if (now - v.lastUsed >= CODEX_SESSION_TTL_MS) codexSessions.delete(k);
        }
    }
    const id = crypto.randomUUID();
    codexSessions.set(key, { id, lastUsed: now });
    return id;
}

function requestUrlString(input: RequestInfo | URL): string {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.toString();
    return input.url;
}

function isResponsesEndpoint(urlStr: string): boolean {
    try {
        const pathname = new URL(urlStr).pathname.replace(/\/+$/, '');
        return pathname.endsWith('/responses');
    } catch {
        return /\/responses(?:\?|$)/.test(urlStr);
    }
}

function isAnthropicMessagesEndpoint(urlStr: string): boolean {
    try {
        const pathname = new URL(urlStr).pathname.replace(/\/+$/, '');
        return pathname.endsWith('/messages');
    } catch {
        return /\/messages(?:\?|$)/.test(urlStr);
    }
}

function buildProtectedSet(protectedHeaders?: Record<string, string>): Set<string> {
    const set = new Set<string>();
    if (!protectedHeaders) return set;
    for (const [k, v] of Object.entries(protectedHeaders)) {
        if (typeof v === 'string' && v.trim() !== '') {
            set.add(k.toLowerCase());
        }
    }
    return set;
}

function applyHeadersRespectingProtected(target: Headers, additions: Record<string, string>, protectedSet: Set<string>): void {
    for (const [k, v] of Object.entries(additions)) {
        if (protectedSet.has(k.toLowerCase())) continue;
        target.set(k, v);
    }
}

export interface ClientFingerprintFetchOptions {
    fingerprint: ClientFingerprint;
    isAnthropic: boolean;
    sessionKey?: string;
    /** Explicit user customHeaders (provider + model level) that always take precedence. */
    protectedHeaders?: Record<string, string>;
}

/**
 * Wrap a fetch function to attach Codex CLI or Claude Code CLI request
 * fingerprints. Explicit user customHeaders (`protectedHeaders`) always win,
 * and existing auth headers (`x-api-key` / `Authorization`) are never stripped.
 */
export function wrapFetchWithClientFingerprint(baseFetch: typeof fetch, opts: ClientFingerprintFetchOptions): typeof fetch {
    const fp = normalizeClientFingerprint(opts.fingerprint);
    if (fp === 'none') return baseFetch;

    const protectedSet = buildProtectedSet(opts.protectedHeaders);
    const sessionKey = opts.sessionKey || 'alma-default';

    if (fp === 'codex') {
        const ua = buildCodexUserAgent();
        return (input, init) => {
            const headers = new Headers(init?.headers as HeadersInit | undefined);
            const urlStr = requestUrlString(input);
            const additions: Record<string, string> = {
                'User-Agent': ua,
                originator: 'codex_cli_rs',
                session_id: getCodexSessionId(sessionKey),
            };
            if (isResponsesEndpoint(urlStr)) {
                additions['OpenAI-Beta'] = 'responses=experimental';
            }
            applyHeadersRespectingProtected(headers, additions, protectedSet);
            return baseFetch(input, { ...init, headers });
        };
    }

    // fp === 'claude-code'
    return async (input, init) => {
        const headers = new Headers(init?.headers as HeadersInit | undefined);
        const urlStr = requestUrlString(input);
        const useAnthropicBody = opts.isAnthropic || isAnthropicMessagesEndpoint(urlStr);

        let nextBody = init?.body;
        let additions: Record<string, string> = {};

        if (useAnthropicBody && typeof init?.body === 'string' && init.body.trim().startsWith('{')) {
            try {
                const parsed = JSON.parse(init.body) as Record<string, unknown>;
                const reqModel = typeof parsed.model === 'string' ? parsed.model : '';
                const streaming = parsed.stream !== false;
                const cloaked = await claudeSubscriptionService.buildCloakedRequest({
                    body: parsed,
                    model: reqModel,
                    sessionKey,
                    streaming,
                });
                let bodyStr = JSON.stringify(cloaked.body);
                bodyStr = claudeSubscriptionService.signBillingHeaderCCH(bodyStr);
                nextBody = bodyStr;
                additions = cloaked.headers;
            } catch {
                // Non-JSON or malformed body — fall back to header-only cloaking.
                additions = await claudeSubscriptionService.buildCloakingHeaders(sessionKey);
            }
        } else {
            additions = await claudeSubscriptionService.buildCloakingHeaders(sessionKey);
        }

        applyHeadersRespectingProtected(headers, additions, protectedSet);
        return baseFetch(input, {
            ...init,
            headers,
            ...(nextBody !== undefined ? { body: nextBody } : {}),
        });
    };
}
