package api

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
)

type AgentImportSource struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Detected     bool   `json:"detected"`
	SessionCount int    `json:"sessionCount"`
	DataPath     string `json:"dataPath"`
}

type AgentImportSession struct {
	Agent            string `json:"agent"`
	SessionID        string `json:"sessionId"`
	Title            string `json:"title"`
	CWD              string `json:"cwd,omitempty"`
	Model            string `json:"model,omitempty"`
	CreatedAt        string `json:"createdAt"`
	UpdatedAt        string `json:"updatedAt"`
	MessageCount     int    `json:"messageCount,omitempty"`
	SourcePath       string `json:"sourcePath"`
	ImportedThreadID string `json:"importedThreadId,omitempty"`
}

type AgentImportItem struct {
	Agent     string `json:"agent"`
	SessionID string `json:"sessionId"`
}

type AgentImportImportedItem struct {
	Agent        string `json:"agent"`
	SessionID    string `json:"sessionId"`
	ThreadID     string `json:"threadId"`
	Title        string `json:"title"`
	MessageCount int    `json:"messageCount"`
	WorkspaceID  string `json:"workspaceId"`
}

type AgentImportSkippedItem struct {
	Agent            string `json:"agent"`
	SessionID        string `json:"sessionId"`
	ExistingThreadID string `json:"existingThreadId"`
}

type AgentImportErrorItem struct {
	Agent     string `json:"agent"`
	SessionID string `json:"sessionId"`
	Error     string `json:"error"`
}

type AgentImportResult struct {
	Imported []AgentImportImportedItem `json:"imported"`
	Skipped  []AgentImportSkippedItem  `json:"skipped"`
	Errors   []AgentImportErrorItem    `json:"errors"`
}

func (c *Client) AgentImportSources(ctx context.Context, refresh bool) ([]AgentImportSource, error) {
	path := "/api/agent-import/sources"
	if refresh {
		path += "?refresh=1"
	}
	var resp struct {
		Sources []AgentImportSource `json:"sources"`
	}
	if err := c.do(ctx, http.MethodGet, path, nil, &resp); err != nil {
		return nil, err
	}
	return resp.Sources, nil
}

func (c *Client) AgentImportSessions(ctx context.Context, agent, query string, limit int, refresh bool) ([]AgentImportSession, error) {
	q := url.Values{}
	if agent != "" && agent != "all" {
		q.Set("agent", agent)
	}
	if query != "" {
		q.Set("q", query)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if refresh {
		q.Set("refresh", "1")
	}
	path := "/api/agent-import/sessions"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	var resp struct {
		Sessions []AgentImportSession `json:"sessions"`
	}
	if err := c.do(ctx, http.MethodGet, path, nil, &resp); err != nil {
		return nil, err
	}
	return resp.Sessions, nil
}

func (c *Client) AgentImportRun(ctx context.Context, items []AgentImportItem, mode string) (*AgentImportResult, error) {
	if mode == "" {
		mode = "duplicate"
	}
	body := map[string]any{
		"items": items,
		"mode":  mode,
	}
	var out AgentImportResult
	if err := c.do(ctx, http.MethodPost, "/api/agent-import/import", body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
