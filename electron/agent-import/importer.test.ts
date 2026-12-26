import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importAgentSessions, isSafeProjectWorkspacePath, type ImporterDeps } from './importer';
import { AgentImportRegistry } from './registry';
import { isLoopbackAddress, registerAgentImportRoutes } from './routes';
import type { AgentSessionAdapter, ExternalSessionDetail, ExternalSessionSummary } from './types';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe('isSafeProjectWorkspacePath', () => {
    it('rejects missing paths, files, root, home, temp dirs, and internal agent scratch dirs', () => {
        const home = makeTempDir('alma-home-');
        const proj = path.join(home, 'projects', 'demo');
        fs.mkdirSync(proj, { recursive: true });
        const file = path.join(proj, 'index.ts');
        fs.writeFileSync(file, 'export {};');
        const scratch = path.join(home, '.minimax', 'sessions', 'mvs_1', 'workspace');
        fs.mkdirSync(scratch, { recursive: true });

        expect(isSafeProjectWorkspacePath(undefined, home)).toBeNull();
        expect(isSafeProjectWorkspacePath('/nonexistent/path/xyz', home)).toBeNull();
        expect(isSafeProjectWorkspacePath(file, home)).toBeNull();
        expect(isSafeProjectWorkspacePath('/', home)).toBeNull();
        expect(isSafeProjectWorkspacePath(home, home)).toBeNull();
        expect(isSafeProjectWorkspacePath(os.tmpdir(), home)).toBeNull();
        expect(isSafeProjectWorkspacePath(path.join(os.tmpdir(), 'sub'), home)).toBeNull();
        expect(isSafeProjectWorkspacePath(scratch, home)).toBeNull();
        expect(isSafeProjectWorkspacePath(proj, home)).toBe(fs.realpathSync(proj));

        // Symlink pointing to $HOME must be rejected
        const sneakyLink = path.join(home, 'projects', 'link-to-home');
        fs.symlinkSync(home, sneakyLink);
        expect(isSafeProjectWorkspacePath(sneakyLink, home)).toBeNull();
    });
});

describe('importAgentSessions', () => {
    function makeDeps(detail: ExternalSessionDetail, opts?: {
        existingWorkspaces?: Array<{ id: string; path: string; archivedAt?: string | null; isTemporary?: boolean | null; showInList?: boolean | null }>;
        importedMap?: Map<string, string>;
        homeDir?: string;
    }) {
        const adapter: AgentSessionAdapter = {
            id: detail.agent,
            name: 'Claude Code',
            defaultDataPath: '/mock',
            isAvailable: async () => true,
            listSessions: async (): Promise<ExternalSessionSummary[]> => [detail],
            readSession: async id => (id === detail.sessionId ? detail : null),
        };
        const registry = new AgentImportRegistry([adapter]);
        const createdThreads: Array<Record<string, unknown>> = [];
        const createdWorkspaces: Array<{ id: string; path: string; name: string }> = [];
        const shownWorkspaces: string[] = [];
        const broadcasts: Array<{ event: string; payload: unknown }> = [];

        const deps: ImporterDeps = {
            registry,
            homeDir: opts?.homeDir,
            getImportedMap: () => opts?.importedMap ?? new Map(),
            resolveDefaultModel: async () => 'openai:gpt-5',
            findWorkspaceByPath: p =>
                opts?.existingWorkspaces?.find(w => {
                    const norm = (x: string) => {
                        try {
                            return fs.realpathSync(x);
                        } catch {
                            return path.resolve(x);
                        }
                    };
                    return norm(w.path) === norm(p);
                }),
            createWorkspace: data => {
                const ws = { id: `ws-${createdWorkspaces.length + 1}`, path: data.path, name: data.name };
                createdWorkspaces.push(ws);
                return ws;
            },
            ensureWorkspaceVisible: id => {
                shownWorkspaces.push(id);
                const found = opts?.existingWorkspaces?.find(w => w.id === id);
                return found ? { ...found, showInList: true } : undefined;
            },
            persistImportedThread: input => {
                const id = `thread-${createdThreads.length + 1}`;
                const record = { id, ...input };
                createdThreads.push(record);
                return { id, title: input.title, workspaceId: input.workspaceId, model: input.model, metadata: input.metadata };
            },
            broadcast: (event, payload) => {
                broadcasts.push({ event, payload });
            },
        };

        return { deps, createdThreads, createdWorkspaces, shownWorkspaces, broadcasts };
    }

    it('creates workspace, persists normalized thread atomically with default model/tools/skills, and broadcasts events', async () => {
        const home = makeTempDir('alma-home-');
        const proj = path.join(home, 'work', 'repo-a');
        fs.mkdirSync(proj, { recursive: true });

        const detail: ExternalSessionDetail = {
            agent: 'claude-code',
            sessionId: 'sess-1',
            title: 'Implement cache',
            cwd: proj,
            model: 'claude-opus-4-6',
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:05:00.000Z',
            sourcePath: '/mock/sess-1.jsonl',
            messages: [
                { role: 'user', text: 'Implement LRU cache', timestamp: '2026-12-25T10:00:00.000Z' },
                { role: 'assistant', text: 'Done.', timestamp: '2026-12-25T10:01:00.000Z' },
            ],
        };

        const { deps, createdThreads, createdWorkspaces, broadcasts } = makeDeps(detail, { homeDir: home });
        const result = await importAgentSessions(deps, [{ agent: 'claude-code', sessionId: 'sess-1' }]);

        expect(result.errors).toEqual([]);
        expect(result.skipped).toEqual([]);
        expect(result.imported).toHaveLength(1);
        expect(result.imported[0]).toMatchObject({
            agent: 'claude-code',
            sessionId: 'sess-1',
            threadId: 'thread-1',
            messageCount: 2,
            workspaceId: 'ws-1',
        });
        expect(createdWorkspaces).toHaveLength(1);
        expect(createdThreads[0]).toMatchObject({
            model: 'openai:gpt-5',
            tools: '__auto__',
            skillIds: '__auto_skill__',
        });
        expect(broadcasts.map(b => b.event)).toEqual(['workspace_created', 'thread_created']);
    });

    it('leaves workspaceId null when matching workspace is archived', async () => {
        const home = makeTempDir('alma-home-');
        const proj = path.join(home, 'work', 'archived-repo');
        fs.mkdirSync(proj, { recursive: true });

        const detail: ExternalSessionDetail = {
            agent: 'claude-code',
            sessionId: 'sess-arch',
            title: 'Old work',
            cwd: proj,
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:05:00.000Z',
            sourcePath: '/mock/sess-arch.jsonl',
            messages: [{ role: 'user', text: 'Hello', timestamp: '2026-12-25T10:00:00.000Z' }],
        };

        const { deps, createdWorkspaces } = makeDeps(detail, {
            homeDir: home,
            existingWorkspaces: [{ id: 'ws-archived', path: proj, archivedAt: '2026-12-01T00:00:00Z' }],
        });
        const result = await importAgentSessions(deps, [{ agent: 'claude-code', sessionId: 'sess-arch' }]);

        expect(result.imported[0].workspaceId).toBeNull();
        expect(createdWorkspaces).toHaveLength(0);
    });

    it('unhides matching active workspace when showInList is false so imported workspace appears in sidebar', async () => {
        const home = makeTempDir('alma-home-');
        const proj = path.join(home, 'work', 'hidden-repo');
        fs.mkdirSync(proj, { recursive: true });
        const realProj = fs.realpathSync(proj);

        const detail: ExternalSessionDetail = {
            agent: 'claude-code',
            sessionId: 'sess-vis',
            title: 'Visible work',
            cwd: realProj,
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:05:00.000Z',
            sourcePath: '/mock/sess-vis.jsonl',
            messages: [{ role: 'user', text: 'Hello', timestamp: '2026-12-25T10:00:00.000Z' }],
        };

        const { deps, shownWorkspaces, broadcasts } = makeDeps(detail, {
            homeDir: home,
            existingWorkspaces: [{ id: 'ws-hidden', path: realProj, showInList: false }],
        });
        const result = await importAgentSessions(deps, [{ agent: 'claude-code', sessionId: 'sess-vis' }]);

        expect(result.imported[0].workspaceId).toBe('ws-hidden');
        expect(shownWorkspaces).toEqual(['ws-hidden']);
        expect(broadcasts.map(b => b.event)).toEqual(['workspace_updated', 'thread_created']);
    });

    it('skips already-imported sessions in skip mode and duplicates in default mode', async () => {
        const detail: ExternalSessionDetail = {
            agent: 'codex',
            sessionId: 'x-1',
            title: 'Already imported',
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:05:00.000Z',
            sourcePath: '/mock/x-1.jsonl',
            messages: [{ role: 'user', text: 'Hi', timestamp: '2026-12-25T10:00:00.000Z' }],
        };
        const importedMap = new Map([[AgentImportRegistry.importKey('codex', 'x-1'), 'existing-thread-1']]);

        const { deps: skipDeps } = makeDeps(detail, { importedMap });
        const skipped = await importAgentSessions(skipDeps, [{ agent: 'codex', sessionId: 'x-1' }], 'skip');
        expect(skipped.imported).toHaveLength(0);
        expect(skipped.skipped).toEqual([{ agent: 'codex', sessionId: 'x-1', existingThreadId: 'existing-thread-1' }]);

        const { deps: dupDeps } = makeDeps(detail, { importedMap });
        const dup = await importAgentSessions(dupDeps, [{ agent: 'codex', sessionId: 'x-1' }], 'duplicate');
        expect(dup.imported).toHaveLength(1);
        expect(dup.skipped).toHaveLength(0);
    });
});

describe('loopback guard and routes', () => {
    it('recognizes loopback addresses and rejects LAN addresses', () => {
        expect(isLoopbackAddress('127.0.0.1')).toBe(true);
        expect(isLoopbackAddress('::1')).toBe(true);
        expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
        expect(isLoopbackAddress('192.168.1.50')).toBe(false);
        expect(isLoopbackAddress('::ffff:10.0.0.5')).toBe(false);
        expect(isLoopbackAddress(undefined)).toBe(false);
    });

    it('serves loopback requests and returns 403 for non-loopback requests', async () => {
        const app = express();
        app.use(express.json());
        const registry = new AgentImportRegistry([]);
        let fakeRemoteAddr = '192.168.1.25';
        app.use((req, _res, next) => {
            Object.defineProperty(req.socket, 'remoteAddress', { value: fakeRemoteAddr, configurable: true });
            next();
        });
        registerAgentImportRoutes(app, {
            registry,
            getImportedMap: () => new Map(),
            resolveDefaultModel: async () => null,
            findWorkspaceByPath: () => undefined,
            createWorkspace: vi.fn(),
            persistImportedThread: vi.fn(),
            broadcast: vi.fn(),
        });

        const server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;

        try {
            const denied = await fetch(`http://127.0.0.1:${port}/api/agent-import/sources`);
            expect(denied.status).toBe(403);

            fakeRemoteAddr = '127.0.0.1';
            const viaRelay = await fetch(`http://127.0.0.1:${port}/api/agent-import/sources`, {
                headers: { 'x-alma-phone-proof': 'relay-token' },
            });
            expect(viaRelay.status).toBe(403);

            const ok = await fetch(`http://127.0.0.1:${port}/api/agent-import/sources`);
            expect(ok.status).toBe(200);
            const body = (await ok.json()) as { sources: unknown[] };
            expect(Array.isArray(body.sources)).toBe(true);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
