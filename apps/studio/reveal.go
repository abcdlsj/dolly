package main

import (
	"sync"
	"sync/atomic"
	"time"
)

// windowShouldActivateApp reports whether showing the named window should force
// Dolly to become the active foreground application. Floating overlays (glance,
// tray) must not hijack focus from the app being filmed.
func windowShouldActivateApp(label string) bool {
	return label == "main" || label == "settings"
}

// windowShouldFocus reports whether showing the named window should take key focus.
// The glance HUD floats while another app is frontmost and stays non-activating.
func windowShouldFocus(label string) bool {
	return label != "glance"
}

type windowRevealer struct {
	revealed atomic.Bool
	onReveal func()

	mu    sync.Mutex
	timer *time.Timer
}

func newWindowRevealer(onReveal func()) *windowRevealer {
	return &windowRevealer{onReveal: onReveal}
}

func (r *windowRevealer) reveal() bool {
	if r == nil || !r.revealed.CompareAndSwap(false, true) {
		return false
	}
	r.stop()
	if r.onReveal != nil {
		r.onReveal()
	}
	return true
}

func (r *windowRevealer) scheduleFallback(delay time.Duration) {
	if r == nil || r.revealed.Load() {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.revealed.Load() {
		return
	}
	if r.timer != nil {
		r.timer.Stop()
	}
	r.timer = time.AfterFunc(delay, func() {
		r.reveal()
	})
}

func (r *windowRevealer) stop() {
	if r == nil {
		return
	}
	r.mu.Lock()
	timer := r.timer
	r.timer = nil
	r.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
}
