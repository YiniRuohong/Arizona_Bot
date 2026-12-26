package app

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

type agentImportState struct {
	open         bool
	fromSettings bool
	pres         presence
	presSettings presence
	loading      bool
	importing    bool
	err          string
	query        string
	agentFilter  string // "all" or specific agent id
	sources      []api.AgentImportSource
	sessions     []api.AgentImportSession
	selected     map[string]bool
	focus        bool
	reqSeq       int
}

func agentImportKey(agent, sessionID string) string {
	return agent + ":" + sessionID
}

func (a *App) agentImportAvailable() bool {
	if webBuild || a.rcRemote() {
		return false
	}
	if a.client != nil && a.client.Remote {
		return false
	}
	return true
}

func (a *App) openAgentImportDialog(fromSettings bool) {
	if !a.agentImportAvailable() {
		return
	}
	st := &a.agentImport
	st.open = true
	st.fromSettings = fromSettings
	st.focus = true
	st.err = ""
	if st.agentFilter == "" {
		st.agentFilter = "all"
	}
	if st.selected == nil {
		st.selected = map[string]bool{}
	}
	a.agentImportLoad(false)
}

func (a *App) agentImportLoad(refresh bool) {
	if a.client == nil {
		return
	}
	st := &a.agentImport
	st.reqSeq++
	seq := st.reqSeq
	st.loading = true
	st.err = ""
	agentFilter := st.agentFilter
	if agentFilter == "" {
		agentFilter = "all"
	}
	client := a.client
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		sources, err1 := client.AgentImportSources(ctx, refresh)
		sessions, err2 := client.AgentImportSessions(ctx, agentFilter, "", 300, refresh)
		a.update(func() {
			if a.agentImport.reqSeq != seq {
				return
			}
			a.agentImport.loading = false
			if err1 != nil {
				a.agentImport.err = err1.Error()
				return
			}
			if err2 != nil {
				a.agentImport.err = err2.Error()
				return
			}
			a.agentImport.sources = sources
			a.agentImport.sessions = sessions
		})
	}()
}

func (a *App) agentImportFiltered() []api.AgentImportSession {
	st := &a.agentImport
	q := strings.ToLower(strings.TrimSpace(st.query))
	out := make([]api.AgentImportSession, 0, len(st.sessions))
	for _, s := range st.sessions {
		if st.agentFilter != "" && st.agentFilter != "all" && s.Agent != st.agentFilter {
			continue
		}
		if q != "" {
			if !strings.Contains(strings.ToLower(s.Title), q) &&
				!strings.Contains(strings.ToLower(s.CWD), q) &&
				!strings.Contains(strings.ToLower(s.SessionID), q) {
				continue
			}
		}
		out = append(out, s)
	}
	return out
}

func (a *App) agentImportSelectedItems() []api.AgentImportItem {
	st := &a.agentImport
	if len(st.selected) == 0 {
		return nil
	}
	visible := a.agentImportFiltered()
	items := make([]api.AgentImportItem, 0, len(st.selected))
	for _, s := range visible {
		if st.selected[agentImportKey(s.Agent, s.SessionID)] {
			items = append(items, api.AgentImportItem{Agent: s.Agent, SessionID: s.SessionID})
		}
	}
	return items
}

func (a *App) agentImportRun() {
	st := &a.agentImport
	if st.importing || a.client == nil {
		return
	}
	items := a.agentImportSelectedItems()
	if len(items) == 0 {
		return
	}
	st.importing = true
	st.err = ""
	client := a.client
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		res, err := client.AgentImportRun(ctx, items, "duplicate")
		a.update(func() {
			a.agentImport.importing = false
			if err != nil {
				a.agentImport.err = err.Error()
				a.showToast(i18n.T("agentImport.toastError", "Failed to import conversations"))
				return
			}
			if len(res.Imported) == 0 && len(res.Errors) > 0 {
				errs := make([]string, 0, len(res.Errors))
				for _, e := range res.Errors {
					errs = append(errs, e.Error)
				}
				a.agentImport.err = strings.Join(errs, "; ")
				a.showToast(res.Errors[0].Error)
				return
			}
			a.agentImport.selected = map[string]bool{}
			a.agentImport.open = false
			a.sbFetchWorkspaces()
			a.refreshAll()
			if len(res.Imported) > 0 {
				targetID := res.Imported[0].ThreadID
				if len(res.Errors) > 0 {
					a.showToast(i18n.T("agentImport.toastPartial", "Imported {{imported}}, failed {{errors}}",
						"imported", itoa(len(res.Imported)), "errors", itoa(len(res.Errors))))
				} else {
					a.showToast(i18n.T("agentImport.toastSuccess", "Imported {{count}} conversation(s)",
						"count", itoa(len(res.Imported))))
				}
				a.openThread(targetID)
			}
		})
	}()
}

func agentImportDisplayName(agentID string) string {
	switch agentID {
	case "claude-code":
		return "Claude Code"
	case "codex":
		return "Codex"
	case "antigravity":
		return "Antigravity"
	case "minimax-code":
		return "MiniMax Code"
	case "zcode":
		return "ZCode"
	default:
		return agentID
	}
}

func agentImportShortPathWithHome(raw, home string) string {
	if raw == "" {
		return ""
	}
	if home == "" {
		return raw
	}
	home = strings.TrimRight(home, string(os.PathSeparator))
	if raw == home {
		return "~"
	}
	if strings.HasPrefix(raw, home+string(os.PathSeparator)) {
		return "~" + strings.TrimPrefix(raw, home)
	}
	return raw
}

func agentImportShortPath(raw string) string {
	home, _ := os.UserHomeDir()
	return agentImportShortPathWithHome(raw, home)
}

func agentImportRelTime(iso string) string {
	if iso == "" {
		return ""
	}
	ts, err := time.Parse(time.RFC3339Nano, iso)
	if err != nil {
		ts, err = time.Parse(time.RFC3339, iso)
		if err != nil {
			return ""
		}
	}
	d := time.Since(ts)
	if d < 0 {
		d = 0
	}
	switch {
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return fmt.Sprintf("%dm ago", int(d.Minutes()))
	case d < 24*time.Hour:
		return fmt.Sprintf("%dh ago", int(d.Hours()))
	case d < 30*24*time.Hour:
		return fmt.Sprintf("%dd ago", int(d.Hours()/24))
	default:
		return ts.Format("2006-01-02")
	}
}

func (a *App) agentImportDialog(c *ui.Context, p *theme.Palette, inSettings bool) {
	st := &a.agentImport
	pres := &st.pres
	if inSettings {
		pres = &st.presSettings
	}
	openHere := st.open && st.fromSettings == inSettings
	if !pres.shown(openHere) {
		return
	}
	cancel := func() {
		if !st.importing {
			st.open = false
		}
	}
	T := i18n.T

	msgDialog(c, p, "agent-import-dlg", pres, openHere, cancel, 640, func() {
		g4DlgHeader(c, p,
			T("agentImport.title", "Import from Local Agents"),
			T("agentImport.subtitle", "Continue conversations from Claude Code, Codex, Antigravity, MiniMax Code, and ZCode in Alma."),
		)

		ui.Column(c).Gap(8).Padding(6.5, 19.5).MinHeight(0).Shrink(1).Children(func() {
			// Search bar + Refresh button
			ui.Row(c).Gap(8).AlignItems(ui.Center).Shrink(0).Children(func() {
				in := g3Input(c.Key("agent-import-search"), p, &st.query,
					T("agentImport.searchPlaceholder", "Search by title or workspace path...")).
					Grow(1).Basis(0).Radius(swCardRadius).Height(swControlH)
				if st.focus && pres.entering {
					st.focus = false
					in.Focus()
				}
				if g4Btn(c, p, g4B{
					v:        g4Outline,
					label:    T("agentImport.refresh", "Refresh"),
					spin:     st.loading,
					disabled: st.loading || st.importing,
				}).Clicked() {
					a.agentImportLoad(true)
				}
			})

			// Source filter pills
			ui.Row(c).Gap(6).Wrap().Shrink(0).Children(func() {
				pill := func(id, label string, count int) {
					active := st.agentFilter == id || (id == "all" && st.agentFilter == "")
					bg := p.Muted.Alpha(0.45)
					fg := p.MutedForeground
					if active {
						bg = p.Primary.Alpha(0.16)
						fg = p.Primary
					}
					text := label
					if count > 0 {
						text = fmt.Sprintf("%s (%d)", label, count)
					}
					btn := ui.ButtonBase(c.Key("ai-pill-"+id)).Height(24).Padding(0, 9).Radius(999).
						Background(bg).AlignItems(ui.Center).Label(text)
					if btn.Clicked() {
						if st.agentFilter != id {
							st.agentFilter = id
							a.agentImportLoad(false)
						}
					}
					btn.Children(func() {
						ui.Text(c, text).FontSize(textXs).LineHeight(lhXs).FontWeight(500).TextColor(fg).MaxLines(1)
					})
				}

				totalCount := 0
				for _, src := range st.sources {
					if src.Detected {
						totalCount += src.SessionCount
					}
				}
				if totalCount == 0 {
					totalCount = len(st.sessions)
				}
				pill("all", T("agentImport.allSources", "All"), totalCount)
				for _, src := range st.sources {
					if !src.Detected {
						continue
					}
					pill(src.ID, src.Name, src.SessionCount)
				}
			})

			if st.err != "" {
				ui.Text(c, st.err).FontSize(textXs).LineHeight(lhXs).TextColor(p.Destructive)
			}

			// Session list
			filtered := a.agentImportFiltered()
			switch {
			case st.loading && len(st.sessions) == 0:
				ui.Row(c).Height(220).Justify(ui.Center).AlignItems(ui.Center).Gap(8).Children(func() {
					g5Spinner(c, 14, p.MutedForeground)
					ui.Text(c, T("agentImport.loading", "Scanning local agents...")).
						FontSize(textSm).LineHeight(lhSm).TextColor(p.MutedForeground)
				})
			case len(filtered) == 0:
				ui.Row(c).Height(220).Justify(ui.Center).AlignItems(ui.Center).Children(func() {
					ui.Text(c, T("agentImport.empty", "No local agent conversations found.")).
						FontSize(textSm).LineHeight(lhSm).TextColor(p.MutedForeground)
				})
			default:
				ui.Scroll(c.Key("agent-import-list")).Height(340).Children(func() {
					ui.Column(c).Gap(4).Padding(2, 0).Children(func() {
						for i := range filtered {
							s := filtered[i]
							k := agentImportKey(s.Agent, s.SessionID)
							checked := st.selected[k]

							rowBg := ui.Color{}
							if checked {
								rowBg = p.Primary.Alpha(0.10)
							}
							row := ui.Row(c.Key("ai-row-"+k)).Padding(8, 10).Radius(8).Gap(10).
								AlignItems(ui.Center).Border(1, p.Border.Alpha(0.5))
							if rowBg != (ui.Color{}) {
								row.Background(rowBg)
							}
							if row.Hovered() && !checked {
								row.Background(p.Muted.Alpha(0.4))
							}
							openClicked := false
							row.Children(func() {
								// Selection indicator box
								boxBg := ui.Color{}
								boxBorder := p.Border
								if checked {
									boxBg = p.Primary
									boxBorder = p.Primary
								}
								cb := ui.Box(c).Size(15, 15).Radius(4).Border(1, boxBorder).Shrink(0).
									Justify(ui.Center).AlignItems(ui.Center)
								if boxBg != (ui.Color{}) {
									cb.Background(boxBg)
								}
								if checked {
									cb.Children(func() {
										ui.Text(c, "✓").FontSize(10).FontWeight(700).TextColor(p.PrimaryForeground)
									})
								}

								// Main info column
								ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
									ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
										// Agent badge
										ui.Box(c).Padding(1, 6).Radius(4).Background(p.Muted).Shrink(0).Children(func() {
											ui.Text(c, agentImportDisplayName(s.Agent)).
												FontSize(10.5).LineHeight(1.3).FontWeight(500).TextColor(p.MutedForeground).MaxLines(1)
										})
										ui.Text(c, s.Title).FontSize(textSm).LineHeight(lhSm).FontWeight(500).
											TextColor(p.Foreground).MaxLines(1).Grow(1).Basis(0)
									})

									metaParts := make([]string, 0, 2)
									if short := agentImportShortPath(s.CWD); short != "" {
										metaParts = append(metaParts, short)
									}
									if rel := agentImportRelTime(s.UpdatedAt); rel != "" {
										metaParts = append(metaParts, rel)
									}
									if len(metaParts) > 0 {
										ui.Text(c, strings.Join(metaParts, " · ")).
											FontSize(textXs).LineHeight(lhXs).TextColor(p.MutedForeground).MaxLines(1)
									}
								})

								// Imported badge + Open shortcut
								if s.ImportedThreadID != "" {
									tid := s.ImportedThreadID
									ui.Row(c).Gap(6).AlignItems(ui.Center).Shrink(0).Children(func() {
										ui.Box(c).Padding(2, 6).Radius(4).Background(p.Primary.Alpha(0.12)).Children(func() {
											ui.Text(c, T("agentImport.importedBadge", "Imported")).
												FontSize(10.5).LineHeight(1.3).FontWeight(500).TextColor(p.Primary)
										})
										openBtn := ui.ButtonBase(c.Key("ai-open-"+k)).Height(22).Padding(0, 8).Radius(6).
											Border(1, p.Border).AlignItems(ui.Center).Label(T("agentImport.openExisting", "Open"))
										if openBtn.Clicked() {
											openClicked = true
											st.open = false
											a.openThread(tid)
										}
										openBtn.Children(func() {
											ui.Text(c, T("agentImport.openExisting", "Open")).
												FontSize(textXs).LineHeight(lhXs).TextColor(p.Foreground)
										})
									})
								}
							})
							if row.Clicked() && !openClicked && !st.importing {
								if st.selected == nil {
									st.selected = map[string]bool{}
								}
								if checked {
									delete(st.selected, k)
								} else {
									st.selected[k] = true
								}
							}
						}
					})
				})
			}
		})

		selectedCount := len(a.agentImportSelectedItems())
		g4DlgFooter(c, func() {
			if selectedCount > 0 {
				ui.Text(c, T("agentImport.selectedCount", "{{count}} selected", "count", itoa(selectedCount))).
					FontSize(textXs).LineHeight(lhXs).TextColor(p.MutedForeground)
			}
			ui.Spacer(c)
			if g4Btn(c, p, g4B{
				v:        g4Outline,
				label:    T("common.cancel", "Cancel"),
				disabled: st.importing,
			}).Clicked() {
				cancel()
			}
			importLabel := T("agentImport.importAction", "Import")
			if st.importing {
				importLabel = T("agentImport.importing", "Importing...")
			}
			if g4Btn(c, p, g4B{
				v:        g4Primary,
				label:    importLabel,
				spin:     st.importing,
				disabled: selectedCount == 0 || st.importing,
			}).Clicked() {
				a.agentImportRun()
			}
		})
	})
}
