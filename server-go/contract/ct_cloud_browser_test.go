//go:build contract

package contract

import (
	"testing"
	"time"
)

// Dial first so a lazy server has to route the socket even before any HTTP
// command wakes Node. A passive viewer must never launch Chromium.
func TestCtCloudBrowser(t *testing.T) {
	thread := uniq("ct-cloud")
	// route: WS /ws/cloud-browser
	w := wsDial(t, "/ws/cloud-browser?thread="+thread)
	status := w.waitFor(0, 15*time.Second, "cloud browser status", isType("status"))
	if status["running"] != false || status["bound"] != false || status["manual"] != false {
		t.Fatal("watching a fresh thread should be passive")
	}

	// route: POST /api/cloud-browser/call
	c := newClient(t)
	c.hdr.Set("X-Alma-Thread-Id", thread)
	const path = "/api/cloud-browser/call"
	state := c.post(path, map[string]any{"op": "status"}).Want(200)
	if state.Header.Get("Cache-Control") != "no-store" || state.Obj()["running"] != false {
		t.Fatal("expected an uncached idle session")
	}
	invalid := c.post(path, map[string]any{"op": "task", "goal": " "}).Want(400)
	if invalid.Obj()["code"] != "INVALID_REQUEST" {
		t.Fatal("invalid goal must be rejected before launch")
	}
	read := c.post(path, map[string]any{"op": "read"}).Want(409)
	if read.Obj()["code"] != "NO_SESSION" {
		t.Fatal("unexpected session after a passive watch")
	}
}
