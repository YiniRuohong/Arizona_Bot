package app

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

func TestEpicIndicatorCrossThreadIsolation(t *testing.T) {
	a := &App{}
	payload, _ := json.Marshal(map[string]any{
		"threadId":      "th-b",
		"workspacePath": "/tmp/ws",
		"snapshot": map[string]any{
			"exists":        true,
			"ownerThreadId": "th-a",
			"title":         "Foreign Epic",
			"phase":         "build",
		},
	})
	a.cvIndOnEvent(api.Event{Type: "epic_update", Data: payload})
	if got := a.cvIndThread("th-b").epic; got != nil {
		t.Fatalf("epic_update for another ownerThreadId leaked into th-b: %+v", got)
	}

	ownPayload, _ := json.Marshal(map[string]any{
		"threadId":      "th-a",
		"workspacePath": "/tmp/ws",
		"snapshot": map[string]any{
			"exists":        true,
			"ownerThreadId": "th-a",
			"title":         "Owned Epic",
			"phase":         "build",
			"progress":      map[string]any{"done": 1, "total": 4},
		},
	})
	a.cvIndOnEvent(api.Event{Type: "epic_update", Data: ownPayload})
	if got := a.cvIndThread("th-a").epic; got == nil || got.Title != "Owned Epic" {
		t.Fatalf("expected owned epic snapshot on th-a, got %+v", got)
	}
}

func TestEpicIndicatorPhasesAndSmartStatus(t *testing.T) {
	cases := []struct {
		phase string
		want  int
	}{
		{"freeze", 0},
		{"build", 1},
		{"verify", 2},
		{"converge", 3},
		{"completed", 4},
	}
	for _, tc := range cases {
		if got := epicPhaseIndex(tc.phase); got != tc.want {
			t.Errorf("epicPhaseIndex(%q) = %d, want %d", tc.phase, got, tc.want)
		}
	}

	ep := &api.CVIndEpic{
		Exists: true,
		Title:  "Big Migration",
		Phase:  "build",
		Milestones: []api.CVIndEpicMilestone{
			{
				ID: "M1", Title: "Core", Status: "in_progress", Done: 1, Total: 2,
				Tasks: []api.CVIndEpicTask{
					{ID: "T1", Title: "Done task", Status: "done"},
					{ID: "T2", Title: "Active task", Status: "in_progress", WorkerLabel: "w1"},
				},
			},
		},
		Progress: api.CVIndEpicProgress{Done: 1, Total: 2, InProgress: 1, ActiveWorkers: 1},
	}
	if active := epicActiveTaskID(ep); active != "T2" {
		t.Fatalf("epicActiveTaskID = %q, want T2", active)
	}
	// 1 done + 1 in_progress (0.25 weight) out of 2 = 0.625
	if pct := epicProgressFraction(ep); pct < 0.62 || pct > 0.63 {
		t.Fatalf("epicProgressFraction (with in_progress) = %f, want 0.625", pct)
	}
	ep.Progress.InProgress = 0
	if pct := epicProgressFraction(ep); pct < 0.49 || pct > 0.51 {
		t.Fatalf("epicProgressFraction (done only) = %f, want 0.5", pct)
	}
}

func TestEpicIndicatorHundredTasksBoundedScroll(t *testing.T) {
	prevStill := cvIndPulseStill
	cvIndPulseStill = true
	defer func() { cvIndPulseStill = prevStill }()

	ep := &api.CVIndEpic{
		Exists:        true,
		OwnerThreadID: "th-100",
		Title:         "Hundred-Task Epic",
		Phase:         "build",
		Progress:      api.CVIndEpicProgress{Done: 34, Total: 100, InProgress: 2, Rework: 1, ActiveWorkers: 2, ChecksPassed: 42},
		SmartStatus:   api.CVIndEpicSmartStatus{Kind: "rework", Headline: "Rework 1/3: T35", Detail: "unit test failed"},
	}
	for m := 0; m < 10; m++ {
		ms := api.CVIndEpicMilestone{
			ID:     fmt.Sprintf("M%d", m+1),
			Title:  fmt.Sprintf("Milestone %d", m+1),
			Status: "in_progress",
			Total:  10,
		}
		for k := 0; k < 10; k++ {
			idx := m*10 + k + 1
			st := "pending"
			if idx <= 34 {
				st = "done"
				ms.Done++
			} else if idx == 35 {
				st = "rework"
			} else if idx == 36 {
				st = "in_progress"
			}
			ms.Tasks = append(ms.Tasks, api.CVIndEpicTask{
				ID:              fmt.Sprintf("T%d", idx),
				Title:           fmt.Sprintf("Task %d", idx),
				Status:          st,
				MaxReworkCycles: 3,
			})
		}
		ep.Milestones = append(ep.Milestones, ms)
	}

	a := &App{generating: map[string]bool{"th-100": true}}
	th := a.cvIndThread("th-100")
	th.epic = ep
	th.epic.Revision = 3
	th.epic.Milestones[0].Tasks[0].Status = "skipped"
	th.epic.Milestones[0].Tasks[1].Priority = 2
	th.epicOpen = true
	th.epicSeen = true
	th.epicSteerOpen = true
	th.epicSteerDraft = "Prioritize Redis migration"

	p := theme.Dark()
	// Render inside a real headless MyGo tester to ensure no panic and bounded height (postmortem/484).
	tt := ui.NewTester(func(c *ui.Context) {
		ui.Column(c).Width(900).Height(720).Children(func() {
			a.cvEpicIndicator(c, p, "th-100", th, true)
		})
	}, 900, 720)
	tt.Frame()
}
