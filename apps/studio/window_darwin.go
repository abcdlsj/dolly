//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa -framework WebKit

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <objc/message.h>
#import <objc/runtime.h>

static WKWebView *dollyFindWebViewInView(NSView *view) {
	if (!view) {
		return nil;
	}
	if ([view isKindOfClass:[WKWebView class]]) {
		return (WKWebView *)view;
	}
	for (NSView *sub in [view subviews]) {
		WKWebView *found = dollyFindWebViewInView(sub);
		if (found) {
			return found;
		}
	}
	return nil;
}

static WKWebView *dollyFindWebView(NSWindow *window) {
	if (!window) {
		return nil;
	}
	SEL webViewSel = NSSelectorFromString(@"webView");
	if ([window respondsToSelector:webViewSel]) {
		id candidate = ((id (*)(id, SEL))objc_msgSend)(window, webViewSel);
		if ([candidate isKindOfClass:[WKWebView class]]) {
			return (WKWebView *)candidate;
		}
	}
	return dollyFindWebViewInView([window contentView]);
}

// Disables WebKit's default 60fps cap on ProMotion displays so Studio previews
// and timeline interactions run at native 120Hz. Missing SPI degrades cleanly.
static int dollyDisable60FPSCapOnPreferences(WKPreferences *prefs) {
	if (!prefs) {
		return 0;
	}
	NSString *targetKey = @"PreferPageRenderingUpdatesNear60FPSEnabled";
	SEL keySel = NSSelectorFromString(@"key");

	struct {
		NSString *listSelName;
		NSString *setSelName;
	} variants[2] = {
		{ @"_features", @"_setEnabled:forFeature:" },
		{ @"_experimentalFeatures", @"_setEnabled:forExperimentalFeature:" },
	};

	Class prefsClass = [WKPreferences class];
	for (int i = 0; i < 2; i++) {
		SEL listSel = NSSelectorFromString(variants[i].listSelName);
		SEL setSel = NSSelectorFromString(variants[i].setSelName);
		if (![prefsClass respondsToSelector:listSel] || ![prefs respondsToSelector:setSel]) {
			continue;
		}
		NSArray *features = ((id (*)(id, SEL))objc_msgSend)(prefsClass, listSel);
		if (![features isKindOfClass:[NSArray class]]) {
			continue;
		}
		for (id feature in features) {
			if (![feature respondsToSelector:keySel]) {
				continue;
			}
			id key = ((id (*)(id, SEL))objc_msgSend)(feature, keySel);
			if ([key isKindOfClass:[NSString class]] && [(NSString *)key isEqualToString:targetKey]) {
				((void (*)(id, SEL, BOOL, id))objc_msgSend)(prefs, setSel, NO, feature);
				return 1;
			}
		}
	}
	return 0;
}

static int dollyDisableWebViewOverscroll(WKWebView *webView) {
	if (!webView) {
		return 0;
	}
	webView.allowsBackForwardNavigationGestures = NO;
	webView.allowsMagnification = NO;

	int applied = 0;
	NSString *selectors[3] = {
		@"_setRubberBandingEnabled:",
		@"_setAlwaysBounceVertical:",
		@"_setAlwaysBounceHorizontal:",
	};
	for (int i = 0; i < 3; i++) {
		SEL sel = NSSelectorFromString(selectors[i]);
		if ([webView respondsToSelector:sel]) {
			((void (*)(id, SEL, BOOL))objc_msgSend)(webView, sel, NO);
			applied++;
		}
	}
	return applied;
}

static const CGFloat dollyHeaderHeight = 52.0;
static const CGFloat dollyTrafficLightLeft = 16.0;

// Aligns native traffic lights on Dolly's 52px header axis for titled windows (main & settings)
// without attaching an NSToolbar (which inflates window corners on macOS 26). Frameless windows
// (glance, tray) return 0 cleanly.
static int dollyAlignTrafficLights(NSWindow *window, CGFloat headerHeight, CGFloat leftInset) {
	if (!window) {
		return 0;
	}
	NSWindowStyleMask mask = [window styleMask];
	if ((mask & NSWindowStyleMaskTitled) == 0 || (mask & NSWindowStyleMaskFullScreen) != 0) {
		return 0;
	}
	NSButton *closeBtn = [window standardWindowButton:NSWindowCloseButton];
	NSButton *miniBtn = [window standardWindowButton:NSWindowMiniaturizeButton];
	NSButton *zoomBtn = [window standardWindowButton:NSWindowZoomButton];
	if (!closeBtn || !miniBtn || !zoomBtn) {
		return 0;
	}
	NSView *titlebarView = [closeBtn superview];
	NSView *container = [titlebarView superview];
	NSView *themeFrame = [container superview];
	if (!titlebarView || !container || !themeFrame) {
		return 0;
	}

	NSRect cFrame = [container frame];
	NSRect tfBounds = [themeFrame bounds];
	NSRect closeFrame = [closeBtn frame];
	if (cFrame.size.height <= 0 || closeFrame.size.height <= 0) {
		return 0;
	}

	CGFloat targetH = headerHeight;
	CGFloat targetOriginY = tfBounds.size.height - targetH;
	if (fabs(cFrame.origin.y - targetOriginY) > 0.5 || fabs(cFrame.size.height - targetH) > 0.5) {
		cFrame.origin.y = targetOriginY;
		cFrame.size.height = targetH;
		[container setFrame:cFrame];
	}

	NSRect tbBounds = [titlebarView bounds];
	CGFloat topInset = floor((headerHeight - closeFrame.size.height) / 2.0 + 0.5);
	CGFloat targetY = round(tbBounds.size.height - topInset - closeFrame.size.height);
	CGFloat pitch = [miniBtn frame].origin.x - closeFrame.origin.x;
	if (pitch <= 0) {
		pitch = 20.0;
	}
	NSButton *buttons[3] = { closeBtn, miniBtn, zoomBtn };
	for (int i = 0; i < 3; i++) {
		NSRect bf = [buttons[i] frame];
		CGFloat targetX = leftInset + pitch * i;
		if (fabs(bf.origin.x - targetX) > 0.5 || fabs(bf.origin.y - targetY) > 0.5) {
			bf.origin.x = targetX;
			bf.origin.y = targetY;
			[buttons[i] setFrame:bf];
		}
	}
	return 1;
}

@interface DollyTrafficLightKeeper : NSObject {
	NSWindow *_window; // non-owning; associated object releases with window
	BOOL _applying;
}
- (instancetype)initWithWindow:(NSWindow *)window;
@end

@implementation DollyTrafficLightKeeper
- (instancetype)initWithWindow:(NSWindow *)window {
	self = [super init];
	if (self) {
		_window = window;
		NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
		NSArray<NSNotificationName> *names = @[
			NSWindowDidResizeNotification,
			NSWindowDidEndLiveResizeNotification,
			NSWindowDidBecomeKeyNotification,
			NSWindowDidResignKeyNotification,
			NSWindowDidExitFullScreenNotification,
			NSWindowDidDeminiaturizeNotification,
		];
		for (NSNotificationName name in names) {
			[nc addObserver:self selector:@selector(realign:) name:name object:window];
		}
		NSView *container = [[[window standardWindowButton:NSWindowCloseButton] superview] superview];
		if (container) {
			[container setPostsFrameChangedNotifications:YES];
			[nc addObserver:self selector:@selector(realign:) name:NSViewFrameDidChangeNotification object:container];
		}
		[self realign:nil];
	}
	return self;
}

- (void)dealloc {
	[[NSNotificationCenter defaultCenter] removeObserver:self];
	[super dealloc];
}

- (void)realign:(NSNotification *)note {
	(void)note;
	if (_applying) {
		return;
	}
	NSWindow *win = _window;
	if (!win) {
		return;
	}
	_applying = YES;
	dollyAlignTrafficLights(win, dollyHeaderHeight, dollyTrafficLightLeft);
	_applying = NO;
}
@end

static char dollyTrafficLightKeeperKey;

static int dollyInstallTrafficLightKeeper(NSWindow *window) {
	if (!window || ([window styleMask] & NSWindowStyleMaskTitled) == 0) {
		return 0;
	}
	if (![window standardWindowButton:NSWindowCloseButton]) {
		return 0;
	}
	DollyTrafficLightKeeper *existing = objc_getAssociatedObject(window, &dollyTrafficLightKeeperKey);
	if (existing) {
		[existing realign:nil];
		return 1;
	}
	DollyTrafficLightKeeper *keeper = [[DollyTrafficLightKeeper alloc] initWithWindow:window];
	objc_setAssociatedObject(window, &dollyTrafficLightKeeperKey, keeper, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
	[keeper release];
	return 1;
}

static int dollyConfigureNativeWindowWebView(void *nsWindowPtr, int *refreshUnlockedOut, int *overscrollAppliedOut) {
	if (refreshUnlockedOut) *refreshUnlockedOut = 0;
	if (overscrollAppliedOut) *overscrollAppliedOut = 0;
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		dollyInstallTrafficLightKeeper(window);
		WKWebView *webView = dollyFindWebView(window);
		if (!webView) {
			return 0;
		}
		int unlocked = dollyDisable60FPSCapOnPreferences(webView.configuration.preferences);
		int overscroll = dollyDisableWebViewOverscroll(webView);
		if (refreshUnlockedOut) *refreshUnlockedOut = unlocked;
		if (overscrollAppliedOut) *overscrollAppliedOut = overscroll;
		return 1;
	}
}

static void dollyActivateApp(void) {
	if ([NSApp respondsToSelector:@selector(activate)]) {
		[NSApp activate];
	} else {
		[NSApp activateIgnoringOtherApps:YES];
	}
}

static int dollyActivateWindow(void *nsWindowPtr) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		dollyInstallTrafficLightKeeper(window);
		dollyActivateApp();
		[window makeKeyAndOrderFront:nil];
		return 1;
	}
}

static int dollyActivateWindowIfVisible(void *nsWindowPtr) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		if (![window isVisible]) {
			return 0;
		}
		dollyActivateApp();
		[window makeKeyAndOrderFront:nil];
		return 1;
	}
}

// Orders floating HUD panels (such as glance) to front without stealing focus
// from whichever application Dolly is filming.
static int dollyOrderFrontWithoutActivating(void *nsWindowPtr) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		[window orderFrontRegardless];
		return 1;
	}
}

static int dollyReadBoolSelector(id obj, NSString *selName) {
	if (!obj) {
		return -1;
	}
	SEL sel = NSSelectorFromString(selName);
	if (![obj respondsToSelector:sel]) {
		return -1;
	}
	return ((BOOL (*)(id, SEL))objc_msgSend)(obj, sel) ? 1 : 0;
}

static int dollyRead60FPSCapOnPreferences(WKPreferences *prefs) {
	if (!prefs) {
		return -1;
	}
	NSString *targetKey = @"PreferPageRenderingUpdatesNear60FPSEnabled";
	SEL keySel = NSSelectorFromString(@"key");
	struct {
		NSString *listSelName;
		NSString *isSelName;
	} variants[2] = {
		{ @"_features", @"_isEnabledForFeature:" },
		{ @"_experimentalFeatures", @"_isEnabledForExperimentalFeature:" },
	};
	Class prefsClass = [WKPreferences class];
	for (int i = 0; i < 2; i++) {
		SEL listSel = NSSelectorFromString(variants[i].listSelName);
		SEL isSel = NSSelectorFromString(variants[i].isSelName);
		if (![prefsClass respondsToSelector:listSel] || ![prefs respondsToSelector:isSel]) {
			continue;
		}
		NSArray *features = ((id (*)(id, SEL))objc_msgSend)(prefsClass, listSel);
		if (![features isKindOfClass:[NSArray class]]) {
			continue;
		}
		for (id feature in features) {
			if (![feature respondsToSelector:keySel]) {
				continue;
			}
			id key = ((id (*)(id, SEL))objc_msgSend)(feature, keySel);
			if ([key isKindOfClass:[NSString class]] && [(NSString *)key isEqualToString:targetKey]) {
				return ((BOOL (*)(id, SEL, id))objc_msgSend)(prefs, isSel, feature) ? 1 : 0;
			}
		}
	}
	return -1;
}

static void dollyProbe60FPSCapToggle(int *beforeOut, int *afterOut, int *okOut) {
	@autoreleasepool {
		WKPreferences *prefs = [[WKPreferences alloc] init];
		*beforeOut = dollyRead60FPSCapOnPreferences(prefs);
		*okOut = dollyDisable60FPSCapOnPreferences(prefs);
		*afterOut = dollyRead60FPSCapOnPreferences(prefs);
		[prefs release];
	}
}

static void dollyProbeWebViewOverscrollDisable(
	int *rbBefore, int *rbAfter,
	int *bvBefore, int *bvAfter,
	int *bhBefore, int *bhAfter,
	int *appliedOut
) {
	@autoreleasepool {
		WKWebView *webView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 320, 240)];
		*rbBefore = dollyReadBoolSelector(webView, @"_rubberBandingEnabled");
		*bvBefore = dollyReadBoolSelector(webView, @"_alwaysBounceVertical");
		*bhBefore = dollyReadBoolSelector(webView, @"_alwaysBounceHorizontal");
		*appliedOut = dollyDisableWebViewOverscroll(webView);
		*rbAfter = dollyReadBoolSelector(webView, @"_rubberBandingEnabled");
		*bvAfter = dollyReadBoolSelector(webView, @"_alwaysBounceVertical");
		*bhAfter = dollyReadBoolSelector(webView, @"_alwaysBounceHorizontal");
		[webView release];
	}
}

static void dollyProbeActivationSelectors(int *appRespondsOut, int *winRespondsOut) {
	BOOL hasActivate = [[NSApplication class] instancesRespondToSelector:@selector(activate)] ||
		[[NSApplication class] instancesRespondToSelector:@selector(activateIgnoringOtherApps:)];
	*appRespondsOut = hasActivate ? 1 : 0;
	*winRespondsOut = [[NSWindow class] instancesRespondToSelector:@selector(makeKeyAndOrderFront:)] ? 1 : 0;
}

static void dollyProbeTrafficLightAlignment(
	double *centerYOut,
	double *leftOut,
	double *containerTopGapOut,
	double *pitchOut,
	double *afterResizeCenterYOut,
	int *titledAlignedOut,
	int *framelessAlignedOut
) {
	@autoreleasepool {
		NSWindow *w = [[NSWindow alloc]
			initWithContentRect:NSMakeRect(0, 0, 1280, 800)
			styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView)
			backing:NSBackingStoreBuffered
			defer:NO];
		w.titlebarAppearsTransparent = YES;
		w.titleVisibility = NSWindowTitleHidden;
		[w layoutIfNeeded];
		*titledAlignedOut = dollyInstallTrafficLightKeeper(w);
		NSButton *closeBtn = [w standardWindowButton:NSWindowCloseButton];
		NSButton *miniBtn = [w standardWindowButton:NSWindowMiniaturizeButton];
		NSView *container = [[closeBtn superview] superview];
		NSView *themeFrame = [container superview];
		NSRect cFrame = [container frame];
		NSRect tfBounds = [themeFrame bounds];
		*containerTopGapOut = (double)(tfBounds.size.height - (cFrame.origin.y + cFrame.size.height));
		NSRect btnInWin = [closeBtn convertRect:[closeBtn bounds] toView:nil];
		*centerYOut = (double)(w.frame.size.height - (btnInWin.origin.y + btnInWin.size.height / 2.0));
		*leftOut = (double)btnInWin.origin.x;
		*pitchOut = (double)([miniBtn frame].origin.x - [closeBtn frame].origin.x);

		[w setFrame:NSMakeRect(0, 0, 960, 640) display:NO];
		[w layoutIfNeeded];
		NSRect afterWin = [closeBtn convertRect:[closeBtn bounds] toView:nil];
		*afterResizeCenterYOut = (double)(w.frame.size.height - (afterWin.origin.y + afterWin.size.height / 2.0));
		[w release];

		NSWindow *frameless = [[NSWindow alloc]
			initWithContentRect:NSMakeRect(0, 0, 300, 190)
			styleMask:NSWindowStyleMaskBorderless
			backing:NSBackingStoreBuffered
			defer:NO];
		*framelessAlignedOut = dollyInstallTrafficLightKeeper(frameless);
		[frameless release];
	}
}
*/
import "C"

import (
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func configureNativeWindowWebView(nativeWindow unsafe.Pointer) (found, refreshUnlocked bool, overscrollApplied int) {
	if nativeWindow == nil {
		return false, false, 0
	}
	var unlocked, overscroll C.int
	ok := C.dollyConfigureNativeWindowWebView(nativeWindow, &unlocked, &overscroll)
	return ok != 0, unlocked != 0, int(overscroll)
}

func activateNativeWindow(nativeWindow unsafe.Pointer) bool {
	if nativeWindow == nil {
		return false
	}
	return C.dollyActivateWindow(nativeWindow) != 0
}

func activateNativeWindowIfVisible(nativeWindow unsafe.Pointer) bool {
	if nativeWindow == nil {
		return false
	}
	return C.dollyActivateWindowIfVisible(nativeWindow) != 0
}

func orderFrontWithoutActivating(nativeWindow unsafe.Pointer) bool {
	if nativeWindow == nil {
		return false
	}
	return C.dollyOrderFrontWithoutActivating(nativeWindow) != 0
}

func probeHighRefreshRateToggle() (before, after int, ok bool) {
	var b, a, o C.int
	C.dollyProbe60FPSCapToggle(&b, &a, &o)
	return int(b), int(a), o != 0
}

type overscrollProbeResult struct {
	rubberBandBefore, rubberBandAfter int
	bounceVBefore, bounceVAfter       int
	bounceHBefore, bounceHAfter       int
	applied                           int
}

func probeWebViewOverscrollDisable() overscrollProbeResult {
	var rbB, rbA, bvB, bvA, bhB, bhA, applied C.int
	C.dollyProbeWebViewOverscrollDisable(&rbB, &rbA, &bvB, &bvA, &bhB, &bhA, &applied)
	return overscrollProbeResult{
		rubberBandBefore: int(rbB),
		rubberBandAfter:  int(rbA),
		bounceVBefore:    int(bvB),
		bounceVAfter:     int(bvA),
		bounceHBefore:    int(bhB),
		bounceHAfter:     int(bhA),
		applied:          int(applied),
	}
}

func probeActivationSelectors() (appResponds, winResponds bool) {
	var appOK, winOK C.int
	C.dollyProbeActivationSelectors(&appOK, &winOK)
	return appOK != 0, winOK != 0
}

type trafficLightProbeResult struct {
	centerY            float64
	left               float64
	containerTopGap    float64
	pitch              float64
	afterResizeCenterY float64
	titledAligned      bool
	framelessAligned   bool
}

func probeTrafficLightAlignment() trafficLightProbeResult {
	var cy, l, g, p, rcy C.double
	var titledOK, framelessOK C.int
	C.dollyProbeTrafficLightAlignment(&cy, &l, &g, &p, &rcy, &titledOK, &framelessOK)
	return trafficLightProbeResult{
		centerY:            float64(cy),
		left:               float64(l),
		containerTopGap:    float64(g),
		pitch:              float64(p),
		afterResizeCenterY: float64(rcy),
		titledAligned:      titledOK != 0,
		framelessAligned:   framelessOK != 0,
	}
}

func attachWindowWebViewConfig(app *application.App, window *application.WebviewWindow) func() {
	var done atomic.Bool
	applyNow := func() {
		if done.Load() || window == nil {
			return
		}
		found, _, _ := configureNativeWindowWebView(window.NativeWindow())
		if found {
			done.Store(true)
		}
	}
	tryConfigure := func() {
		if done.Load() {
			return
		}
		application.InvokeAsync(applyNow)
	}
	app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		tryConfigure()
	})
	window.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) {
		tryConfigure()
	})
	return applyNow
}

func showNativeWindow(window application.Window, label string, ensureConfigured func(), followUpDelay time.Duration) {
	if window == nil {
		return
	}
	application.InvokeAsync(func() {
		if ensureConfigured != nil {
			ensureConfigured()
		}
		if windowShouldActivateApp(label) {
			window.UnMinimise()
			window.Show()
			activateNativeWindow(window.NativeWindow())
			window.Focus()
			return
		}
		window.Show()
		if windowShouldFocus(label) {
			window.Focus()
			return
		}
		orderFrontWithoutActivating(window.NativeWindow())
	})
	if windowShouldActivateApp(label) && followUpDelay > 0 {
		time.AfterFunc(followUpDelay, func() {
			application.InvokeAsync(func() {
				activateNativeWindowIfVisible(window.NativeWindow())
			})
		})
	}
}
