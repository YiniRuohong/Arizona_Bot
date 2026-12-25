package app

import (
	"errors"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// The browser extension: whether it is connected and in which browser, the
// chat's guide to adding it while it isn't (browser_guide.go), and under
// Advanced what hardly anyone needs: the token (the extension reads it from
// its folder), the folder, and a Chromium started with the extension in it.

func init() {
	settingsPages["chromeRelay"] = (*App).settingsChromeRelay
}

type chromeRelayState struct {
	tokenLoaded bool
	tokenBusy   bool
	token       string

	copied                  int // generation of the 2s "Copied" flash; 0 = off
	copyGen                 int
	regenerating, launching bool
	launchError             string

	cdpDraft   string
	cdpSynced  bool
	cdpTesting bool
	cdpOK      bool
	cdpResult  string

	sshHost    string
	sshJump    string
	sshBusy    bool
	sshRunning bool
}

// chromeRelayFlash sets *flag for 2s (setCopied(true) … setTimeout).
func (a *App) chromeRelayFlash(st *chromeRelayState, flag *int) {
	st.copyGen++
	gen := st.copyGen
	*flag = gen
	time.AfterFunc(2*time.Second, func() {
		a.update(func() {
			if *flag == gen {
				*flag = 0
			}
		})
	})
}

func (a *App) settingsChromeRelay(c *ui.Context, p *theme.Palette) {
	T := i18n.T
	a.bgdSync()
	status := a.bgd.status
	state := bgdNow(bgdInstall, status, a.bgd.again)
	sgStack(c, func() {
		sGroup(c.Key("cr-status"), p, "", func() {
			lead := ""
			if state == bgdReady { // until then the guide says it
				lead = T("browserGuide.lead", "Alma works in a tab group of its own and leaves your tabs alone.")
			}
			sRow(c, p, T("settings.chromeRelay.title", "Browser Extension"), lead, func() {
				if status == nil {
					return
				}
				dot, label := p.MutedForeground.Alpha(.5), T("settings.chromeRelay.disconnected", "Not connected")
				if status.Connected {
					dot, label = g5Green500, T("settings.chromeRelay.connected", "Connected")
					if status.Browser != "" {
						label = T("browserGuide.connected", "Connected to {{browser}}", "browser", bgdName(status.Browser))
					}
				}
				if status.Outdated {
					dot, label = g5Yellow500, T("browserGuide.outdatedTitle", "Reload the extension once")
				}
				g5Dot(c, dot)
				ui.Text(c, label).FontSize(textSm).FontWeight(500).LineHeight(lhSm).TextColor(p.Foreground).NoWrap()
			})
		})
		if status != nil && state != bgdReady {
			a.bgdCard(c.Key("cr-guide"), p, nil, "", state, false)
		}
		a.cloudBrowserSettingsGroup(c, p)
		sAdvanced(c, p, "chromeRelay", nil, func() { a.chromeRelayAdvanced(c, p) })
	})
}

func (a *App) cloudBrowserSettingsGroup(c *ui.Context, p *theme.Palette) {
	st := pageState[chromeRelayState](&a.sw, "chromeRelay")
	T, client := i18n.T, a.client
	saved := a.sw.str("advanced.cloudBrowserCdpUrl")
	if !st.cdpSynced {
		st.cdpDraft = saved
		st.cdpSynced = true
	}
	sGroup(c.Key("cb-remote"), p, T("settings.cloudBrowser.title", "Cloud Browser (Remote CDP)"), func() {
		sRow(c.Key("cb-cdp-url"), p,
			T("settings.cloudBrowser.cdpUrl", "Remote Chromium CDP URL"),
			T("settings.cloudBrowser.cdpDesc", "Leave empty to use the local Alma server browser. Applies to newly started sessions."),
			func() {
				prev := st.cdpDraft
				g5Input(c.Key("cb-cdp-in"), p, &st.cdpDraft, "http://127.0.0.1:9222").Width(240)
				if st.cdpDraft != prev {
					a.sw.set("advanced.cloudBrowserCdpUrl", st.cdpDraft)
					st.cdpResult = ""
				}
				if g5Button(c.Key("cb-cdp-test"), p, g5Btn{v: g5Outline, sm: true, spin: st.cdpTesting, disabled: st.cdpTesting || st.cdpDraft == "" || client == nil},
					T("settings.cloudBrowser.test", "Test")).Clicked() && !st.cdpTesting && st.cdpDraft != "" && client != nil {
					target := st.cdpDraft
					st.cdpTesting = true
					st.cdpResult = ""
					go func() {
						ok, browser, msg, err := client.TestCloudBrowserCDP(a.ctx, target)
						a.update(func() {
							st.cdpTesting = false
							if err != nil {
								st.cdpOK = false
								st.cdpResult = err.Error()
							} else if ok {
								st.cdpOK = true
								st.cdpResult = T("settings.cloudBrowser.connected", "Connected") + ": " + browser
							} else {
								st.cdpOK = false
								st.cdpResult = msg
							}
						})
					}()
				}
			},
		)
		if st.cdpResult != "" {
			ui.Row(c.Key("cb-cdp-res")).Padding(0, 14, 10, 14).AlignItems(ui.Center).Gap(6).Children(func() {
				dot, col := p.Destructive, p.Destructive
				if st.cdpOK {
					dot, col = g5Green500, p.MutedForeground
				}
				g5Dot(c, dot)
				ui.Text(c, st.cdpResult).FontSize(textXs).TextColor(col).MaxLines(2)
			})
		}
		sRow(c.Key("cb-ssh-node"), p,
			T("settings.cloudBrowser.sshNode", "SSH Managed Node"),
			T("settings.cloudBrowser.sshNodeDesc", "One-click launch remote headless Chrome over SSH and keep a local tunnel alive."),
			func() {
				g5Input(c.Key("cb-ssh-host"), p, &st.sshHost, "root@192.168.110.17").Width(145)
				g5Input(c.Key("cb-ssh-jump"), p, &st.sshJump, "Jump (optional)").Width(120)
				btnLabel := T("settings.cloudBrowser.startNode", "Start")
				action := "start"
				if st.sshRunning {
					btnLabel = T("settings.cloudBrowser.stopNode", "Stop")
					action = "stop"
				}
				if g5Button(c.Key("cb-ssh-btn"), p, g5Btn{v: g5Outline, sm: true, spin: st.sshBusy, disabled: st.sshBusy || (!st.sshRunning && st.sshHost == "") || client == nil}, btnLabel).Clicked() && !st.sshBusy && client != nil {
					host, jump := st.sshHost, st.sshJump
					st.sshBusy = true
					st.cdpResult = ""
					go func() {
						res, err := client.CloudBrowserRemoteNode(a.ctx, action, host, jump)
						a.update(func() {
							st.sshBusy = false
							if err != nil {
								st.cdpOK = false
								st.cdpResult = err.Error()
								return
							}
							st.sshRunning = res.Running
							if res.Running && res.Endpoint != "" {
								st.cdpDraft = res.Endpoint
								a.sw.set("advanced.cloudBrowserCdpUrl", res.Endpoint)
								st.cdpOK = true
								st.cdpResult = T("settings.cloudBrowser.connected", "Connected") + ": " + res.Browser + " (" + res.Endpoint + ")"
							} else if res.Error != "" {
								st.cdpOK = false
								st.cdpResult = res.Error
							} else {
								st.cdpOK = true
								st.cdpResult = T("settings.cloudBrowser.stopped", "Remote SSH node stopped")
							}
						})
					}()
				}
			},
		)
	})
}

func (a *App) chromeRelayAdvanced(c *ui.Context, p *theme.Palette) {
	st := pageState[chromeRelayState](&a.sw, "chromeRelay")
	T, client := i18n.T, a.client
	if !st.tokenLoaded && !st.tokenBusy && client != nil {
		st.tokenBusy = true
		go func() {
			tok, err := client.ChromeRelayToken(a.ctx)
			a.update(func() {
				st.tokenBusy = false
				st.tokenLoaded = true
				if err == nil {
					st.token = tok
				}
			})
		}()
	}
	if s := a.bgd.status; s != nil && s.ExtensionPath != "" {
		sRow(c.Key("cr-folder"), p, T("settings.chromeRelay.extensionPath", "Extension Folder"), s.ExtensionPath, func() {
			if a.ux59Local() && g5Button(c.Key("cr-reveal"), p, g5Btn{v: g5Outline, sm: true}, fileRevealLabel()).Clicked() {
				fileReveal(s.ExtensionPath)
			}
		})
	}
	sRow(c.Key("cr-token"), p, T("settings.chromeRelay.authToken", "Auth Token"), T("settings.chromeRelay.tokenDescription", "The extension reads it from its folder."), func() {
		icon, label := siChromeRelayCopy, T("settings.chromeRelay.copy", "Copy")
		if st.copied != 0 {
			icon, label = siChromeRelayCheck, T("settings.chromeRelay.copied", "Copied")
		}
		if g5Button(c.Key("cr-copy-token"), p, g5Btn{v: g5Outline, sm: true, icon: icon, iconGap: 4.875, disabled: st.token == ""}, label).Clicked() && st.token != "" {
			c.WriteClipboard(st.token)
			a.chromeRelayFlash(st, &st.copied)
		}
		if g5Button(c.Key("cr-regen"), p, g5Btn{v: g5DestructiveOutline, sm: true, icon: siChromeRelayRefreshCw, iconGap: 4.875, spin: st.regenerating,
			disabled: st.regenerating}, T("settings.chromeRelay.regenerate", "Regenerate")).Clicked() && !st.regenerating && client != nil {
			a.g5Confirm(T("settings.chromeRelay.regenerateConfirm", ""), func() {
				st.regenerating = true
				go func() {
					tok, err := client.ChromeRelayRegenerateToken(a.ctx)
					a.update(func() {
						st.regenerating = false
						if err == nil && tok != "" {
							st.token = tok
						}
					})
				}()
			})
		}
	})
	sRowOf(c.Key("cr-launch"), p, sRowSpec{title: T("settings.chromeRelay.launchWithExtension", "Start Chromium with the extension"),
		desc: T("settings.chromeRelay.launchDescription", ""), alert: st.launchError, control: func() {
			if g5Button(c.Key("cr-launch-btn"), p, g5Btn{v: g5Outline, sm: true, icon: siChromeRelayChrome, iconGap: 4.875, spin: st.launching,
				disabled: st.launching || client == nil}, T("settings.chromeRelay.launchChrome", "Start")).Clicked() && !st.launching && client != nil {
				st.launching, st.launchError = true, ""
				go func() {
					err := client.ChromeRelayLaunchChrome(a.ctx)
					a.update(func() {
						st.launching = false
						if err != nil {
							st.launchError = chromeRelayLaunchText(err)
						}
					})
				}()
			}
		}})
}

func chromeRelayLaunchText(err error) string {
	var le *api.ChromeRelayLaunchError
	if errors.As(err, &le) {
		switch le.Code {
		case "LOAD_EXTENSION_UNSUPPORTED":
			return i18n.T("settings.chromeRelay.launchUnsupported", "")
		case "CHROME_NOT_FOUND":
			return i18n.T("settings.chromeRelay.launchNotFound", "")
		}
	}
	return i18n.T("settings.chromeRelay.launchFailed", "")
}
