package main

import (
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// Four windows load the same page; the hash says which one it is. The main
// window owns the state, the settings and glance panels float, and the tray is
// the menu bar popover.
func (s *Studio) openWindows() {
	app := s.app
	s.windowConfigs = map[string]func(){}

	mainWin := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:      "main",
		Title:     "Dolly",
		Width:     1280,
		Height:    800,
		MinWidth:  900,
		MinHeight: 600,
		Hidden:    true,
		URL:       "/",
		Mac: application.MacWindow{
			// Hidden titlebar (no NSToolbar) keeps native macOS 26 corners compact;
			// window_darwin.go aligns traffic lights on the 52px toolbar axis while CSS
			// --wails-draggable handles dragging without intercepting buttons.
			TitleBar: application.MacTitleBarHidden,
		},
	})
	s.hideOnClose(mainWin)
	s.windowConfigs["main"] = attachWindowWebViewConfig(app, mainWin, 0)

	settingsWin := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:          "settings",
		Title:         "Settings",
		Width:         580,
		Height:        600,
		Hidden:        true,
		DisableResize: true,
		URL:           "/#/settings",
		Mac: application.MacWindow{
			TitleBar: application.MacTitleBarHidden,
		},
	})
	s.hideOnClose(settingsWin)
	s.windowConfigs["settings"] = attachWindowWebViewConfig(app, settingsWin, 0)

	const floatingPanelCornerRadius = 12
	floatingPanelBehavior := application.MacWindowCollectionBehaviorCanJoinAllSpaces |
		application.MacWindowCollectionBehaviorFullScreenAuxiliary |
		application.MacWindowCollectionBehaviorStationary |
		application.MacWindowCollectionBehaviorIgnoresCycle

	glanceWin := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:           "glance",
		Title:          "Dolly",
		Width:          300,
		Height:         190,
		Hidden:         true,
		Frameless:      true,
		AlwaysOnTop:    true,
		DisableResize:  true,
		BackgroundType: application.BackgroundTypeTransparent,
		URL:            "/#/glance",
		Mac: application.MacWindow{
			WindowClass: application.MacWindowClassPanel,
			PanelPreferences: application.MacPanelPreferences{
				FloatingPanel: true,
				NonActivating: true,
			},
			WindowLevel:        application.MacWindowLevelStatus,
			CollectionBehavior: floatingPanelBehavior,
			Backdrop:           application.MacBackdropTransparent,
			CornerRadius:       floatingPanelCornerRadius,
		},
	})
	s.hideOnClose(glanceWin)
	s.windowConfigs["glance"] = attachWindowWebViewConfig(app, glanceWin, floatingPanelCornerRadius)

	tray := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:           "tray",
		Title:          "Dolly",
		Width:          320,
		Height:         560,
		Hidden:         true,
		Frameless:      true,
		AlwaysOnTop:    true,
		DisableResize:  true,
		BackgroundType: application.BackgroundTypeTransparent,
		URL:            "/#/tray",
		Mac: application.MacWindow{
			WindowClass: application.MacWindowClassPanel,
			PanelPreferences: application.MacPanelPreferences{
				FloatingPanel: true,
				NonActivating: true,
			},
			WindowLevel:        application.MacWindowLevelPopUpMenu,
			CollectionBehavior: floatingPanelBehavior,
			Backdrop:           application.MacBackdropTransparent,
			CornerRadius:       floatingPanelCornerRadius,
		},
	})
	s.hideOnClose(tray)
	s.windowConfigs["tray"] = attachWindowWebViewConfig(app, tray, floatingPanelCornerRadius)
	// The menu bar panel goes away as soon as it stops being the front window.
	tray.RegisterHook(events.Common.WindowLostFocus, func(*application.WindowEvent) {
		tray.Hide()
	})
}

// Closing a window hides it, so a film keeps running with Studio out of sight.
func (s *Studio) hideOnClose(window application.Window) {
	window.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) {
		window.Hide()
		event.Cancel()
	})
}

func (s *Studio) presentMainWindow(followUpDelay time.Duration) {
	s.showWindowWithFollowUp("main", followUpDelay)
}

func (s *Studio) showWindow(label string) {
	s.showWindowWithFollowUp(label, 0)
}

func (s *Studio) showWindowWithFollowUp(label string, followUpDelay time.Duration) {
	window, ok := s.app.Window.GetByName(label)
	if !ok || window == nil {
		return
	}
	if label == "glance" {
		s.placeBottomRight(window)
	}
	showNativeWindow(window, label, s.windowConfigs[label], followUpDelay)
}

func (s *Studio) hideWindow(label string) {
	if window, ok := s.app.Window.GetByName(label); ok && window != nil {
		window.Hide()
	}
}

// placeBottomRight puts the glance panel in the corner of the screen in use.
func (s *Studio) placeBottomRight(window application.Window) {
	screen := s.app.Screen.GetPrimary()
	if screen == nil {
		return
	}
	width, height := window.Size()
	const margin = 20
	area := screen.WorkArea
	targetX := area.X + area.Width - width - margin
	targetY := area.Y + area.Height - height - margin
	if curX, curY := window.Position(); curX == targetX && curY == targetY {
		return
	}
	window.SetPosition(targetX, targetY)
}
