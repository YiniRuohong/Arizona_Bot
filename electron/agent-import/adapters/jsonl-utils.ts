import fs from 'node:fs';
import readline from 'node:readline';

export const HEAD_SCAN_BYTES = 32 * 1024;

export function readHeadLines(filePath: string, maxBytes: number = HEAD_SCAN_BYTES): string[] {
    let fd: number | null = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        if (bytesRead <= 0) return [];
        const text = buf.subarray(0, bytesRead).toString('utf8');
        return text.split('\n');
    } catch {
        return [];
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {}
        }
    }
}

export async function forEachLine(filePath: string, onLine: (line: string) => void): Promise<void> {
    if (!fs.existsSync(filePath)) return;
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
        for await (const line of rl) {
            onLine(line);
        }
    } finally {
        rl.close();
        stream.destroy();
    }
}

export function safeJsonParse<T = Record<string, unknown>>(line: string): T | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed) as T;
    } catch {
        return null;
    }
}

export function deriveTitle(raw: string | undefined, fallback: string): string {
    const cleaned = (raw ?? '')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(l => l.trim())
        .find(Boolean);
    if (!cleaned) return fallback;
    return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned;
}

export function summarizeToolInput(input: unknown): string | undefined {
    if (input == null) return undefined;
    if (typeof input === 'string') return input.trim() || undefined;
    if (typeof input === 'object') {
        const obj = input as Record<string, unknown>;
        for (const key of ['CommandLine', 'command', 'cmd', 'file_path', 'path', 'Path', 'TargetFile', 'query', 'url', 'pattern']) {
            const val = obj[key];
            if (typeof val === 'string' && val.trim()) {
                return val.trim();
            }
        }
        try {
            const s = JSON.stringify(obj);
            return s === '{}' ? undefined : s;
        } catch {
            return undefined;
        }
    }
    return String(input);
}

export function extractTextContent(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts: string[] = [];
    for (const block of content) {
        if (typeof block === 'string') {
            parts.push(block);
        } else if (block && typeof block === 'object') {
            const b = block as Record<string, unknown>;
            if ((b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') && typeof b.text === 'string') {
                parts.push(b.text);
            }
        }
    }
    return parts.join('\n').trim();
}
