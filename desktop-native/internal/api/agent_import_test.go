package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAgentImportClient(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/agent-import/sources":
			if r.URL.Query().Get("refresh") != "1" {
				t.Errorf("expected refresh=1, got %q", r.URL.RawQuery)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sources": []map[string]any{
					{"id": "claude-code", "name": "Claude Code", "detected": true, "sessionCount": 3, "dataPath": "/home/.claude/projects"},
				},
			})
		case "/api/agent-import/sessions":
			if r.URL.Query().Get("agent") != "codex" || r.URL.Query().Get("q") != "cache" {
				t.Errorf("unexpected sessions query: %q", r.URL.RawQuery)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sessions": []map[string]any{
					{
						"agent":            "codex",
						"sessionId":        "s-1",
						"title":            "Refactor cache",
						"cwd":              "/repo/app",
						"createdAt":        "2026-12-25T10:00:00Z",
						"updatedAt":        "2026-12-25T11:00:00Z",
						"sourcePath":       "/home/.codex/s-1.jsonl",
						"importedThreadId": "t-9",
					},
				},
			})
		case "/api/agent-import/import":
			var body struct {
				Items []AgentImportItem `json:"items"`
				Mode  string            `json:"mode"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatalf("decode body: %v", err)
			}
			if len(body.Items) != 1 || body.Items[0].Agent != "codex" || body.Items[0].SessionID != "s-1" || body.Mode != "duplicate" {
				t.Errorf("unexpected import payload: %+v", body)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"imported": []map[string]any{
					{"agent": "codex", "sessionId": "s-1", "threadId": "t-new", "title": "Refactor cache", "messageCount": 4, "workspaceId": "ws-1"},
				},
				"skipped": []any{},
				"errors":  []any{},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL)
	ctx := context.Background()

	sources, err := c.AgentImportSources(ctx, true)
	if err != nil {
		t.Fatalf("AgentImportSources: %v", err)
	}
	if len(sources) != 1 || sources[0].ID != "claude-code" || !sources[0].Detected || sources[0].SessionCount != 3 {
		t.Fatalf("unexpected sources: %+v", sources)
	}

	sessions, err := c.AgentImportSessions(ctx, "codex", "cache", 50, false)
	if err != nil {
		t.Fatalf("AgentImportSessions: %v", err)
	}
	if len(sessions) != 1 || sessions[0].SessionID != "s-1" || sessions[0].ImportedThreadID != "t-9" {
		t.Fatalf("unexpected sessions: %+v", sessions)
	}

	res, err := c.AgentImportRun(ctx, []AgentImportItem{{Agent: "codex", SessionID: "s-1"}}, "duplicate")
	if err != nil {
		t.Fatalf("AgentImportRun: %v", err)
	}
	if len(res.Imported) != 1 || res.Imported[0].ThreadID != "t-new" || res.Imported[0].MessageCount != 4 {
		t.Fatalf("unexpected import result: %+v", res)
	}
}
