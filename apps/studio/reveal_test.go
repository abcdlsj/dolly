package main

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestWindowActivationSemantics(t *testing.T) {
	if !windowShouldActivateApp("main") || !windowShouldActivateApp("settings") {
		t.Fatal("expected main and settings windows to activate the app")
	}
	if windowShouldActivateApp("glance") || windowShouldActivateApp("tray") {
		t.Fatal("expected glance and tray floating panels not to force-activate the app")
	}
	if windowShouldFocus("glance") {
		t.Fatal("expected glance HUD not to steal focus")
	}
	if !windowShouldFocus("main") || !windowShouldFocus("settings") || !windowShouldFocus("tray") {
		t.Fatal("expected main, settings, and tray windows to accept focus")
	}
}

func TestWindowRevealerReadyBeatsFallback(t *testing.T) {
	var calls atomic.Int32
	r := newWindowRevealer(func() { calls.Add(1) })
	r.scheduleFallback(120 * time.Millisecond)
	defer r.stop()

	if !r.reveal() {
		t.Fatal("expected first reveal to succeed")
	}
	if r.reveal() {
		t.Fatal("expected second reveal to be ignored")
	}
	time.Sleep(160 * time.Millisecond)
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected exactly one reveal callback, got %d", got)
	}
}

func TestWindowRevealerFallbackFiresWhenReadyMissing(t *testing.T) {
	done := make(chan struct{}, 1)
	r := newWindowRevealer(func() {
		select {
		case done <- struct{}{}:
		default:
		}
	})
	defer r.stop()

	r.scheduleFallback(25 * time.Millisecond)
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("expected fallback timer to reveal main window")
	}
}

func TestWindowRevealerConcurrentRevealRunsOnce(t *testing.T) {
	var calls atomic.Int32
	r := newWindowRevealer(func() { calls.Add(1) })

	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r.reveal()
		}()
	}
	wg.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected single reveal callback, got %d", got)
	}
}
