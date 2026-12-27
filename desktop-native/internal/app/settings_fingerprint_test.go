package app

import (
	"encoding/json"
	"testing"

	"github.com/yetone/alma/desktop-native/internal/api"
)

func TestClientFingerprintSettingDefaultAndSearch(t *testing.T) {
	if got := settingsDefaults["network.clientFingerprint"]; got != "none" {
		t.Fatalf("expected default network.clientFingerprint = none, got %v", got)
	}
	if !settingsMatch(settingsTab{id: "network", fallback: "Network"}, "codex") {
		t.Fatalf("expected network settings tab to match 'codex'")
	}
	if !settingsMatch(settingsTab{id: "network", fallback: "Network"}, "特征") {
		t.Fatalf("expected network settings tab to match '特征'")
	}
	if !settingsMatch(settingsTab{id: "providers", fallback: "Providers"}, "特征") {
		t.Fatalf("expected providers settings tab to match '特征'")
	}
}

func TestProvConfigClientFingerprintJSON(t *testing.T) {
	raw := `{"id":"p1","name":"Relay","type":"custom","apiKey":"sk","clientFingerprint":"codex","enabled":true,"models":[]}`
	var cfg api.ProvConfig
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.ClientFingerprint != "codex" {
		t.Fatalf("expected ClientFingerprint=codex, got %q", cfg.ClientFingerprint)
	}
}
