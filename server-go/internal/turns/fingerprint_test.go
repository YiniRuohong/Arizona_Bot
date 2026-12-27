package turns

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestClientFingerprintResolution(t *testing.T) {
	if got := ResolveClientFingerprint("none", "codex"); got != "none" {
		t.Fatalf("explicit none should override global codex, got %q", got)
	}
	if got := ResolveClientFingerprint("", "codex"); got != "codex" {
		t.Fatalf("empty provider should inherit global codex, got %q", got)
	}
	if got := ResolveClientFingerprint("claude-code", "none"); got != "claude-code" {
		t.Fatalf("explicit provider claude-code should win, got %q", got)
	}
	if got := ResolveClientFingerprint("invalid", "claude-code"); got != "claude-code" {
		t.Fatalf("invalid provider should fall back to global, got %q", got)
	}
	if got := ResolveClientFingerprint("", "bogus"); got != "none" {
		t.Fatalf("invalid global should normalize to none, got %q", got)
	}
}

func TestClientFingerprintCodexHeaders(t *testing.T) {
	var seenHeaders http.Header
	var seenBody string
	base := func(req *http.Request) (*http.Response, error) {
		seenHeaders = req.Header.Clone()
		b, _ := io.ReadAll(req.Body)
		seenBody = string(b)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	}

	wrapped := wrapClientFingerprintFetch(base, clientFingerprintOpts{
		Fingerprint: "codex",
		IsAnthropic: false,
		SessionKey:  "thread-go-1",
	})

	raw := `{"model":"gpt-5.2-codex","input":"hi"}`
	req, _ := http.NewRequest("POST", "https://relay.example.com/v1/responses", bytes.NewBufferString(raw))
	req.Header.Set("Authorization", "Bearer sk-test")
	req.Header.Set("User-Agent", "ai-sdk/openai/1.0.0")

	if _, err := wrapped(req); err != nil {
		t.Fatal(err)
	}
	if seenHeaders.Get("User-Agent") != BuildCodexUserAgent() {
		t.Fatalf("unexpected User-Agent: %q", seenHeaders.Get("User-Agent"))
	}
	if seenHeaders.Get("originator") != "codex_cli_rs" {
		t.Fatalf("unexpected originator: %q", seenHeaders.Get("originator"))
	}
	if seenHeaders.Get("session_id") == "" {
		t.Fatalf("expected non-empty session_id")
	}
	if seenHeaders.Get("OpenAI-Beta") != "responses=experimental" {
		t.Fatalf("expected OpenAI-Beta header on /responses, got %q", seenHeaders.Get("OpenAI-Beta"))
	}
	if seenHeaders.Get("Authorization") != "Bearer sk-test" {
		t.Fatalf("Authorization was lost")
	}
	if seenBody != raw {
		t.Fatalf("body should not be mutated for codex")
	}
}

func TestClientFingerprintProtectedHeadersWin(t *testing.T) {
	var seen http.Header
	base := func(req *http.Request) (*http.Response, error) {
		seen = req.Header.Clone()
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	}

	wrapped := wrapClientFingerprintFetch(base, clientFingerprintOpts{
		Fingerprint: "codex",
		SessionKey:  "thread-custom",
		ProtectedHeaders: []headerEntry{
			{name: "user-agent", value: "CustomAgent/9.9"},
			{name: "ORIGINATOR", value: "custom-origin"},
		},
	})

	req, _ := http.NewRequest("POST", "https://relay.example.com/v1/chat/completions", bytes.NewBufferString(`{}`))
	req.Header.Set("User-Agent", "CustomAgent/9.9")
	req.Header.Set("Originator", "custom-origin")
	if _, err := wrapped(req); err != nil {
		t.Fatal(err)
	}
	if seen.Get("User-Agent") != "CustomAgent/9.9" {
		t.Fatalf("protected user-agent overwritten: %q", seen.Get("User-Agent"))
	}
	if seen.Get("originator") != "custom-origin" {
		t.Fatalf("protected originator overwritten: %q", seen.Get("originator"))
	}
	if seen.Get("OpenAI-Beta") != "" {
		t.Fatalf("OpenAI-Beta should not be set on /chat/completions")
	}
}

func TestClientFingerprintClaudeCodeAnthropicPreservesAPIKey(t *testing.T) {
	var seenHeaders http.Header
	var seenBody []byte
	base := func(req *http.Request) (*http.Response, error) {
		seenHeaders = req.Header.Clone()
		seenBody, _ = io.ReadAll(req.Body)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	}

	wrapped := wrapClientFingerprintFetch(base, clientFingerprintOpts{
		Fingerprint: "claude-code",
		IsAnthropic: true,
		SessionKey:  "thread-cc-go",
	})

	payload := `{"model":"claude-sonnet-4-5","stream":true,"system":"Be brief.","messages":[{"role":"user","content":"Hello Claude Code!"}]}`
	req, _ := http.NewRequest("POST", "https://relay.example.com/v1/messages", bytes.NewBufferString(payload))
	req.Header.Set("x-api-key", "sk-ant-user")

	if _, err := wrapped(req); err != nil {
		t.Fatal(err)
	}
	if seenHeaders.Get("x-api-key") != "sk-ant-user" {
		t.Fatalf("x-api-key must be preserved, got %q", seenHeaders.Get("x-api-key"))
	}
	if !strings.HasPrefix(seenHeaders.Get("User-Agent"), "claude-cli/") {
		t.Fatalf("unexpected User-Agent: %q", seenHeaders.Get("User-Agent"))
	}
	if seenHeaders.Get("x-app") != "cli" {
		t.Fatalf("expected x-app: cli, got %q", seenHeaders.Get("x-app"))
	}
	var parsed map[string]any
	if err := json.Unmarshal(seenBody, &parsed); err != nil {
		t.Fatalf("invalid cloaked JSON: %v", err)
	}
	sys, ok := parsed["system"].([]any)
	if !ok || len(sys) < 2 {
		t.Fatalf("expected cloaked system blocks, got %#v", parsed["system"])
	}
	b0, _ := sys[0].(map[string]any)
	text0, _ := b0["text"].(string)
	if !strings.Contains(text0, "x-anthropic-billing-header:") || strings.Contains(text0, "cch=00000;") {
		t.Fatalf("expected signed billing header, got %q", text0)
	}
}

func TestClientFingerprintClaudeCodeNonAnthropicHeadersOnly(t *testing.T) {
	var seenHeaders http.Header
	var seenBody string
	base := func(req *http.Request) (*http.Response, error) {
		seenHeaders = req.Header.Clone()
		b, _ := io.ReadAll(req.Body)
		seenBody = string(b)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	}

	wrapped := wrapClientFingerprintFetch(base, clientFingerprintOpts{
		Fingerprint: "claude-code",
		IsAnthropic: false,
		SessionKey:  "thread-cc-oa",
	})

	payload := `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hi"}]}`
	req, _ := http.NewRequest("POST", "https://relay.example.com/v1/chat/completions", bytes.NewBufferString(payload))
	req.Header.Set("Authorization", "Bearer sk-relay")

	if _, err := wrapped(req); err != nil {
		t.Fatal(err)
	}
	if seenHeaders.Get("Authorization") != "Bearer sk-relay" {
		t.Fatalf("Authorization lost")
	}
	if !strings.HasPrefix(seenHeaders.Get("User-Agent"), "claude-cli/") {
		t.Fatalf("unexpected User-Agent: %q", seenHeaders.Get("User-Agent"))
	}
	if seenBody != payload {
		t.Fatalf("non-Anthropic body must not be mutated")
	}
}
