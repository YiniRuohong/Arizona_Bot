import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createMinimaxCodeAdapter } from './minimax-code';
import { createZCodeAdapter } from './zcode';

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

describe('MiniMax Code adapter', () => {
    it('returns unavailable and empty list when db does not exist', async () => {
        const adapter = createMinimaxCodeAdapter('/nonexistent/minimax/runtime-state.sqlite');
        expect(await adapter.isAvailable()).toBe(false);
        expect(await adapter.listSessions()).toEqual([]);
        expect(await adapter.readSession('any')).toBeNull();
    });

    it('reads non-archived visible sessions and messages read-only', async () => {
        const dir = makeTempDir('alma-minimax-');
        const dbPath = path.join(dir, 'runtime-state.sqlite');
        const db = new Database(dbPath);
        db.exec(`
            CREATE TABLE local_runtime_sessions (
                session_id TEXT PRIMARY KEY,
                title TEXT,
                workspace_dir TEXT,
                project_workspace_dir TEXT,
                archived INTEGER NOT NULL DEFAULT 0,
                visibility TEXT NOT NULL DEFAULT 'visible',
                session_kind TEXT NOT NULL DEFAULT 'conversation',
                created_at_ms INTEGER,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE local_runtime_message_rows (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                msg_id TEXT,
                role TEXT,
                turn_id TEXT,
                created_at_ms INTEGER,
                data_json TEXT NOT NULL
            );
        `);
        db.prepare(
            `INSERT INTO local_runtime_sessions (session_id, title, workspace_dir, project_workspace_dir, archived, visibility, session_kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run('mvs_1', 'Build SVG animation', '/tmp/scratch', '/Users/dev/svg-proj', 0, 'visible', 'conversation', 1766600000000, 1766601000000);
        db.prepare(
            `INSERT INTO local_runtime_sessions (session_id, title, workspace_dir, project_workspace_dir, archived, visibility, session_kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run('mvs_hidden', 'Hidden cron', '/tmp/scratch', '/tmp/scratch', 0, 'hidden', 'cron', 1766600000000, 1766602000000);

        const insMsg = db.prepare(
            `INSERT INTO local_runtime_message_rows (session_id, msg_id, role, turn_id, created_at_ms, data_json)
             VALUES (?, ?, ?, ?, ?, ?)`
        );
        insMsg.run('mvs_1', 'm1', 'user', 't1', 1766600001000, JSON.stringify({ role: 'user', msg_content: 'Create an animated SVG' }));
        insMsg.run('mvs_1', 'm2', 'assistant', 't1', 1766600005000, JSON.stringify({ role: 'assistant', msg_content: 'Here is the animated SVG.', thinking: 'Planning keyframes' }));
        insMsg.run('mvs_1', 'm3', 'assistant', 't1', 1766600006000, '{invalid json');
        db.close();

        const adapter = createMinimaxCodeAdapter(dbPath);
        expect(await adapter.isAvailable()).toBe(true);

        const list = await adapter.listSessions();
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
            agent: 'minimax-code',
            sessionId: 'mvs_1',
            title: 'Build SVG animation',
            cwd: '/Users/dev/svg-proj',
        });

        const detail = await adapter.readSession('mvs_1');
        expect(detail).not.toBeNull();
        expect(detail!.messages).toHaveLength(2);
        expect(detail!.messages[0]).toMatchObject({ role: 'user', text: 'Create an animated SVG' });
        expect(detail!.messages[1]).toMatchObject({ role: 'assistant', text: 'Here is the animated SVG.', reasoning: 'Planning keyframes' });
    });
});

describe('ZCode adapter', () => {
    it('returns unavailable when db does not exist', async () => {
        const adapter = createZCodeAdapter('/nonexistent/zcode/db.sqlite');
        expect(await adapter.isAvailable()).toBe(false);
        expect(await adapter.listSessions()).toEqual([]);
    });

    it('reads non-deleted sessions with messages and parts read-only', async () => {
        const dir = makeTempDir('alma-zcode-');
        const dbPath = path.join(dir, 'db.sqlite');
        const db = new Database(dbPath);
        db.exec(`
            CREATE TABLE session (
                id TEXT PRIMARY KEY,
                title TEXT,
                directory TEXT,
                path TEXT,
                owner_project_path TEXT,
                time_created INTEGER,
                time_updated INTEGER,
                time_deleted INTEGER
            );
            CREATE TABLE message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                time_created INTEGER,
                time_updated INTEGER,
                data TEXT NOT NULL,
                sequence INTEGER
            );
            CREATE TABLE part (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                time_created INTEGER,
                time_updated INTEGER,
                data TEXT NOT NULL,
                sequence INTEGER
            );
        `);

        db.prepare(
            `INSERT INTO session (id, title, directory, path, owner_project_path, time_created, time_updated, time_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run('sess_z1', 'Debug deployment error', '/Users/dev/ops', '/Users/dev/ops', '/Users/dev/ops', 1766600000000, 1766605000000, null);
        db.prepare(
            `INSERT INTO session (id, title, directory, path, owner_project_path, time_created, time_updated, time_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run('sess_deleted', 'Deleted session', '/Users/dev/ops', '/Users/dev/ops', '/Users/dev/ops', 1766600000000, 1766606000000, 1766607000000);

        const insMsg = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)`);
        insMsg.run('zm1', 'sess_z1', 1766600001000, 1766600001000, JSON.stringify({ role: 'user' }), 1);
        insMsg.run('zm2', 'sess_z1', 1766600002000, 1766600004000, JSON.stringify({ role: 'assistant', modelId: 'GLM-5.3-Flash' }), 2);

        const insPart = db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        insPart.run('zp1', 'zm1', 'sess_z1', 1766600001000, 1766600001000, JSON.stringify({ type: 'text', text: 'Why is nginx returning 502?' }), 1);
        insPart.run('zp2', 'zm2', 'sess_z1', 1766600002000, 1766600002000, JSON.stringify({ type: 'reasoning', text: 'Checking upstream port' }), 1);
        insPart.run(
            'zp3',
            'zm2',
            'sess_z1',
            1766600003000,
            1766600003000,
            JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command: 'ss -tlnp' }, output: 'port 3000 closed' } }),
            2
        );
        insPart.run('zp4', 'zm2', 'sess_z1', 1766600004000, 1766600004000, JSON.stringify({ type: 'text', text: 'The upstream Node server on port 3000 is down.' }), 3);
        db.close();

        const adapter = createZCodeAdapter(dbPath);
        expect(await adapter.isAvailable()).toBe(true);

        const list = await adapter.listSessions();
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
            agent: 'zcode',
            sessionId: 'sess_z1',
            title: 'Debug deployment error',
            cwd: '/Users/dev/ops',
        });

        const detail = await adapter.readSession('sess_z1');
        expect(detail).not.toBeNull();
        expect(detail!.model).toBe('GLM-5.3-Flash');
        expect(detail!.messages).toHaveLength(2);
        expect(detail!.messages[0]).toMatchObject({ role: 'user', text: 'Why is nginx returning 502?' });
        expect(detail!.messages[1]).toMatchObject({
            role: 'assistant',
            text: 'The upstream Node server on port 3000 is down.',
            reasoning: 'Checking upstream port',
        });
        expect(detail!.messages[1].toolCalls?.[0]).toMatchObject({
            name: 'bash',
            inputSummary: 'ss -tlnp',
            outputSummary: 'port 3000 closed',
        });
    });
});
