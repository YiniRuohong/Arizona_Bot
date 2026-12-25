package app

import (
	"strconv"
	"strings"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// epic_indicator.go renders the GPU-animated `/epic` progress panel stacked
// above the chat composer in cvIndAbove (works on both native desktop and
// WASM Web UI). All animations respect cvIndPulseStill for deterministic E2E,
// and expanded milestone drawers are bounded by cvIndListMax inside ui.Scroll
// (postmortem/484).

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
	// Give slight partial credit for active/verifying tasks so the bar visibly moves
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
			if err == nil && ep != nil {
				t.epic, t.epicAt = ep, nowMs()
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
			if err == nil && ep != nil {
				t.epic, t.epicAt = ep, nowMs()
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
			if err == nil && ep != nil {
				t.epic, t.epicAt = ep, nowMs()
			}
		})
	}()
}

func (a *App) cvEpicIndicator(c *ui.Context, p *theme.Palette, id string, t *cvIndT, generating bool) {
	ep := t.epic
	if ep == nil || !ep.Exists {
		return
	}
	done, total := ep.Progress.Done, ep.Progress.Total
	all := ep.Phase == "completed" || (total > 0 && done == total && ep.Progress.Escalated == 0)
	if !t.epicSeen || t.epicAll != all {
		t.epicSeen, t.epicAll, t.epicOpen = true, all, !all
	}
	open := t.epicOpen
	accent := epicAccentColor(p, ep)
	active := !ep.Paused && ep.Phase != "completed" && (generating || ep.Progress.ActiveWorkers > 0)
	activeID := epicActiveTaskID(ep)

	cvIndCard(c, p, "cvind-epic").Children(func() {
		// ── 1. Header bar ───────────────────────────────────────────────
		headBtn := ui.ButtonBase(c.Key("cvind-epic-head")).
			AlignItems(ui.Center).
			Justify(ui.SpaceBetween).
			Padding(9.75, 13).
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
				// Animated emblem
				if active {
					cvIndSpin(c, p, 13)
				} else {
					ui.Icon(c, cviiTarget).Size(13, 13).TextColor(accent).Shrink(0)
				}
				// Compact EPIC pill + revision badge when steered/amended
				ui.Box(c).Padding(1.5, 5.5).Radius(4).Background(accent.Alpha(0.16)).Shrink(0).Children(func() {
					cvIndText(c, i18n.T("chat.epic.badge", "EPIC"), textXs-1, 12, accent).FontWeight(600)
				})
				if ep.Revision > 1 {
					ui.Box(c).Padding(1.5, 4.5).Radius(4).Background(p.MutedForeground.Alpha(0.12)).Shrink(0).Children(func() {
						cvIndText(c, "rev #"+strconv.Itoa(ep.Revision), textXs-1, 12, p.MutedForeground).FontWeight(500)
					})
				}
				// Title or active smart headline when collapsed
				headTitle := ep.Title
				weight := 500
				if !open && ep.SmartStatus.Headline != "" {
					headTitle, weight = ep.SmartStatus.Headline, 400
				}
				lbl := cvIndText(c.Key("epic-lbl"), headTitle, textSm, 16.25, p.Foreground).
					FontWeight(weight).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0)
				mcBlurSettle(c, lbl, headTitle, true)

				if total > 0 {
					mgRoll(c, "epic-ratio", "("+strconv.Itoa(done)+"/"+strconv.Itoa(total)+")", textSm, 16.25/textSm, p.MutedForeground)
				}
			})

			ui.Row(c).AlignItems(ui.Center).Gap(6.5).Shrink(0).Children(func() {
				// Phase badge
				phaseText := epicPhaseLabel(ep.Phase)
				if ep.Paused {
					phaseText = i18n.T("chat.epic.paused", "Paused")
				}
				ui.Box(c).Padding(1.5, 6).Radius(999).Background(accent.Alpha(0.14)).Shrink(0).Children(func() {
					cvIndText(c, phaseText, textXs-0.5, 13, accent).FontWeight(500)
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
				trackA := float32(0.20)
				if p.Dark {
					trackA = 0.24
				}
				ringDone, ringTotal := done, total
				if ringTotal == 0 {
					ringDone, ringTotal = epicPhaseIndex(ep.Phase), 4
				}
				mcProgressRing(c, "epic-ring", 16, ringDone, ringTotal, p.Foreground.Alpha(trackA), accent, msgGreen(p))
				cvIndChevron(c, p, open)
			})
		})

		// ── 2. 4-Stage Animated Phase Track & Progress Shimmer Bar ──────
		a.cvEpicPhaseTrack(c, p, ep, accent, active)

		// ── 3. Intelligent Smart Status Ticker ──────────────────────────
		a.cvEpicSmartTicker(c, p, ep)

		// ── 4. Bounded Expandable Milestone & Verification Drawer ───────
		cvIndCollapse(c, "cvind-epic-drawer", open, func() {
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
				if ep.Progress.ActiveWorkers > 0 {
					wTxt := i18n.T("chat.epic.workers", "{{n}} active", "n", strconv.Itoa(ep.Progress.ActiveWorkers))
					if specMeta != "" {
						specMeta += " · " + wTxt
					} else {
						specMeta = wTxt
					}
				}
				cvIndText(c, specMeta, textXs, 13, p.MutedForeground.Alpha(0.75)).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0)

				ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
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
					if ep.Phase != "completed" {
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

func (a *App) cvEpicPhaseTrack(c *ui.Context, p *theme.Palette, ep *api.CVIndEpic, accent ui.Color, active bool) {
	phaseIdx := epicPhaseIndex(ep.Phase)
	targetFrac := epicProgressFraction(ep)

	ui.Column(c).Padding(0, 13, 6.5, 13).Gap(5).Shrink(0).Children(func() {
		// 4-Stage horizontal nodes
		ui.Row(c).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(4).Children(func() {
			for i, name := range epicPhaseNames {
				done := phaseIdx > i || ep.Phase == "completed"
				curr := phaseIdx == i && ep.Phase != "completed"

				ui.Row(c).AlignItems(ui.Center).Gap(4.5).Shrink(0).Children(func() {
					dot := ui.Box(c.Key("epic-ph-dot-" + name)).Size(6, 6).Radius(3).Shrink(0)
					switch {
					case done:
						dot.Background(msgGreen(p))
					case curr:
						dot.Background(accent)
						if active {
							cvIndPulse(c, dot)
						}
					default:
						dot.Background(p.MutedForeground.Alpha(0.25))
					}
					fg := p.MutedForeground.Alpha(0.55)
					weight := 400
					if done {
						fg = p.MutedForeground
					} else if curr {
						fg, weight = p.Foreground, 500
					}
					cvIndText(c, epicPhaseLabel(name), textXs-0.5, 13, fg).FontWeight(weight)
				})

				if i < len(epicPhaseNames)-1 {
					lineCol := p.Border.Alpha(0.35)
					if phaseIdx > i {
						lineCol = accent.Alpha(0.55)
					}
					ui.Box(c).Height(1.5).Grow(1).Radius(1).Background(lineCol)
				}
			}
		})

		// Smooth GPU progress bar with breathing glow when active (respects cvIndPulseStill)
		fillFrac := targetFrac
		if fillFrac < 0 {
			fillFrac = 0
		}
		if fillFrac > 1 {
			fillFrac = 1
		}
		ui.Row(c.Key("epic-bar-track")).Height(3.5).Radius(2).Background(p.Border.Alpha(0.3)).Clip().Children(func() {
			if fillFrac > 0 {
				fill := ui.Box(c.Key("epic-bar-fill")).Height(3.5).Grow(fillFrac).Radius(2).Background(accent)
				if active {
					cvIndPulse(c, fill)
				}
			}
			if rem := 1 - fillFrac; rem > 0 {
				ui.Box(c).Height(3.5).Grow(rem)
			}
		})
	})
}

func (a *App) cvEpicSmartTicker(c *ui.Context, p *theme.Palette, ep *api.CVIndEpic) {
	ss := ep.SmartStatus
	if ss.Headline == "" {
		return
	}
	var (
		bg  ui.Color
		fg  ui.Color
		ico *ui.SVG
	)
	switch ss.Kind {
	case "escalated":
		bg = cvIndRed(p).Alpha(0.12)
		fg = cvIndRed(p)
		ico = cviiTriangleAlert
	case "rework":
		bg = ui.Hex("#cba887").Alpha(0.12)
		fg = cvIndAmber(p)
		ico = cviiRefreshCw
	case "paused":
		bg = p.MutedForeground.Alpha(0.08)
		fg = p.MutedForeground
		ico = cviiPause
	case "verifying":
		bg = p.Primary.Alpha(0.08)
		fg = p.Foreground
		ico = cviiFlaskConical
	case "completed":
		bg = msgGreen(p).Alpha(0.10)
		fg = msgGreen(p)
		ico = cviiCircleCheck
	default:
		bg = p.MutedForeground.Alpha(0.05)
		fg = p.MutedForeground
		ico = cviiWaypoints
	}

	line := ss.Headline
	if ss.Detail != "" {
		line += " · " + ss.Detail
	}
	ui.Row(c).AlignItems(ui.Center).Gap(6).Padding(4.5, 13).
		BorderWidth(1, 0, 0, 0).BorderColor(p.Border.Alpha(0.28)).
		Background(bg).Children(func() {
		ui.Icon(c, ico).Size(11, 11).TextColor(fg).Shrink(0)
		cvIndText(c, line, textXs, 13.5, fg).MaxLines(1).Ellipsis("…").Shrink(1).MinWidth(0)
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
				dot := ui.Box(c).Size(5, 5).Radius(2.5).Shrink(0)
				switch ms.Status {
				case "done":
					dot.Background(msgGreen(p))
				case "verifying":
					dot.Background(p.Primary)
					cvIndPulse(c, dot)
				case "in_progress":
					dot.Background(cvIndAmber(p))
					cvIndPulse(c, dot)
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
	return ui.Row(c.Key("epic-tk-"+tk.ID)).AlignItems(ui.Center).Gap(6.5).Children(func() {
		icon := func(svg *ui.SVG, col ui.Color) { ui.Icon(c, svg).Size(12.5, 12.5).TextColor(col).Shrink(0) }
		fg := p.MutedForeground
		switch tk.Status {
		case "done":
			icon(cviiCircleCheck, msgGreen(p))
		case "skipped":
			icon(cviiBan, p.MutedForeground.Alpha(0.45))
			fg = p.MutedForeground.Alpha(0.55)
		case "in_progress":
			if generating {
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

		// Trailing evidence / rework chip
		if tk.ReworkCycles > 0 && (tk.Status == "rework" || tk.Status == "escalated") {
			col := cvIndAmber(p)
			if tk.Status == "escalated" {
				col = cvIndRed(p)
			}
			cvIndText(c, strconv.Itoa(tk.ReworkCycles)+"/"+strconv.Itoa(tk.MaxReworkCycles), textXs, 13, col).Shrink(0)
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
