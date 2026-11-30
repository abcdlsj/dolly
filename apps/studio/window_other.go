//go:build !darwin

package main

import (
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func attachWindowWebViewConfig(_ *application.App, _ *application.WebviewWindow, _ float64) func() {
	return func() {}
}

func showNativeWindow(window application.Window, label string, _ func(), _ time.Duration) {
	if window == nil {
		return
	}
	application.InvokeAsync(func() {
		if windowShouldActivateApp(label) {
			window.UnMinimise()
		}
		window.Show()
		if windowShouldFocus(label) {
			window.Focus()
		}
	})
}
