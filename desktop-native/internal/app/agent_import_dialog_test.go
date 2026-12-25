package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
)

func TestAgentImportDialogFlow(t *testing.T) {
	var mu sync.Mutex
	var importedPayload []api.AgentImportItem

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/agent-import/sources":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sources": []map[string]any{
					{"id": "claude-code", "name": "Claude Code", "detected": true, "sessionCount": 1, "dataPath": "/home/.claude/projects"},
					{"id": "codex", "name": "Codex", "detected": true, "sessionCount": 1, "dataPath": "/home/.codex/sessions"},
					{"id": "zcode", "name": "ZCode", "detected": false, "sessionCount": 0, "dataPath": "/home/.zcode/cli/db/db.sqlite"},
				},
			})
		case "/api/agent-import/sessions":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sessions": []map[string]any{
					{
						"agent":      "claude-code",
						"sessionId":  "c-1",
						"title":      "Fix auth token refresh",
						"cwd":        "/Users/dev/app",
						"createdAt":  "2026-12-25T09:00:00Z",
						"updatedAt":  "2026-12-25T10:00:00Z",
						"sourcePath": "/home/.claude/projects/c-1.jsonl",
					},
					{
						"agent":            "codex",
						"sessionId":        "x-1",
						"title":            "Already imported session",
						"cwd":              "/Users/dev/other",
						"createdAt":        "2026-12-25T08:00:00Z",
						"updatedAt":        "2026-12-25T09:00:00Z",
						"sourcePath":       "/home/.codex/x-1.jsonl",
						"importedThreadId": "t1",
					},
				},
			})
		case "/api/agent-import/import":
			var body struct {
				Items []api.AgentImportItem `json:"items"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			importedPayload = append([]api.AgentImportItem(nil), body.Items...)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"imported": []map[string]any{
					{
						"agent":        "claude-code",
						"sessionId":    "c-1",
						"threadId":     "t-imported-1",
						"title":        "Fix auth token refresh",
						"messageCount": 4,
						"workspaceId":  "ws-1",
					},
				},
				"skipped": []any{},
				"errors":  []any{},
			})
		case "/api/threads":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"id": "t1", "title": "Hello", "createdAt": "2026-12-25T08:00:00Z", "updatedAt": "2026-12-25T08:00:00Z"},
				{"id": "t-imported-1", "title": "Fix auth token refresh", "createdAt": "2026-12-25T09:00:00Z", "updatedAt": "2026-12-25T10:00:00Z"},
			})
		case "/api/threads/t-imported-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":        "t-imported-1",
				"title":     "Fix auth token refresh",
				"createdAt": "2026-12-25T09:00:00Z",
				"updatedAt": "2026-12-25T10:00:00Z",
				"messages":  []any{},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	a, _ := liveApp()
	a.client = api.NewClient(srv.URL)
	a.current = "t1"

	tt := ui.NewTester(a.View, 1100, 760)
	tt.SetScale(2)
	frames := func() {
		for i := 0; i < 15; i++ {
			tt.Advance(16 * time.Millisecond)
			tt.Frame()
		}
	}

	// Open the dialog and wait for async load.
	a.openAgentImportDialog(false)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		frames()
		if tt.HasText("Fix auth token refresh") && tt.HasText("Already imported session") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !tt.HasText("Fix auth token refresh") {
		t.Fatalf("expected session title in dialog")
	}
	if !tt.HasText("Imported") {
		t.Fatalf("expected Imported badge for already-imported session")
	}

	// Filter by agent tab.
	a.agentImport.agentFilter = "codex"
	frames()
	if tt.HasText("Fix auth token refresh") {
		t.Fatalf("expected claude-code session filtered out when agentFilter=codex")
	}
	if !tt.HasText("Already imported session") {
		t.Fatalf("expected codex session visible when agentFilter=codex")
	}

	// Reset filter, select first session, and trigger import.
	a.agentImport.agentFilter = "all"
	a.agentImport.selected[agentImportKey("claude-code", "c-1")] = true
	a.agentImportRun()

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		frames()
		if !a.agentImport.open && a.current == "t-imported-1" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	mu.Lock()
	gotItems := importedPayload
	mu.Unlock()
	if len(gotItems) != 1 || gotItems[0].Agent != "claude-code" || gotItems[0].SessionID != "c-1" {
		t.Fatalf("unexpected import payload: %+v", gotItems)
	}
	if a.agentImport.open {
		t.Fatalf("expected dialog to close after import")
	}
	if a.current != "t-imported-1" {
		t.Fatalf("expected navigation to imported thread t-imported-1, got %q", a.current)
	}
}

func TestAgentImportGating(t *testing.T) {
	a, _ := liveApp()
	if !a.agentImportAvailable() {
		t.Fatalf("expected local desktop app to allow agent import")
	}
	a.client = api.NewClient("http://127.0.0.1:23001")
	a.client.Remote = true
	if a.agentImportAvailable() {
		t.Fatalf("expected remote client to hide agent import")
	}
}
