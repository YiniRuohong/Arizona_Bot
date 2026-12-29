import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export type Inventory = Record<string, string>;
export const excluded = new Set(['.git', '.alma', '.alma-snapshots', 'node_modules', '.venv', '__pycache__', '.cache']);
export function digest(data: unknown): string {
    return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

function target(root: string, name: string): string {
    let file = root;
    for (const part of name.split('/')) {
        if (!part || part === '..' || part === '.' || /[\\:\0]/.test(part) || excluded.has(part.toLowerCase())) throw new Error('Protected path: ' + name);
        file = path.join(file, part);
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Symlink in output: ' + name);
    }
    return file;
}

export function inventory(root: string, writes: string[] = ['.']): Inventory {
    const result: Inventory = Object.create(null);
    function visit(name: string) {
        const file = name ? target(root, name) : root;
        const st = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!st) return;
        if (st.isDirectory()) {
            for (const part of fs.readdirSync(file).sort()) {
                if (!excluded.has(part.toLowerCase())) visit(name ? name + '/' + part : part);
            }
            return;
        }
        if (!st.isFile()) throw new Error('Unsupported output: ' + name);
        const h = createHash('sha256').update(String(st.mode & 0o777));
        const fd = fs.openSync(file, 'r');
        try {
            const buffer = Buffer.allocUnsafe(65536);
            for (let n = fs.readSync(fd, buffer); n; n = fs.readSync(fd, buffer)) h.update(buffer.subarray(0, n));
            result[name] = h.digest('hex');
        } finally {
            fs.closeSync(fd);
        }
    }
    for (const rel of writes) visit(rel === '.' ? '' : rel);
    return result;
}

export function trialDir(registry: string, attempt: string) {
    if (!/^[a-f0-9-]{36}$/.test(attempt)) throw new Error('Invalid trial id');
    return path.join(registry, 'trials', attempt);
}

export async function prepare(root: string, dir: string, writes: string[]) {
    const base = path.join(dir, 'base');
    if (dir.startsWith(fs.realpathSync(root) + path.sep)) throw new Error('Epic profile inside source workspace');
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const before = inventory(root, writes);
    await fs.promises.cp(root, base, {
        recursive: true,
        mode: fs.constants.COPYFILE_FICLONE,
        filter: async file => file === root || (!excluded.has(path.basename(file).toLowerCase()) && !(await fs.promises.lstat(file)).isSymbolicLink()),
    });
    if (digest(before) !== digest(inventory(base, writes))) throw new Error('Workspace changed during capture');
    for (const label of ['A', 'B']) await fs.promises.cp(base, path.join(dir, label), { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    return before;
}

export function inspect(dir: string, writes: string[]) {
    const baseline = inventory(path.join(dir, 'base'));
    return ['A', 'B'].map(label => {
        const folder = path.join(dir, label);
        const files = inventory(folder);
        const changed = [...new Set([...Object.keys(baseline), ...Object.keys(files)])].filter(name => baseline[name] !== files[name]);
        const outside = changed.find(name => !writes.some(w => name === w || name.startsWith(w + '/')));
        if (outside) throw new Error('Undeclared write: ' + outside);
        return { label, changed, hash: digest(inventory(folder, writes)) };
    });
}

function replace(from: string, root: string, name: string) {
    const source = target(from, name);
    const dest = target(root, name);
    if (!fs.existsSync(source)) return fs.rmSync(dest, { force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.epic-' + randomUUID();
    try {
        fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(tmp, fs.statSync(source).mode & 0o777);
        fs.renameSync(tmp, dest);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}

export function promote(root: string, dir: string, writes: string[], winner: string, before: Inventory, expected: string) {
    if (winner !== 'A' && winner !== 'B') throw new Error('Invalid winner');
    const base = path.join(dir, 'base');
    const source = path.join(dir, winner);
    const after = inventory(source, writes);
    if (digest(after) !== expected || digest(before) !== digest(inventory(base, writes))) throw new Error('Stale candidate receipt');
    if (digest(before) !== digest(inventory(root, writes))) throw new Error('Owner files changed during trial');
    const applied: string[] = [];
    try {
        for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (before[name] === after[name]) continue;
            if (inventory(root, [name])[name] !== before[name]) throw new Error('Concurrent edit: ' + name);
            replace(source, root, name);
            applied.push(name);
        }
        if (digest(inventory(root, writes)) !== expected) throw new Error('Integrated result changed');
    } catch (error) {
        for (const name of applied.reverse()) if (inventory(root, [name])[name] === after[name]) replace(base, root, name);
        throw error;
    }
}
