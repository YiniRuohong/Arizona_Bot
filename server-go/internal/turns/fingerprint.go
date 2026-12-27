package turns

import (
	"bytes"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/ai/providerutils"
	"github.com/yetone/alma/server-go/internal/claudesub"
)

const (
	codexCLIVersion = "0.114.0"
	codexSessionTTL = time.Hour
)

type codexSessionEntry struct {
	id       string
	lastUsed time.Time
}

var (
	codexSessionsMu sync.Mutex
	codexSessions   = map[string]codexSessionEntry{}

	fallbackClaudeSubOnce sync.Once
	fallbackClaudeSub     *claudesub.Service
)

// NormalizeClientFingerprint returns "none", "codex", or "claude-code".
func NormalizeClientFingerprint(v string) string {
	switch strings.TrimSpace(v) {
	case "codex":
		return "codex"
	case "claude-code":
		return "claude-code"
	default:
		return "none"
	}
}

// ResolveClientFingerprint resolves provider override over global default.
// An explicit provider value of "none" overrides a non-empty global default.
func ResolveClientFingerprint(providerVal, globalVal string) string {
	switch strings.TrimSpace(providerVal) {
	case "none", "codex", "claude-code":
		return strings.TrimSpace(providerVal)
	default:
		return NormalizeClientFingerprint(globalVal)
	}
}

func globalClientFingerprint(db *sql.DB) string {
	if db == nil {
		return "none"
	}
	var raw string
	if err := db.QueryRow(`SELECT settings_data FROM app_settings WHERE id = 'default'`).Scan(&raw); err != nil || raw == "" {
		return "none"
	}
	var parsed struct {
		Network struct {
			ClientFingerprint string `json:"clientFingerprint"`
		} `json:"network"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return "none"
	}
	return NormalizeClientFingerprint(parsed.Network.ClientFingerprint)
}

// BuildCodexUserAgent matches electron/client-fingerprint.ts buildCodexUserAgent.
func BuildCodexUserAgent() string {
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	switch runtime.GOOS {
	case "darwin":
		return fmt.Sprintf("codex_cli_rs/%s (Mac OS; %s) Terminal", codexCLIVersion, arch)
	case "windows":
		return fmt.Sprintf("codex_cli_rs/%s (Windows; %s) Terminal", codexCLIVersion, arch)
	default:
		return fmt.Sprintf("codex_cli_rs/%s (Linux; %s) Terminal", codexCLIVersion, arch)
	}
}

func randomFingerprintUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func getCodexSessionID(sessionKey string) string {
	if sessionKey == "" {
		sessionKey = "alma-default"
	}
	now := time.Now()
	codexSessionsMu.Lock()
	defer codexSessionsMu.Unlock()
	if e, ok := codexSessions[sessionKey]; ok && now.Sub(e.lastUsed) < codexSessionTTL {
		e.lastUsed = now
		codexSessions[sessionKey] = e
		return e.id
	}
	if len(codexSessions) > 256 {
		for k, v := range codexSessions {
			if now.Sub(v.lastUsed) >= codexSessionTTL {
				delete(codexSessions, k)
			}
		}
	}
	id := randomFingerprintUUID()
	codexSessions[sessionKey] = codexSessionEntry{id: id, lastUsed: now}
	return id
}

func getFallbackClaudeSub() *claudesub.Service {
	fallbackClaudeSubOnce.Do(func() {
		fallbackClaudeSub = &claudesub.Service{}
	})
	return fallbackClaudeSub
}

func isResponsesURL(u *url.URL) bool {
	if u == nil {
		return false
	}
	p := strings.TrimRight(u.Path, "/")
	return strings.HasSuffix(p, "/responses")
}

func isAnthropicMessagesURL(u *url.URL) bool {
	if u == nil {
		return false
	}
	p := strings.TrimRight(u.Path, "/")
	return strings.HasSuffix(p, "/messages")
}

func protectedHeaderSet(headers []headerEntry) map[string]struct{} {
	if len(headers) == 0 {
		return nil
	}
	out := make(map[string]struct{}, len(headers))
	for _, e := range headers {
		if s, ok := e.value.(string); ok && strings.TrimSpace(s) != "" {
			out[strings.ToLower(e.name)] = struct{}{}
		}
	}
	return out
}

func setHeaderUnlessProtected(h http.Header, name, value string, protected map[string]struct{}) {
	if protected != nil {
		if _, skip := protected[strings.ToLower(name)]; skip {
			return
		}
	}
	h.Set(name, value)
}

type clientFingerprintOpts struct {
	Fingerprint      string
	IsAnthropic      bool
	SessionKey       string
	ProtectedHeaders []headerEntry
	ClaudeSub        ClaudeSubAuth
}

func wrapClientFingerprintFetch(base providerutils.FetchFunc, opts clientFingerprintOpts) providerutils.FetchFunc {
	fp := NormalizeClientFingerprint(opts.Fingerprint)
	if fp == "none" {
		return base
	}
	protected := protectedHeaderSet(opts.ProtectedHeaders)
	sessionKey := opts.SessionKey
	if sessionKey == "" {
		sessionKey = "alma-default"
	}

	if fp == "codex" {
		ua := BuildCodexUserAgent()
		return func(req *http.Request) (*http.Response, error) {
			clone := req.Clone(req.Context())
			setHeaderUnlessProtected(clone.Header, "User-Agent", ua, protected)
			setHeaderUnlessProtected(clone.Header, "originator", "codex_cli_rs", protected)
			setHeaderUnlessProtected(clone.Header, "session_id", getCodexSessionID(sessionKey), protected)
			if isResponsesURL(clone.URL) {
				setHeaderUnlessProtected(clone.Header, "OpenAI-Beta", "responses=experimental", protected)
			}
			return base(clone)
		}
	}

	// fp == "claude-code"
	return func(req *http.Request) (*http.Response, error) {
		clone := req.Clone(req.Context())
		useAnthropicBody := opts.IsAnthropic || isAnthropicMessagesURL(clone.URL)

		var svc *claudesub.Service
		if s, ok := opts.ClaudeSub.(*claudesub.Service); ok && s != nil {
			svc = s
		} else {
			svc = getFallbackClaudeSub()
		}

		var cloakHeaders []claudesub.Header
		if useAnthropicBody && clone.Body != nil {
			raw, readErr := io.ReadAll(clone.Body)
			_ = clone.Body.Close()
			if readErr == nil && len(bytes.TrimSpace(raw)) > 0 && bytes.TrimSpace(raw)[0] == '{' {
				obj := jsjson.NewObject()
				if err := obj.UnmarshalJSON(raw); err == nil {
					reqModel, _ := obj.Get("model")
					modelStr, _ := reqModel.(string)
					streaming := true
					if st, ok := obj.Get("stream"); ok {
						if b, ok := st.(bool); ok {
							streaming = b
						}
					}
					cloaked, h := svc.Cloak(obj, modelStr, sessionKey, streaming)
					if b, err := jsjson.Marshal(cloaked); err == nil {
						signed := claudesub.SignCCH(b)
						clone.Body = io.NopCloser(bytes.NewReader(signed))
						clone.ContentLength = int64(len(signed))
						clone.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(signed)), nil }
						cloakHeaders = h
					} else {
						clone.Body = io.NopCloser(bytes.NewReader(raw))
						clone.ContentLength = int64(len(raw))
					}
				} else {
					clone.Body = io.NopCloser(bytes.NewReader(raw))
					clone.ContentLength = int64(len(raw))
				}
			} else if readErr == nil {
				clone.Body = io.NopCloser(bytes.NewReader(raw))
				clone.ContentLength = int64(len(raw))
			}
		}

		if len(cloakHeaders) == 0 {
			cloakHeaders = svc.CloakHeaders(sessionKey)
		}
		for _, h := range cloakHeaders {
			setHeaderUnlessProtected(clone.Header, h.Name, h.Value, protected)
		}
		return base(clone)
	}
}
