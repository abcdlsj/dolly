package main

import (
	"context"
	"log"
	"path/filepath"
	"strings"

	"github.com/abcdlsj/dolly/apps/studio/internal/updater"
)

// appVersion is injected at release build time via -ldflags "-X main.appVersion=...".
// When left as "dev", bundled .app runs read CFBundleShortVersionString from Info.plist
// while `go run .` stays "dev" and skips automatic checks unless DOLLY_UPDATE_TEST_VERSION is set.
var appVersion = "dev"

func resolveAppVersion() string {
	v := strings.TrimSpace(appVersion)
	if v != "" && v != "dev" {
		return v
	}
	if insideBundle() {
		exe := executable()
		if exe != "" {
			// Layout: <dir>/Dolly.app/Contents/MacOS/dolly-studio
			bundle := filepath.Dir(filepath.Dir(filepath.Dir(exe)))
			if info, ok := readApp(bundle); ok && strings.TrimSpace(info.Version) != "" {
				return strings.TrimSpace(info.Version)
			}
		}
	}
	return "dev"
}

func (s *Studio) initUpdater() {
	s.updater = updater.New(updater.Config{
		CurrentVersion: resolveAppVersion(),
		DataDir:        appDataDir(),
		InitialDelay:   updater.DefaultInitialDelay,
		CheckInterval:  updater.DefaultCheckInterval,
		EnableApply:    true,
		Logger:         log.Default(),
		OnStatusChange: func(st updater.Status) {
			if s.app != nil {
				s.app.Event.Emit("update_status", st)
			}
		},
		OnQuit: func() {
			s.quit()
		},
	})
}

func (s *Studio) startUpdater() {
	if s.updater == nil {
		return
	}
	s.mu.Lock()
	if s.updateCancel != nil {
		s.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.updateCancel = cancel
	s.mu.Unlock()
	s.updater.Start(ctx)
}

func (s *Studio) stopUpdater() {
	s.mu.Lock()
	cancel := s.updateCancel
	s.updateCancel = nil
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *Studio) commitRestart(appState map[string]any) error {
	s.liveStop()
	return s.updater.CommitRestart(appState)
}

func openURL(raw string) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "https://") && !strings.HasPrefix(trimmed, "http://") {
		return
	}
	_ = run("open", trimmed)
}
