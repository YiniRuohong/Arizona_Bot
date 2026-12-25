export type AgentId = 'claude-code' | 'codex' | 'antigravity' | 'minimax-code' | 'zcode';

export const ALL_AGENT_IDS: readonly AgentId[] = [
    'claude-code',
    'codex',
    'antigravity',
    'minimax-code',
    'zcode',
] as const;

export interface AgentSourceInfo {
    id: AgentId;
    name: string;
    detected: boolean;
    sessionCount: number;
    dataPath: string;
}

export interface ExternalToolCall {
    name: string;
    inputSummary?: string;
    outputSummary?: string;
    isError?: boolean;
}

export interface ExternalTurnItem {
    role: 'user' | 'assistant';
    text: string;
    reasoning?: string;
    toolCalls?: ExternalToolCall[];
    timestamp: string;
}

export interface ExternalSessionSummary {
    agent: AgentId;
    sessionId: string;
    title: string;
    cwd?: string;
    model?: string;
    createdAt: string;
    updatedAt: string;
    messageCount?: number;
    sourcePath: string;
    importedThreadId?: string;
}

export interface ExternalSessionDetail extends ExternalSessionSummary {
    messages: ExternalTurnItem[];
}

export interface AgentSessionAdapter {
    readonly id: AgentId;
    readonly name: string;
    readonly defaultDataPath: string;
    isAvailable(): Promise<boolean>;
    listSessions(): Promise<ExternalSessionSummary[]>;
    readSession(sessionId: string): Promise<ExternalSessionDetail | null>;
}

export interface ImportedFromMetadata {
    agent: AgentId;
    sessionId: string;
    sourcePath: string;
    importedAt: string;
    originalModel?: string;
    cwd?: string;
}
