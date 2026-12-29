package app

import (
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// epic_indicator.go renders the GPU-animated `/epic` progress dashboard stacked
// above the chat composer in cvIndAbove (works on both native desktop and
// WASM Web UI). All continuous GPU animations run paint-only at d1LoopFPS
// (postmortem/429), respect cvIndPulseStill & ReduceMotion for deterministic E2E,
// and expanded milestone drawers are bounded by cvIndListMax inside ui.Scroll
// (postmortem/484).

type (
	epicBarFracKey struct{}
	epicRailKey    int
)

var epicPhaseNames = [4]string{"freeze", "build", "verify", "converge"}

func epicPhaseIndex(phase string) int {
	switch phase {
	case "freeze":
		return 0
	case "build":
		return 1
	case "verify":
		return 2
	case "converge":
		return 3
	case "completed":
		return 4
	default:
		return 0
	}
}

func epicPhaseLabel(phase string) string {
	switch phase {
	case "freeze":
		return i18n.T("chat.epic.phase.freeze", "Freeze")
	case "build":
		return i18n.T("chat.epic.phase.build", "Build")
	case "verify":
		return i18n.T("chat.epic.phase.verify", "Verify")
	case "converge":
		return i18n.T("chat.epic.phase.converge", "Converge")
	case "completed":
		return i18n.T("chat.epic.phase.completed", "Converged")
	default:
		return phase
	}
}

func epicActiveTaskID(ep *api.CVIndEpic) string {
	if ep == nil {
		return ""
	}
	for _, priority := range []string{"escalated", "rework", "verifying", "in_progress", "ready"} {
		for i := range ep.Milestones {
			for j := range ep.Milestones[i].Tasks {
				if ep.Milestones[i].Tasks[j].Status == priority {
					return ep.Milestones[i].Tasks[j].ID
				}
			}
		}
	}
	return ""
}

func epicProgressFraction(ep *api.CVIndEpic) float32 {
	if ep == nil {
		return 0
	}
	if ep.Phase == "completed" {
		return 1
	}
	if ep.Automation != nil {
		// Credit persisted events and reserve the last step for the audit.
		if ep.Progress.Total == 0 {
			return 0
		}
		steps := float32(ep.Progress.Done + ep.Progress.Skipped)
		for _, m := range ep.Milestones {
			for _, task := range m.Tasks {
				switch task.Status {
				case "in_progress":
					if task.Assignment == nil {
						continue
					}
					trial := task.Assignment.Trial
					if trial == nil {
						steps += 0.2
					} else if trial.Stage == "voting" {
						steps += 0.45 + 0.1*float32(len(trial.Votes))
					} else if trial.Stage == "selected" {
						steps += 0.75
					} else if task.WorkerLabel == "A + B" || len(trial.Finished) > 0 {
						steps += 0.15 + 0.15*float32(len(trial.Finished))
					}
				case "verifying":
					steps += 0.8
				}
			}
		}
		return min(0.99, steps/float32(ep.Progress.Total+1))
	}
	if ep.Progress.Total <= 0 {
		switch ep.Phase {
		case "freeze":
			return 0.08
		case "build":
			return 0.25
		case "verify":
			return 0.75
		case "converge":
			return 0.92
		default:
			return 0
		}
	}
	frac := float32(ep.Progress.Done+ep.Progress.Skipped) / float32(ep.Progress.Total)
	// Give partial credit for active/verifying tasks so the bar visibly moves
	inFlight := float32(ep.Progress.InProgress)*0.25 + float32(ep.Progress.Verifying)*0.65
	frac += inFlight / float32(ep.Progress.Total)
	if frac > 0.98 && ep.Progress.Done+ep.Progress.Skipped < ep.Progress.Total {
		frac = 0.98
	}
	if frac < 0.06 {
		frac = 0.06
	}
	if frac > 1 {
		frac = 1
	}
	return frac
}

func epicAccentColor(p *theme.Palette, ep *api.CVIndEpic) ui.Color {
	if ep.Phase == "completed" {
		return msgGreen(p)
	}
	if ep.Progress.Escalated > 0 || ep.SmartStatus.Kind == "escalated" {
		return cvIndRed(p)
	}
	if ep.Paused || ep.Progress.Rework > 0 || ep.SmartStatus.Kind == "rework" {
		return cvIndAmber(p)
	}
	return p.Primary
}

func epicAnimAllowed(c *ui.Context) bool {
	return !cvIndPulseStill && d1Active(c) && !c.Preferences().ReduceMotion
}

func epicPhaseSweep(now time.Time, period time.Duration) float32 {
	if period <= 0 {
		return 0
	}
	n := p3ClockSince(now)
	return float32(n%int64(period)) / float32(period)
}

func (a *App) cvEpicTogglePause(id string, t *cvIndT, pause bool) {
	if t.epicAct || a.client == nil {
		return
	}
	t.epicAct = true
	go func() {
		var (
			ep  *api.CVIndEpic
			err error
		)
		if pause {
			ep, err = a.client.CVIndEpicPause(a.ctx, id)
		} else {
			ep, err = a.client.CVIndEpicResume(a.ctx, id)
		}
		a.update(func() {
			t.epicAct = false
			if err != nil {
				t.epicError = err.Error()
			} else if ep != nil {
				t.applyEpic(ep)
			}
		})
	}()
}

func (a *App) cvEpicSteerSubmit(id string, t *cvIndT) {
	dir := strings.TrimSpace(t.epicSteerDraft)
	t.epicSteerOpen, t.epicSteerFocus = false, false
	if dir == "" || t.epicAct || a.client == nil {
		return
	}
	t.epicSteerDraft = ""
	t.epicAct = true
	go func() {
		ep, err := a.client.CVIndEpicSteer(a.ctx, id, dir)
		a.update(func() {
			t.epicAct = false
			if err != nil {
				t.epicError = err.Error()
				t.epicSteerDraft, t.epicSteerOpen = dir, true
			} else if ep != nil {
				t.applyEpic(ep)
			}
		})
	}()
}

func (a *App) cvEpicAmendOne(id string, t *cvIndT, op map[string]any, reason string) {
	if t.epicAct || a.client == nil {
		return
	}
	t.epicAct = true
	go func() {
		ep, err := a.client.CVIndEpicAmend(a.ctx, id, []map[string]any{op}, reason)
		a.update(func() {
			t.epicAct = false
			if err != nil {
				t.epicError = err.Error()
			} else if ep != nil {
				t.applyEpic(ep)
			}
		})
	}()
}

// cvEpicCard is the signature elevated container for Epic Mode: accent-tinted
// border, subtle elevation, and an animated GPU energy ribbon along the top edge.
func cvEpicCard(c *ui.Context, p *theme.Palette, accent ui.Color, active, completed bool) ui.Element {
	borderCol := p.Border.Alpha(0.6)
	if completed {
		borderCol = msgGreen(p).Alpha(0.45)
	} else if active {
		borderCol = accent.Alpha(0.42)
	}
	card := ui.Column(c.Key("cvind-epic")).Shrink(0).Margin(0, 0, 6.5, 0).Radius(12).
		Border(1, borderCol).Background(p.Background.Alpha(0.92)).Clip()
	if active || completed {
		glowA := float32(0.10)
		if p.Dark {
			glowA = 0.18
		}
		card.Shadow(0, 4, 18, -4, accent.Alpha(glowA))
	}
	return card
}

// cvEpicTopBeam draws a 2px GPU-animated energy ribbon along the top edge of the card.
func cvEpicTopBeam(c *ui.Context, accent ui.Color, active, completed bool) {
	anim := active && epicAnimAllowed(c)
	ui.Box(c.Key("epic-top-beam")).Height(2).Shrink(0).Draw(func(pt *ui.Painter, box ui.Rect) {
		if box.W <= 0 || box.H <= 0 {
			return
		}
		if completed {
			pt.FillGradient(box, ui.LinearGradient{
				Angle: 90,
				Stops: []ui.GradientStop{
					{Color: accent.Alpha(0.25), At: 0},
					{Color: accent.Alpha(0.90), At: 0.5},
					{Color: accent.Alpha(0.25), At: 1},
				},
			}, 0)
			return
		}
		if !anim {
			baseA := float32(0.22)
			if active {
				baseA = 0.48
			}
			pt.Fill(box, accent.Alpha(baseA), 0)
			return
		}
		pt.AnimationFrameRate(d1LoopFPS)
		t := epicPhaseSweep(pt.Now(), 2400*time.Millisecond)
		center := -0.25 + 1.5*t
		clamp := func(v float32) float32 {
			if v < 0 {
				return 0
			}
			if v > 1 {
				return 1
			}
			return v
		}
		pt.FillGradient(box, ui.LinearGradient{
			Angle: 90,
			Stops: []ui.GradientStop{
				{Color: accent.Alpha(0.14), At: 0},
				{Color: accent.Alpha(0.22), At: clamp(center - 0.22)},
				{Color: accent.Alpha(0.95), At: clamp(center)},
				{Color: accent.Alpha(0.22), At: clamp(center + 0.22)},
				{Color: accent.Alpha(0.14), At: 1},
			},
		}, 0)
	})
}

// cvEpicEmblem draws a GPU-animated orbital ring + breathing core when active.
func cvEpicEmblem(c *ui.Context, p *theme.Palette, accent ui.Color, active, completed bool) {
	anim := active && epicAnimAllowed(c)
	ui.Box(c.Key("epic-emblem")).Size(15, 15).Shrink(0).Draw(func(pt *ui.Painter, box ui.Rect) {
		cx, cy := box.X+box.W/2, box.Y+box.H/2
		if completed {
			pt.FillCircle(cx, cy, 6.5, accent.Alpha(0.20))
			pt.FillCircle(cx, cy, 3.5, accent)
			return
		}
		if !active {
			pt.FillCircle(cx, cy, 5.5, accent.Alpha(0.16))
			pt.FillCircle(cx, cy, 2.8, accent)
			return
		}
		if !anim {
			pt.FillCircle(cx, cy, 6.2, accent.Alpha(0.22))
			pt.FillCircle(cx, cy, 3.0, accent)
			return
		}
		pt.AnimationFrameRate(d1LoopFPS)
		now := pt.Now()
		spin := epicPhaseSweep(now, 1400*time.Millisecond) * 360
		pulse := float32(0.5 + 0.5*math.Sin(float64(epicPhaseSweep(now, 1800*time.Millisecond))*2*math.Pi))

		// Soft outer aura
		pt.FillCircle(cx, cy, 4.8+2.2*pulse, accent.Alpha(0.10+0.12*(1-pulse)))
		// Rotating conic orbital arc
		ring := ui.Rect{X: cx - 6.5, Y: cy - 6.5, W: 13, H: 13}
		pt.StrokeConicGradient(ring, ui.ConicGradient{
			Angle: spin,
			Stops: []ui.GradientStop{
				{Color: accent.Alpha(0.05), At: 0},
				{Color: accent.Alpha(0.20), At: 0.45},
				{Color: accent.Alpha(0.95), At: 0.92},
				{Color: ui.Hex("#ffffff").Alpha(0.85), At: 1},
			},
		}, 6.5, 1.8)
		// Bright core dot
		pt.FillCircle(cx, cy, 2.4+0.6*pulse, accent)
		_ = p
	})
}

func (a *App) cvEpicIndicator(c *ui.Context, p *theme.Palette, id string, t *cvIndT, generating bool) {
	ep := t.epic
	if ep == nil || !ep.Exists {
		return
	}
	if ep.Automation != nil && ep.Phase != "completed" {
		a.cvEpicWatch(id, t)
	}
	done, total := ep.Progress.Done+ep.Progress.Skipped, ep.Progress.Total
	completed := ep.Phase == "completed"
	all := completed || (ep.Automation == nil && total > 0 && done == total && ep.Progress.Escalated == 0)
	if !t.epicSeen || t.epicAll != all {
		t.epicSeen, t.epicAll, t.epicOpen = true, all, !all
	}
	open := t.epicOpen
	accent := epicAccentColor(p, ep)
	active := !ep.Paused && !completed && (ep.Automation != nil || generating || ep.Progress.ActiveWorkers > 0 || ep.Progress.InProgress > 0 || ep.Progress.Verifying > 0)
	if t.epicError != "" {
		active = false
	}
	activeID := epicActiveTaskID(ep)
	targetFrac := epicProgressFraction(ep)
	pctInt := int(math.Round(float64(targetFrac * 100)))
	if !completed {
		pctInt = min(99, pctInt)
	}

	cvEpicCard(c, p, accent, active, completed).Children(func() {
		// ── 0. GPU Animated Top Energy Ribbon ───────────────────────────
		cvEpicTopBeam(c, accent, active, completed)

		// ── 1. Header bar ───────────────────────────────────────────────
		headBtn := ui.ButtonBase(c.Key("cvind-epic-head")).
			AlignItems(ui.Center).
			Justify(ui.SpaceBetween).
			Padding(9.25, 13).
			Label(ep.Title)
		if headBtn.Hovered() {
			headBtn.Background(rowHover(p))
		}
		headBtn.Transition(colorFade(hoverDuration))
		if headBtn.Clicked() {
			t.epicOpen = !t.epicOpen
		}
		headBtn.Children(func() {
			ui.Row(c).AlignItems(ui.Center).Gap(7.5).MinWidth(0).Shrink(1).Children(func() {
				// GPU Orbital Emblem
				cvEpicEmblem(c, p, accent, active, completed)

				// Signature EPIC pill + revision badge when steered/amended
				ui.Box(c).Padding(1.5, 6).Radius(4).Background(accent.Alpha(0.18)).Border(1, accent.Alpha(0.28)).Shrink(0).Children(func() {
					cvIndText(c, i18n.T("chat.epic.badge", "EPIC"), textXs-1, 12, accent).FontWeight(700)
				})
				if ep.Revision > 1 {
					ui.Box(c).Padding(1.5, 4.5).Radius(4).Background(p.MutedForeground.Alpha(0.12)).Shrink(0).Children(func() {
						cvIndText(c, "rev #"+strconv.Itoa(ep.Revision), textXs-1, 12, p.MutedForeground).FontWeight(500)
					})
				}
				// Title or active smart headline when collapsed
				headTitle := ep.Title
				weight := 600
				if !open && ep.Automation == nil && ep.SmartStatus.Headline != "" {
					headTitle, weight = ep.SmartStatus.Headline, 500
				}
				lbl := cvIndText(c.Key("epic-lbl"), headTitle, textSm, 16.25, p.Foreground).
					FontWeight(weight).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0)
				mcBlurSettle(c, lbl, headTitle, true)

				if total > 0 {
					mgRoll(c, "epic-ratio", "("+strconv.Itoa(done)+"/"+strconv.Itoa(total)+")", textSm, 16.25/textSm, p.MutedForeground)
				}
			})

			ui.Row(c).AlignItems(ui.Center).Gap(6.5).Shrink(0).Children(func() {
				// Parallel active workers live telemetry pill
				if ep.Progress.ActiveWorkers > 0 && active {
					ui.Row(c.Key("epic-workers-pill")).AlignItems(ui.Center).Gap(4).
						Padding(1.5, 6).Radius(999).Background(p.Primary.Alpha(0.14)).Shrink(0).Children(func() {
						wDot := ui.Box(c).Size(5, 5).Radius(2.5).Background(p.Primary).Shrink(0)
						if epicAnimAllowed(c) {
							cvIndPulse(c, wDot)
						}
						wLbl := i18n.T("chat.epic.workers", "{{n}} active", "n", strconv.Itoa(ep.Progress.ActiveWorkers))
						cvIndText(c, wLbl, textXs-0.5, 13, p.Primary).FontWeight(600)
					})
				}

				// Phase badge
				phaseText := epicPhaseLabel(ep.Phase)
				if ep.Paused {
					phaseText = i18n.T("chat.epic.paused", "Paused")
				}
				ui.Box(c).Padding(1.5, 6.5).Radius(999).Background(accent.Alpha(0.16)).Shrink(0).Children(func() {
					cvIndText(c, phaseText, textXs-0.5, 13, accent).FontWeight(600)
				})
				if ep.Progress.ChecksPassed > 0 {
					ui.Row(c).AlignItems(ui.Center).Gap(2.5).Shrink(0).Children(func() {
						ui.Icon(c, cviiShieldCheck).Size(10.5, 10.5).TextColor(msgGreen(p))
						mgRoll(c, "epic-chk", strconv.Itoa(ep.Progress.ChecksPassed), textXs, 13/textXs, p.MutedForeground)
					})
				}
				if ep.Progress.Rework > 0 {
					ui.Row(c).AlignItems(ui.Center).Gap(2.5).Shrink(0).Children(func() {
						ui.Icon(c, cviiRefreshCw).Size(10, 10).TextColor(cvIndAmber(p))
						mgRoll(c, "epic-rwk", strconv.Itoa(ep.Progress.Rework), textXs, 13/textXs, cvIndAmber(p))
					})
				}
				if total > 0 {
					mgRoll(c, "epic-pct", strconv.Itoa(pctInt)+"%", textXs, 13/textXs, accent)
				}
				trackA := float32(0.20)
				if p.Dark {
					trackA = 0.24
				}
				ringDone, ringTotal := done, total
				if ep.Automation != nil {
					ringDone, ringTotal = pctInt, 100
				}
				if ringTotal == 0 {
					ringDone, ringTotal = epicPhaseIndex(ep.Phase), 4
				}
				mcProgressRing(c, "epic-ring", 16, ringDone, ringTotal, p.Foreground.Alpha(trackA), accent, msgGreen(p))
				cvIndChevron(c, p, open)
			})
		})

		// ── 2. 4-Stage Animated Phase Track & GPU Shimmer Progress Bar ──
		a.cvEpicPhaseTrack(c, p, ep, accent, active, targetFrac)

		// ── 3. Intelligent GPU-Shimmering Smart Status Ticker ───────────
		if t.epicError != "" {
			ui.Row(c).Padding(5, 13).Tooltip(t.epicError).Children(func() {
				cvIndText(c, i18n.T("chat.epic.syncError", "Status unavailable · retrying")+" · "+t.epicError, textXs, 14, cvIndAmber(p)).MaxLines(2).Ellipsis("…").Shrink(1)
			})
		} else {
			a.cvEpicSmartTicker(c, p, ep, active)
		}

		// ── 4. Bounded Expandable Milestone & Verification Drawer ───────
		cvIndCollapse(c, "cvind-epic-drawer", open, func() {
			if ep.Automation != nil && len(ep.Automation.Objectives) > 0 {
				ui.Column(c).Padding(6, 13, 5, 13).Gap(4).Shrink(0).Children(func() {
					ui.Row(c).Tooltip(ep.Goal).Children(func() {
						cvIndText(c, ep.Goal, textSm, 16, p.Foreground).MaxLines(1).Ellipsis("…").Shrink(1)
					})
					ui.Scroll(c.Key("epic-metrics")).MaxHeight(50).Gap(3).Children(func() {
						for _, obj := range ep.Automation.Objectives {
							label, met := epicMetricLabel(obj, ep.BaselineResults)
							color := p.MutedForeground
							if met {
								color = msgGreen(p)
							} else if ep.Evaluations > 0 {
								color = cvIndAmber(p)
							}
							ui.Row(c).Tooltip(label).Shrink(0).Children(func() {
								cvIndText(c, label, textXs, 14, color).MaxLines(1).Ellipsis("…").Shrink(1)
							})
						}
					})
				})
			}
			list := ui.Scroll(c.Key("cvind-epic-sc")).MaxHeight(cvIndListMax(c)).Padding(4, 13, 8, 13).Gap(9)
			var bring [2]*api.CVIndEpicTask
			if cvIndBring(&t.epicStep, open, activeID, list) {
				bring = cvEpicNear(ep, activeID)
			}
			list.Children(func() {
				for i := range ep.Milestones {
					a.cvEpicMilestone(c, p, id, t, &ep.Milestones[i], generating, bring)
				}
			})

			// Inline Steer bar (when toggled)
			if t.epicSteerOpen {
				ui.Row(c.Key("cvind-epic-steer-row")).AlignItems(ui.Center).Gap(6).
					Padding(5.5, 13).BorderWidth(1, 0, 0, 0).BorderColor(p.Border.Alpha(0.3)).
					Background(p.Primary.Alpha(0.05)).Children(func() {
					ui.Icon(c, cviiPencil).Size(11, 11).TextColor(p.Primary).Shrink(0)
					in := ui.TextInputBase(c.Key("cvind-epic-steer-in"), &t.epicSteerDraft).
						Grow(1).Shrink(1).MinWidth(0).Radius(5).Border(1, p.Border).
						Background(p.Background).Padding(3, 7).FontSize(textXs).LineHeight(lhSm).
						TextColor(p.Foreground).Placeholder(i18n.T("chat.epic.steerPlaceholder", "Adjust direction or scope…"))
					if !t.epicSteerFocus {
						in.Focus()
						t.epicSteerFocus = true
					}
					cancel := false
					in.OnTextKey(func(k ui.TextKey) bool {
						if k.Key == ui.KeyEscape {
							cancel = true
							return true
						}
						return false
					})
					if cancel {
						t.epicSteerOpen, t.epicSteerFocus = false, false
					} else if in.Submitted() {
						a.cvEpicSteerSubmit(id, t)
					}
					sb := ui.ButtonBase(c.Key("cvind-epic-steer-send")).AlignItems(ui.Center).Gap(3).
						Padding(3, 8).Radius(5).Background(p.Primary.Alpha(0.16)).
						Label(i18n.T("chat.epic.steerApply", "Apply"))
					if sb.Clicked() {
						a.cvEpicSteerSubmit(id, t)
					}
					sb.Children(func() {
						ui.Icon(c, cviiSend).Size(10, 10).TextColor(p.Primary)
						cvIndText(c, i18n.T("chat.epic.steerApply", "Apply"), textXs, 13, p.Primary).FontWeight(500)
					})
				})
			}

			// Footer controls: Steer, Pause/Resume & Refresh
			ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).
				Padding(5.5, 13).BorderWidth(1, 0, 0, 0).BorderColor(p.Border.Alpha(0.3)).Children(func() {
				specMeta := ""
				if ep.SpecHash != "" {
					h := ep.SpecHash
					if len(h) > 8 {
						h = h[:8]
					}
					specMeta = "spec #" + h
				}
				if ep.Progress.ChecksPassed > 0 || ep.Progress.ChecksFailed > 0 {
					chkMeta := "✓" + strconv.Itoa(ep.Progress.ChecksPassed)
					if ep.Progress.ChecksFailed > 0 {
						chkMeta += " · ✗" + strconv.Itoa(ep.Progress.ChecksFailed)
					}
					if specMeta != "" {
						specMeta += " · " + chkMeta
					} else {
						specMeta = chkMeta
					}
				}
				if ep.Progress.ActiveWorkers > 0 && ep.Automation == nil {
					wTxt := i18n.T("chat.epic.workers", "{{n}} active", "n", strconv.Itoa(ep.Progress.ActiveWorkers))
					if specMeta != "" {
						specMeta += " · " + wTxt
					} else {
						specMeta = wTxt
					}
				}
				cvIndText(c, specMeta, textXs, 13, p.MutedForeground.Alpha(0.75)).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0)

				ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
					if !completed {
						steerLbl := i18n.T("chat.epic.steer", "Steer")
						stBtn := ui.ButtonBase(c.Key("cvind-epic-steer-btn")).AlignItems(ui.Center).Gap(4).Padding(2.5, 7).Radius(5).Label(steerLbl)
						if stBtn.Hovered() || t.epicSteerOpen {
							stBtn.Background(rowHover(p))
						}
						if stBtn.Clicked() {
							t.epicSteerOpen = !t.epicSteerOpen
							t.epicSteerFocus = false
						}
						stBtn.Children(func() {
							ui.Icon(c, cviiPencil).Size(10.5, 10.5).TextColor(p.MutedForeground)
							cvIndText(c, steerLbl, textXs, 13, p.MutedForeground)
						})
						btnIcon := cviiPause
						btnLbl := i18n.T("chat.epic.pause", "Pause")
						if ep.Paused {
							btnIcon = cviiPlay
							btnLbl = i18n.T("chat.epic.resume", "Resume")
						}
						pb := ui.ButtonBase(c.Key("cvind-epic-pause")).AlignItems(ui.Center).Gap(4).Padding(2.5, 7).Radius(5).Label(btnLbl)
						if pb.Hovered() {
							pb.Background(rowHover(p))
						}
						if pb.Clicked() {
							a.cvEpicTogglePause(id, t, !ep.Paused)
						}
						pb.Children(func() {
							ui.Icon(c, btnIcon).Size(10.5, 10.5).TextColor(p.MutedForeground)
							cvIndText(c, btnLbl, textXs, 13, p.MutedForeground)
						})
					}
					rb := ui.ButtonBase(c.Key("cvind-epic-refresh")).AlignItems(ui.Center).Gap(4).Padding(2.5, 6).Radius(5).Label("Refresh")
					if rb.Hovered() {
						rb.Background(rowHover(p))
					}
					if rb.Clicked() {
						a.cvIndFetchEpic(id, true)
					}
					rb.Children(func() {
						ui.Icon(c, cviiRefreshCw).Size(10.5, 10.5).TextColor(p.MutedForeground)
					})
				})
			})
		})
	})
}

func (a *App) cvEpicPhaseTrack(c *ui.Context, p *theme.Palette, ep *api.CVIndEpic, accent ui.Color, active bool, targetFrac float32) {
	phaseIdx := epicPhaseIndex(ep.Phase)
	anim := active && epicAnimAllowed(c)
	snap := cvIndPulseStill || c.Preferences().ReduceMotion || w3On()

	ui.Column(c).Padding(0, 13, 7.5, 13).Gap(6.5).Shrink(0).Children(func() {
		// 4-Stage horizontal orbital nodes + animated rails
		ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(4).Children(func() {
			for i, name := range epicPhaseNames {
				done := phaseIdx > i || ep.Phase == "completed"
				curr := phaseIdx == i && ep.Phase != "completed"
				nodeDone, nodeCurr := done, curr

				ui.Row(c).AlignItems(ui.Center).Gap(4.5).Shrink(0).Children(func() {
					ui.Box(c.Key("epic-ph-dot-"+name)).Size(12, 12).Shrink(0).Draw(func(pt *ui.Painter, box ui.Rect) {
						cx, cy := box.X+box.W/2, box.Y+box.H/2
						switch {
						case nodeDone:
							pt.FillCircle(cx, cy, 4.5, msgGreen(p).Alpha(0.22))
							pt.FillCircle(cx, cy, 2.8, msgGreen(p))
						case nodeCurr:
							if anim {
								pt.AnimationFrameRate(d1LoopFPS)
								t := epicPhaseSweep(pt.Now(), 1600*time.Millisecond)
								// Expanding concentric ripple halo
								pt.FillCircle(cx, cy, 3.0+3.2*t, accent.Alpha(0.40*(1-t)))
								pt.FillCircle(cx, cy, 3.2, accent)
								pt.FillCircle(cx, cy, 1.3, ui.Hex("#ffffff").Alpha(0.85))
							} else {
								pt.FillCircle(cx, cy, 5.0, accent.Alpha(0.24))
								pt.FillCircle(cx, cy, 3.0, accent)
							}
						default:
							pt.FillCircle(cx, cy, 2.6, p.MutedForeground.Alpha(0.28))
						}
					})

					fg := p.MutedForeground.Alpha(0.55)
					weight := 400
					if done {
						fg = p.MutedForeground
					} else if curr {
						fg, weight = p.Foreground, 600
					}
					cvIndText(c, epicPhaseLabel(name), textXs-0.5, 13, fg).FontWeight(weight)
				})

				if i < len(epicPhaseNames)-1 {
					railTarget := float32(0)
					if phaseIdx > i {
						railTarget = 1
					} else if phaseIdx == i && active {
						railTarget = 0.35
					}
					rail := ui.Box(c.Key("epic-ph-rail-" + name)).Height(2.5).Grow(1).Radius(1.25)
					var railFill float32
					if snap {
						rail.Jump(epicRailKey(i), railTarget)
						railFill = railTarget
					} else {
						railFill = rail.AnimateWith(epicRailKey(i), railTarget, 360*time.Millisecond, twEaseOut)
					}
					railActive := phaseIdx == i && anim
					railCompleted := phaseIdx > i
					rail.Draw(func(pt *ui.Painter, box ui.Rect) {
						if box.W <= 0 {
							return
						}
						pt.Fill(box, p.Border.Alpha(0.32), box.H/2)
						if railFill > 0.01 {
							fw := box.W * min(max(railFill, 0), 1)
							fr := ui.Rect{X: box.X, Y: box.Y, W: fw, H: box.H}
							col := accent.Alpha(0.75)
							if railCompleted {
								col = msgGreen(p).Alpha(0.72)
							}
							pt.Fill(fr, col, box.H/2)
						}
						if railActive {
							pt.AnimationFrameRate(d1LoopFPS)
							t := epicPhaseSweep(pt.Now(), 1500*time.Millisecond)
							pulseW := min(box.W*0.38, 36)
							px := box.X + (box.W+pulseW)*t - pulseW
							pt.Clip(box, box.H/2, func() {
								pt.FillGradient(ui.Rect{X: px, Y: box.Y, W: pulseW, H: box.H}, ui.LinearGradient{
									Angle: 90,
									Stops: []ui.GradientStop{
										{Color: accent.Alpha(0), At: 0},
										{Color: accent.Alpha(0.90), At: 0.55},
										{Color: ui.Hex("#ffffff").Alpha(0.80), At: 0.85},
										{Color: accent.Alpha(0), At: 1},
									},
								}, box.H/2)
							})
						}
					})
				}
			}
		})

		// Smooth Spring GPU progress bar with specular shimmer sweep
		bar := ui.Box(c.Key("epic-bar-track")).Height(6).Radius(3)
		var fillFrac float32
		if snap {
			bar.Jump(epicBarFracKey{}, targetFrac)
			fillFrac = targetFrac
		} else {
			fillFrac = bar.Spring(epicBarFracKey{}, targetFrac, mcSpringSoft)
		}
		fillFrac = min(max(fillFrac, 0), 1)

		bar.Draw(func(pt *ui.Painter, box ui.Rect) {
			if box.W <= 0 || box.H <= 0 {
				return
			}
			r := box.H / 2
			pt.Fill(box, p.Border.Alpha(0.30), r)
			fw := box.W * fillFrac
			if fw < 1 && anim && ep.Automation != nil {
				pt.AnimationFrameRate(d1LoopFPS)
				sweep := epicPhaseSweep(pt.Now(), 1800*time.Millisecond)
				width := box.W * 0.22
				pt.Clip(box, r, func() {
					segment := ui.Rect{X: box.X - width + (box.W+width)*sweep, Y: box.Y, W: width, H: box.H}
					pt.FillGradient(segment, ui.LinearGradient{Angle: 90, Stops: []ui.GradientStop{
						{Color: accent.Alpha(0), At: 0}, {Color: accent.Alpha(0.55), At: 0.45},
						{Color: accent.Alpha(0.96), At: 0.8}, {Color: accent.Alpha(0), At: 1},
					}}, r)
				})
			}
			if fw < 1 {
				return
			}
			fillRect := ui.Rect{X: box.X, Y: box.Y, W: fw, H: box.H}
			pt.FillGradient(fillRect, ui.LinearGradient{
				Angle: 90,
				Stops: []ui.GradientStop{
					{Color: accent.Alpha(0.78), At: 0},
					{Color: accent, At: 0.82},
					{Color: accent.Alpha(0.95), At: 1},
				},
			}, r)

			if anim {
				pt.AnimationFrameRate(d1LoopFPS)
				t := d1ShimmerAt(pt.Now())
				beamW := max(fw*0.36, 32)
				bx := box.X + (fw+beamW)*t - beamW
				pt.Clip(fillRect, r, func() {
					pt.FillGradient(ui.Rect{X: bx, Y: box.Y, W: beamW, H: box.H}, ui.LinearGradient{
						Angle: 90,
						Stops: []ui.GradientStop{
							{Color: ui.Hex("#ffffff").Alpha(0), At: 0},
							{Color: ui.Hex("#ffffff").Alpha(0.42), At: 0.48},
							{Color: ui.Hex("#ffffff").Alpha(0.62), At: 0.62},
							{Color: ui.Hex("#ffffff").Alpha(0), At: 1},
						},
					}, r)
				})
				// Bright leading-edge spark
				pt.FillCircle(box.X+fw-r, box.Y+r, r*0.72, ui.Hex("#ffffff").Alpha(0.78))
			}
		})
	})
}

func (a *App) cvEpicSmartTicker(c *ui.Context, p *theme.Palette, ep *api.CVIndEpic, active bool) {
	ss := ep.SmartStatus
	if ep.Automation != nil && !ep.Paused && ep.Phase != "completed" {
		ss.Detail = ""
		if ep.Retry != nil && ep.Progress.ActiveWorkers == 0 {
			ss.Kind = "rework"
			ss.Headline = i18n.T("chat.epic.retry", "Retry {{n}}", "n", strconv.Itoa(ep.Retry.Count))
			ss.Detail = ep.Retry.Reason
		} else if ep.Phase == "freeze" {
			ss.Headline = i18n.T("chat.epic.planning", "Defining measurable targets and planning tasks…")
		} else {
			if ep.Phase == "converge" {
				ss.Headline = i18n.T("chat.epic.audit", "Measuring final results…")
			}
			round := ep.Evaluations + 1
			for _, m := range ep.Milestones {
				for _, task := range m.Tasks {
					round = max(round, task.ReworkCycles+1)
					switch task.Status {
					case "verifying":
						ss.Headline = i18n.T("chat.epic.review", "Independent review") + " · " + task.Title
					case "rework":
						ss.Headline = i18n.T("chat.epic.repair", "Repairing") + " · " + task.Title
					case "in_progress":
						ss.Headline = task.Title
					}
					if task.Status == "in_progress" && task.Assignment != nil && task.Assignment.Trial != nil {
						trial := task.Assignment.Trial
						switch trial.Stage {
						case "building":
							ss.Headline = task.ID + " · " + i18n.T("chat.epic.candidates", "Building two independent candidates…")
							if len(trial.Finished) == 1 {
								ss.Headline = task.ID + " · " + i18n.T("chat.epic.oneReady", "Candidate {{name}} ready · 1/2", "name", trial.Finished[0])
							} else if task.WorkerLabel != "A + B" {
								ss.Headline = task.ID + " · " + i18n.T("chat.epic.prepare", "Preparing workspaces…")
							}
						case "voting":
							ss.Headline = task.ID + " · " + i18n.T("chat.epic.voting", "Blind review · {{n}}/3 votes", "n", strconv.Itoa(len(trial.Votes)))
						}
					}
				}
			}
			ss.Headline = i18n.T("chat.epic.round", "Round {{n}}", "n", strconv.Itoa(round)) + " · " + ss.Headline
		}
	}
	if ep.Automation != nil && ep.Phase == "completed" {
		ss.Headline = i18n.T("chat.epic.met", "All {{n}} targets verified", "n", strconv.Itoa(len(ep.Automation.Objectives)))
		ss.Detail = ""
	}
	if ss.Headline == "" {
		return
	}
	var (
		bg      ui.Color
		fg      ui.Color
		ico     *ui.SVG
		shimmer bool
	)
	switch ss.Kind {
	case "escalated":
		bg = cvIndRed(p).Alpha(0.12)
		fg = cvIndRed(p)
		ico = cviiTriangleAlert
	case "rework":
		bg = ui.Hex("#cba887").Alpha(0.14)
		fg = cvIndAmber(p)
		ico = cviiRefreshCw
	case "paused":
		bg = p.MutedForeground.Alpha(0.08)
		fg = p.MutedForeground
		ico = cviiPause
	case "verifying":
		bg = p.Primary.Alpha(0.10)
		fg = p.Foreground
		ico = cviiFlaskConical
		shimmer = active
	case "completed":
		bg = msgGreen(p).Alpha(0.12)
		fg = msgGreen(p)
		ico = cviiCircleCheck
	default:
		bg = p.Primary.Alpha(0.06)
		fg = p.Foreground
		ico = cviiWaypoints
		shimmer = active
	}

	line := ss.Headline
	if ss.Detail != "" {
		line += " · " + ss.Detail
	}
	ui.Row(c).Tooltip(line).AlignItems(ui.Center).Gap(6).Padding(5, 13).
		BorderWidth(1, 0, 0, 0).BorderColor(p.Border.Alpha(0.28)).
		Background(bg).Children(func() {
		ui.Icon(c, ico).Size(11, 11).TextColor(fg).Shrink(0)
		if shimmer && epicAnimAllowed(c) {
			m1ShimmerOn(c, p, ui.RichText(c, mpShimmer(c, p, []ui.Span{{Text: line, Size: textXs}})...).
				FontSize(textXs).LineHeight(13.5/textXs).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0))
		} else {
			cvIndText(c, line, textXs, 13.5, fg).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0)
		}
	})
}

func cvEpicNear(ep *api.CVIndEpic, taskID string) (near [2]*api.CVIndEpicTask) {
	left := -1
	for i := range ep.Milestones {
		for j := range ep.Milestones[i].Tasks {
			tk := &ep.Milestones[i].Tasks[j]
			switch {
			case left < 0 && tk.ID == taskID:
				near[0], left = tk, cvIndAhead
			case left > 0:
				near[1] = tk
				left--
			}
		}
	}
	return near
}

func (a *App) cvEpicMilestone(c *ui.Context, p *theme.Palette, id string, t *cvIndT, ms *api.CVIndEpicMilestone, generating bool, bring [2]*api.CVIndEpicTask) {
	ui.Column(c).Shrink(0).Children(func() {
		ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Margin(0, 0, 4.5, 0).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Gap(6).MinWidth(0).Shrink(1).Children(func() {
				dot := ui.Box(c).Size(5.5, 5.5).Radius(2.75).Shrink(0)
				switch ms.Status {
				case "done":
					dot.Background(msgGreen(p))
				case "verifying":
					dot.Background(p.Primary)
					if !t.epic.Paused && t.epicError == "" && epicAnimAllowed(c) {
						cvIndPulse(c, dot)
					}
				case "in_progress":
					dot.Background(cvIndAmber(p))
					if !t.epic.Paused && t.epicError == "" && epicAnimAllowed(c) {
						cvIndPulse(c, dot)
					}
				case "ready":
					dot.Background(p.MutedForeground.Alpha(0.6))
				default:
					dot.Background(p.MutedForeground.Alpha(0.25))
				}
				fg := p.Foreground
				if ms.Status == "pending" {
					fg = p.MutedForeground
				}
				cvIndText(c, ms.ID+" · "+ms.Title, textSm, 16, fg).FontWeight(500).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0)
			})
			cvIndText(c, strconv.Itoa(ms.Done)+"/"+strconv.Itoa(ms.Total), textXs, 13, p.MutedForeground.Alpha(0.75)).Shrink(0)
		})

		ui.Column(c).Padding(0, 0, 0, 11).Gap(4.5).Children(func() {
			for j := range ms.Tasks {
				tk := &ms.Tasks[j]
				row := a.cvEpicTaskRow(c, p, id, t, tk, generating)
				if tk == bring[0] || tk == bring[1] {
					row.ScrollIntoView()
				}
			}
		})
	})
}

func (a *App) cvEpicTaskRow(c *ui.Context, p *theme.Palette, id string, t *cvIndT, tk *api.CVIndEpicTask, generating bool) ui.Element {
	row := ui.Row(c.Key("epic-tk-" + tk.ID)).AlignItems(ui.Center).Gap(6.5)
	if tk.LastFailure != "" && (tk.Status == "rework" || tk.Status == "escalated") {
		row.Tooltip(tk.LastFailure)
	}
	return row.Children(func() {
		icon := func(svg *ui.SVG, col ui.Color) { ui.Icon(c, svg).Size(12.5, 12.5).TextColor(col).Shrink(0) }
		fg := p.MutedForeground
		switch tk.Status {
		case "done":
			icon(cviiCircleCheck, msgGreen(p))
		case "skipped":
			icon(cviiBan, p.MutedForeground.Alpha(0.45))
			fg = p.MutedForeground.Alpha(0.55)
		case "in_progress":
			if !t.epic.Paused && t.epicError == "" && epicAnimAllowed(c) && (generating || tk.WorkerLabel != "") {
				cvIndSpin(c, p, 12.5)
			} else {
				icon(cviiCircle, p.Primary)
			}
			fg = p.Foreground
		case "verifying":
			icon(cviiFlaskConical, p.Primary)
			fg = p.Foreground
		case "rework":
			icon(cviiRefreshCw, cvIndAmber(p))
			fg = cvIndAmber(p)
		case "escalated":
			icon(cviiTriangleAlert, cvIndRed(p))
			fg = cvIndRed(p)
		case "blocked":
			icon(cviiBan, cvIndRed(p))
			fg = cvIndRed(p)
		case "ready":
			icon(cviiCircle, p.MutedForeground.Alpha(0.7))
		default:
			icon(cviiCircle, p.MutedForeground.Alpha(0.3))
		}

		tx := cvIndText(c, tk.ID+" "+tk.Title, textSm, textSm*1.25, fg).MaxLines(1).Ellipsis("…").Grow(1).Shrink(1).MinWidth(0)
		if tk.Status == "done" || tk.Status == "skipped" {
			tx.Strikethrough()
		}

		if tk.Priority > 0 && tk.Status != "done" && tk.Status != "skipped" {
			cvIndText(c, "▲", textXs-1, 12, p.Primary).Shrink(0)
		}

		// Live parallel worker badge for in-flight tasks
		if tk.Status == "in_progress" && tk.Assignment != nil && tk.Assignment.Trial != nil {
			trial := tk.Assignment.Trial
			n, total := len(trial.Finished), 2
			if trial.Stage == "voting" {
				n, total = len(trial.Votes), 3
			}
			ui.Row(c).Gap(3).AlignItems(ui.Center).Shrink(0).Children(func() {
				for i := 0; i < total; i++ {
					col := p.MutedForeground.Alpha(0.24)
					if i < n {
						col = msgGreen(p)
					} else if i == n {
						col = p.Primary
					}
					mark := ui.Box(c).Size(10, 4).Radius(2).Background(col)
					if i == n && !t.epic.Paused && t.epicError == "" && epicAnimAllowed(c) {
						cvIndPulse(c, mark)
					}
				}
			})
		} else if tk.WorkerLabel != "" && (tk.Status == "in_progress" || tk.Status == "verifying") {
			ui.Box(c).Padding(1, 5).Radius(4).Background(p.Primary.Alpha(0.14)).Shrink(0).Children(func() {
				cvIndText(c, "@"+tk.WorkerLabel, textXs-1, 12, p.Primary).FontWeight(500)
			})
		}

		// Trailing evidence / rework chip
		if tk.ReworkCycles > 0 && (tk.Status == "rework" || tk.Status == "escalated") {
			col := cvIndAmber(p)
			if tk.Status == "escalated" {
				col = cvIndRed(p)
			}
			cvIndText(c, strconv.Itoa(tk.ReworkCycles)+"/"+epicRetryLimit(tk.MaxReworkCycles), textXs, 13, col).Shrink(0)
		} else if len(tk.LastChecks) > 0 {
			passed := 0
			for _, chk := range tk.LastChecks {
				if chk.Passed {
					passed++
				}
			}
			col := msgGreen(p)
			if passed < len(tk.LastChecks) {
				col = cvIndAmber(p)
			}
			cvIndText(c, strconv.Itoa(passed)+"/"+strconv.Itoa(len(tk.LastChecks)), textXs, 13, col).Shrink(0)
		} else if len(tk.Deps) > 0 && tk.Status == "pending" {
			cvIndText(c, strings.Join(tk.Deps, ","), textXs, 13, p.MutedForeground.Alpha(0.5)).Shrink(0)
		}

		if t.epic.Automation != nil {
			return
		}
		// Inline quick adjustment actions per task
		miniBtn := func(key string, svg *ui.SVG, tip string) bool {
			b := ui.ButtonBase(c.Key(key)).AlignItems(ui.Center).Justify(ui.Center).Padding(2, 3).Radius(4).Label(tip).Tooltip(tip)
			if b.Hovered() {
				b.Background(rowHover(p))
			}
			b.Children(func() {
				ui.Icon(c, svg).Size(10, 10).TextColor(p.MutedForeground.Alpha(0.75))
			})
			return b.Clicked()
		}
		switch tk.Status {
		case "pending", "ready", "rework":
			if miniBtn("epic-prio-"+tk.ID, cviiChevronUp, i18n.T("chat.epic.prioritize", "Prioritize")) {
				a.cvEpicAmendOne(id, t, map[string]any{"op": "prioritize_task", "taskId": tk.ID}, "Prioritized "+tk.ID)
			}
			if miniBtn("epic-skip-"+tk.ID, cviiBan, i18n.T("chat.epic.skip", "Skip")) {
				a.cvEpicAmendOne(id, t, map[string]any{"op": "skip_task", "taskId": tk.ID}, "Skipped "+tk.ID)
			}
		case "done", "skipped", "escalated":
			if miniBtn("epic-reopen-"+tk.ID, cviiRefreshCw, i18n.T("chat.epic.reopen", "Reopen")) {
				a.cvEpicAmendOne(id, t, map[string]any{"op": "reopen_task", "taskId": tk.ID}, "Reopened "+tk.ID)
			}
		}
	})
}

func epicRetryLimit(limit int) string {
	if limit == 0 {
		return "∞"
	}
	return strconv.Itoa(limit)
}

func epicMetricLabel(obj api.CVIndEpicObjective, checks []api.CVIndEpicCheck) (string, bool) {
	target := obj.Operator + " " + strconv.FormatFloat(obj.Target, 'f', -1, 64) + " " + obj.Unit
	for _, check := range checks {
		if check.Name == obj.Name && check.Value != nil {
			return obj.Name + "   " + strconv.FormatFloat(*check.Value, 'f', -1, 64) + " / " + target, check.Passed
		}
	}
	return obj.Name + "   " + target, false
}
