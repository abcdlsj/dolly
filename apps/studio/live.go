package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A live view of the app being filmed: the driver captures one window, Studio
// overwrites a single PNG, and the web view reloads it. A capture is native, so
// a frame costs about as much as a screenshot rather than a process.
const (
	frameEvery = 400 * time.Millisecond
	frameMax   = 900
)

type liveView struct {
	mu     sync.Mutex
	stop   chan struct{}
	app    string
	pid    int
	window int
	file   string
}

// liveStart watches the app at `app` and returns where its frames land. Even if
// the app is not launched yet, the loop keeps checking and streams frames as
// soon as a window (normal or menu bar popover) appears.
func (s *Studio) liveStart(app string) (map[string]any, error) {
	s.liveStop()

	pid, window := findAppWindow(app)
	slug := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			return r
		}
		return '-'
	}, filepath.Base(app))
	file := filepath.Join(os.TempDir(), fmt.Sprintf("dolly-live-%s.png", slug))
	view := &liveView{stop: make(chan struct{}), app: app, pid: pid, window: window, file: file}
	s.mu.Lock()
	s.live = view
	s.mu.Unlock()

	go view.run(driver{path: driverSocket()})
	return map[string]any{"pid": pid, "window": window, "path": view.file}, nil
}

func findAppWindow(app string) (int, int) {
	for _, pid := range pidsForApp(app) {
		if window := frontWindow(pid); window != 0 {
			return pid, window
		}
	}
	return 0, 0
}

func (s *Studio) liveStop() {
	s.mu.Lock()
	view := s.live
	s.live = nil
	s.mu.Unlock()
	if view != nil {
		view.close()
	}
}

func (view *liveView) close() {
	select {
	case <-view.stop:
	default:
		close(view.stop)
	}
}

func (view *liveView) stopped() bool {
	select {
	case <-view.stop:
		return true
	default:
		return false
	}
}

// run keeps the PNG fresh, and discovers the window when the app launches or relaunches.
func (view *liveView) run(d driver) {
	ticker := time.NewTicker(frameEvery)
	defer ticker.Stop()
	for {
		if view.window == 0 {
			view.pid, view.window = findAppWindow(view.app)
		}
		if view.window != 0 {
			if _, err := d.call(map[string]any{"op": "still", "window": view.window, "file": view.file, "max": frameMax}); err != nil {
				// Window may have closed or app relaunched with a new pid/window.
				view.pid, view.window = findAppWindow(view.app)
			}
		}
		select {
		case <-view.stop:
			return
		case <-ticker.C:
		}
	}
}

// pidsForApp finds the processes whose executable is the app's own, handling
// paths that contain spaces. The one macOS started without arguments comes
// first; its helpers follow.
func pidsForApp(app string) []int {
	app = expand(strings.TrimSuffix(app, "/"))
	executable, ok := bundleExecutable(app)
	if !ok {
		return nil
	}
	path := filepath.Join(app, "Contents", "MacOS", executable)

	out, err := exec.Command("ps", "-Ao", "pid=,command=").Output()
	if err != nil {
		return nil
	}
	var plain, helpers []int
	for _, line := range strings.Split(string(out), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		idx := strings.IndexAny(trimmed, " \t")
		if idx <= 0 {
			continue
		}
		pid, err := strconv.Atoi(trimmed[:idx])
		if err != nil {
			continue
		}
		cmd := strings.TrimSpace(trimmed[idx+1:])
		if cmd == path {
			plain = append(plain, pid)
		} else if strings.HasPrefix(cmd, path+" ") {
			helpers = append(helpers, pid)
		}
	}
	return append(plain, helpers...)
}

// frontWindow is the app's primary on-screen window (normal layer 0 first,
// falling back to popovers / floating panels like menu bar apps), or 0.
func frontWindow(pid int) int {
	response, err := driver{path: driverSocket()}.call(map[string]any{"op": "windows", "pid": pid, "layer": nil})
	if err != nil {
		return 0
	}
	windows, _ := response["windows"].([]any)
	bestNormalID, bestNormalArea := 0, 0.0
	bestOverlayID, bestOverlayArea := 0, 0.0
	for _, entry := range windows {
		window, _ := entry.(map[string]any)
		if onScreen, _ := window["onScreen"].(bool); !onScreen {
			continue
		}
		idF, ok := window["id"].(float64)
		if !ok {
			continue
		}
		w, _ := window["width"].(float64)
		h, _ := window["height"].(float64)
		area := w * h
		layer, _ := window["layer"].(float64)
		if layer == 0 {
			if area > bestNormalArea {
				bestNormalArea = area
				bestNormalID = int(idF)
			}
		} else if w >= 40 && h >= 40 && area > bestOverlayArea {
			bestOverlayArea = area
			bestOverlayID = int(idF)
		}
	}
	if bestNormalID != 0 {
		return bestNormalID
	}
	return bestOverlayID
}
