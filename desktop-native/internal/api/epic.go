package api

import (
	"context"
	"net/url"
)

// CVIndEpicCheck is one recorded deterministic verification check.
type CVIndEpicCheck struct {
	Value      *float64 `json:"value"`
	Name       string   `json:"name"`
	Command    string   `json:"command,omitempty"`
	Passed     bool     `json:"passed"`
	ExitCode   int      `json:"exitCode,omitempty"`
	DurationMs int      `json:"durationMs,omitempty"`
	Summary    string   `json:"summary,omitempty"`
	RecordedAt string   `json:"recordedAt,omitempty"`
	TaskID     string   `json:"taskId,omitempty"`
}

// CVIndEpicTask is one task inside an Epic milestone.
type CVIndEpicTask struct {
	ID              string   `json:"id"`
	Title           string   `json:"title"`
	Status          string   `json:"status"` // pending | ready | in_progress | verifying | rework | done | blocked | escalated
	Deps            []string `json:"deps"`
	Worktree        bool     `json:"worktree"`
	Runs            int      `json:"runs"`
	ReworkCycles    int      `json:"reworkCycles"`
	MaxReworkCycles int      `json:"maxReworkCycles"`
	Priority        int      `json:"priority,omitempty"`
	SkipReason      string   `json:"skipReason,omitempty"`
	Assignment      *struct {
		Trial *struct {
			Finished []string                  `json:"finished"`
			Stage    string                    `json:"stage"`
			Votes    []struct{ Choice string } `json:"votes"`
		} `json:"trial"`
	} `json:"assignment"`
	WorkerLabel   string           `json:"workerLabel,omitempty"`
	LastFailure   string           `json:"lastFailure,omitempty"`
	LastChecks    []CVIndEpicCheck `json:"lastChecks"`
	BlockedReason string           `json:"blockedReason,omitempty"`
}

// CVIndEpicMilestone is a grouped milestone inside an Epic.
type CVIndEpicMilestone struct {
	ID     string          `json:"id"`
	Title  string          `json:"title"`
	Status string          `json:"status"` // pending | ready | in_progress | verifying | done
	Deps   []string        `json:"deps"`
	Done   int             `json:"done"`
	Total  int             `json:"total"`
	Tasks  []CVIndEpicTask `json:"tasks"`
}

// CVIndEpicProgress summarizes task & verification counters.
type CVIndEpicProgress struct {
	Done          int `json:"done"`
	Skipped       int `json:"skipped"`
	Total         int `json:"total"`
	InProgress    int `json:"inProgress"`
	Verifying     int `json:"verifying"`
	Rework        int `json:"rework"`
	Escalated     int `json:"escalated"`
	ActiveWorkers int `json:"activeWorkers"`
	ChecksPassed  int `json:"checksPassed"`
	ChecksFailed  int `json:"checksFailed"`
}

// CVIndEpicSmartStatus is the highest-signal status headline for the ticker.
type CVIndEpicSmartStatus struct {
	Kind     string `json:"kind"` // freeze | active | verifying | rework | paused | escalated | converge | completed
	Headline string `json:"headline"`
	Detail   string `json:"detail,omitempty"`
}

// CVIndEpic is the EpicSnapshot returned by /api/epic and epic_update.
type CVIndEpicObjective struct {
	Name     string
	Operator string
	Target   float64
	Unit     string
}

type CVIndEpicAutomation struct {
	Objectives []CVIndEpicObjective
}

type CVIndEpic struct {
	Retry *struct {
		Count  int
		Reason string
	} `json:"retry"`
	Automation      *CVIndEpicAutomation
	Evaluations     int
	BaselineResults []CVIndEpicCheck
	Exists          bool                 `json:"exists"`
	WorkspacePath   string               `json:"workspacePath"`
	OwnerThreadID   string               `json:"ownerThreadId,omitempty"`
	ID              string               `json:"id,omitempty"`
	Revision        int                  `json:"revision,omitempty"`
	Title           string               `json:"title,omitempty"`
	Goal            string               `json:"goal,omitempty"`
	Phase           string               `json:"phase"` // freeze | build | verify | converge | completed
	Paused          bool                 `json:"paused"`
	PauseReason     string               `json:"pauseReason,omitempty"`
	SpecHash        string               `json:"specHash,omitempty"`
	NanoRules       []string             `json:"nanoRules"`
	SteeringNotes   []string             `json:"steeringNotes"`
	Milestones      []CVIndEpicMilestone `json:"milestones"`
	Progress        CVIndEpicProgress    `json:"progress"`
	SmartStatus     CVIndEpicSmartStatus `json:"smartStatus"`
	LastCheck       *CVIndEpicCheck      `json:"lastCheck,omitempty"`
	UpdatedAt       string               `json:"updatedAt,omitempty"`
}

// CVIndEpicUpdate is the epic_update WebSocket broadcast payload.
type CVIndEpicUpdate struct {
	ThreadID      string     `json:"threadId"`
	WorkspacePath string     `json:"workspacePath"`
	Snapshot      *CVIndEpic `json:"snapshot"`
}

// CVIndEpic fetches the thread's workspace epic snapshot.
func (c *Client) CVIndEpic(ctx context.Context, threadID string) (*CVIndEpic, error) {
	var out CVIndEpic
	if err := c.do(ctx, "GET", "/api/epic?threadId="+url.QueryEscape(threadID), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CVIndEpicPause pauses the active epic for a thread.
func (c *Client) CVIndEpicPause(ctx context.Context, threadID string) (*CVIndEpic, error) {
	var out CVIndEpic
	if err := c.do(ctx, "POST", "/api/epic/pause", map[string]any{"threadId": threadID}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CVIndEpicResume resumes the active epic for a thread.
func (c *Client) CVIndEpicResume(ctx context.Context, threadID string) (*CVIndEpic, error) {
	var out CVIndEpic
	if err := c.do(ctx, "POST", "/api/epic/resume", map[string]any{"threadId": threadID}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CVIndEpicSteer records a new direction adjustment for the active epic.
func (c *Client) CVIndEpicSteer(ctx context.Context, threadID, direction string) (*CVIndEpic, error) {
	var out CVIndEpic
	if err := c.do(ctx, "POST", "/api/epic/steer", map[string]any{"threadId": threadID, "direction": direction}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// CVIndEpicAmend applies one or more atomic task/milestone adjustments.
func (c *Client) CVIndEpicAmend(ctx context.Context, threadID string, ops []map[string]any, reason string) (*CVIndEpic, error) {
	var out CVIndEpic
	body := map[string]any{"threadId": threadID, "ops": ops}
	if reason != "" {
		body["reason"] = reason
	}
	if err := c.do(ctx, "POST", "/api/epic/amend", body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
