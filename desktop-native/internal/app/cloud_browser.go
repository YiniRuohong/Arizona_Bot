package app

import (
	"strconv"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/herdr"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

type cloudBrowserUIState struct {
	showTimeline bool
	steerNote    string
}

var cloudUIByThread = map[string]*cloudBrowserUIState{}

func cloudUIState(thread string) *cloudBrowserUIState {
	st := cloudUIByThread[thread]
	if st == nil {
		st = &cloudBrowserUIState{}
		cloudUIByThread[thread] = st
	}
	return st
}

// The chat is the session boundary. Toggling the panel detaches the viewer
// only, so the server can continue working while the person reads the chat.
func (a *App) cloudBrowserTab(c *ui.Context, p *theme.Palette) {
	thread := a.artThread()
	if thread == "" || artIsHd(thread) || a.client == nil {
		return
	}
	s := a.hdt()
	key := "cloud:" + thread
	st := s.browsers[key]
	if st == nil || st.backend.Base != a.client.Base {
		if st != nil {
			st.live.Close()
		}
		b := herdr.BackendFor(herdr.LocalHostID, a.client.Base, "")
		st = &hdtBrowserState{backend: b, live: herdr.NewCloudBrowserLive(b, thread, a.hdtRedraw)}
		s.browsers[key] = st
	}
	st.seen = s.gen
	a.hdtStartSweep()
	a.liveBrowserPanel(c.Key(key), p, st, nil, nil)
}

func cloudBrowserEmpty(c *ui.Context, p *theme.Palette, live *herdr.BrowserLive, ls herdr.BrowserLiveState) {
	ui.Column(c).Fill().AlignItems(ui.Center).Justify(ui.Center).Padding(22).Gap(10).Children(func() {
		if ls.Phase == herdr.ScreenConnecting || ls.Cloud.Busy {
			pjSpinner(c, 18, p.MutedForeground)
			return
		}
		ui.Icon(c, hdsICloud).Size(26, 26).TextColor(p.MutedForeground)
		label := i18n.T("artifactsUi.cloudBrowser.server", "Browser on the Alma server")
		if ls.Cloud.Backend == "cdp" {
			label = i18n.T("artifactsUi.cloudBrowser.remote", "Remote Chromium")
		}
		ui.Text(c, label).FontSize(14).FontWeight(500).TextColor(p.Foreground)
		if ls.Error != "" {
			ui.Text(c, ls.Error).TextColor(p.Destructive).FontSize(12).TextAlign(ui.Center).MaxWidth(320)
		}
		start := i18n.T("artifactsUi.cloudBrowser.start", "Start browser")
		if ls.Cloud.Running {
			start = i18n.T("herdr.remoteBrowser.newTab", "New Tab")
		}
		if mgBtn(c.Key("start"), p, btnOpt{V: btnPrimary, Label: start}).Clicked() {
			live.StartCloud()
		}
		if ls.Cloud.Running && mgBtn(c.Key("stop"), p, btnOpt{V: btnGhost, Label: i18n.T("artifactsUi.cloudBrowser.stop", "Stop browser")}).Clicked() {
			live.StopCloud()
		}
	})
}

func (a *App) cloudBrowserHeader(c *ui.Context, p *theme.Palette, live *herdr.BrowserLive, ls herdr.BrowserLiveState) {
	cui := cloudUIState(a.artThread())
	ui.Row(c).Height(40).Padding(0, 14, 0, 18).AlignItems(ui.Center).Gap(7).Shrink(0).Children(func() {
		state := i18n.T("artifactsUi.cloudBrowser.ready", "Ready")
		label := i18n.T("artifactsUi.cloudBrowser.takeOver", "Take control")
		btnVariant := btnOutline
		if ls.Cloud.Manual {
			state = i18n.T("artifactsUi.cloudBrowser.manual", "You have control")
			label = i18n.T("artifactsUi.cloudBrowser.release", "Return to Alma")
			btnVariant = btnPrimary
		} else if ls.Cloud.Busy {
			state = i18n.T("artifactsUi.cloudBrowser.working", "Alma is working")
			if ls.Cloud.TaskStep != "" {
				state += " · " + ls.Cloud.TaskStep
			}
			if ls.Cloud.TaskAction != "" {
				state += " · " + ls.Cloud.TaskAction
			}
		}
		if ls.Cloud.Busy && !ls.Cloud.Manual {
			pjSpinner(c, 13, p.MutedForeground)
		} else {
			ui.Icon(c, hdsICloud).Size(14, 14).TextColor(p.MutedForeground)
		}
		ui.Text(c, state).FontSize(12).TextColor(p.Foreground).MinWidth(0).Grow(1).MaxLines(1)
		if ls.Cloud.StreamQuality > 0 {
			meta := "q" + strconv.Itoa(ls.Cloud.StreamQuality)
			if ls.Cloud.StreamRTT > 0 {
				meta += " · " + strconv.Itoa(ls.Cloud.StreamRTT) + "ms"
			}
			ui.Text(c, meta).FontSize(10).TextColor(p.MutedForeground).Shrink(0)
		}
		if len(ls.Cloud.Timeline) > 0 {
			stepsLabel := i18n.T("artifactsUi.cloudBrowser.steps", "Steps") + " (" + strconv.Itoa(len(ls.Cloud.Timeline)) + ")"
			if mgBtn(c.Key("timeline"), p, btnOpt{V: btnGhost, Sm: true, Label: stepsLabel}).Clicked() {
				cui.showTimeline = !cui.showTimeline
			}
		}
		if mgBtn(c.Key("control"), p, btnOpt{V: btnVariant, Sm: true, Label: label}).Clicked() {
			if ls.Cloud.Manual {
				note := cui.steerNote
				cui.steerNote = ""
				live.ReleaseWithNote(note)
			} else {
				live.TakeOver()
			}
		}
		if a.artBrowserIconBtn(c.Key("stop"), p, artXISquare, i18n.T("artifactsUi.cloudBrowser.stop", "Stop browser"), true) {
			live.StopCloud()
		}
	})
	if ls.Cloud.Manual && (ls.Cloud.HandoffReason != "" || ls.Cloud.TaskPaused) {
		ui.Column(c.Key("handoff-banner")).Margin(0, 18, 6, 18).Padding(8, 10).Gap(6).Background(p.Muted.Alpha(0.65)).Border(1, p.Border).Radius(6).Shrink(0).Children(func() {
			reason := ls.Cloud.HandoffReason
			if reason == "" {
				reason = i18n.T("artifactsUi.cloudBrowser.pausedHint", "Task paused while you have control. Return control to resume automatically.")
			}
			ui.Text(c, reason).FontSize(12).TextColor(p.Foreground).MaxLines(2)
			if ls.Cloud.TaskPaused {
				ui.Row(c.Key("steer-row")).AlignItems(ui.Center).Gap(6).Children(func() {
					g5Input(c.Key("steer-in"), p, &cui.steerNote, i18n.T("artifactsUi.cloudBrowser.steerPlaceholder", "Optional note for Alma before resuming...")).Grow(1).MinWidth(0)
					if mgBtn(c.Key("steer-resume"), p, btnOpt{V: btnPrimary, Sm: true, Label: i18n.T("artifactsUi.cloudBrowser.resume", "Resume")}).Clicked() {
						note := cui.steerNote
						cui.steerNote = ""
						live.ReleaseWithNote(note)
					}
				})
			}
		})
	}
	if cui.showTimeline && len(ls.Cloud.Timeline) > 0 {
		ui.Column(c.Key("timeline-box")).Margin(0, 18, 6, 18).Padding(6, 10).Gap(3).Background(p.Muted.Alpha(0.45)).Border(1, p.Border).Radius(6).Shrink(0).Children(func() {
			items := ls.Cloud.Timeline
			if len(items) > 6 {
				items = items[len(items)-6:]
			}
			for i, it := range items {
				line := it.Actor + " · " + it.Op
				if it.Host != "" {
					line += " (" + it.Host + ")"
				}
				if it.Result != "" {
					line += " → " + it.Result
				}
				ui.Text(c.Key("tl-"+strconv.Itoa(i)), line).FontSize(11).TextColor(p.MutedForeground).MaxLines(1)
			}
		})
	}
	if len(ls.Cloud.Downloads) > 0 {
		latest := ls.Cloud.Downloads[len(ls.Cloud.Downloads)-1].Name
		ui.Text(c, i18n.T("artifactsUi.cloudBrowser.downloaded", "Downloaded")+": "+latest).FontSize(11).TextColor(p.MutedForeground).Margin(0, 18, 4, 18).MaxLines(1)
	}
	if ls.Error != "" {
		ui.Text(c, ls.Error).FontSize(12).TextColor(p.Destructive).Margin(0, 18, 5, 18).MaxLines(3)
	}
}
