//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa -framework WebKit -framework QuartzCore

#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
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
		return 1;
	}
	DollyTrafficLightKeeper *keeper = [[DollyTrafficLightKeeper alloc] initWithWindow:window];
	objc_setAssociatedObject(window, &dollyTrafficLightKeeperKey, keeper, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
	[keeper release];
	return 1;
}

static NSWindowCollectionBehavior dollyFloatingPanelCollectionBehavior(void) {
	return NSWindowCollectionBehaviorCanJoinAllSpaces |
		NSWindowCollectionBehaviorFullScreenAuxiliary |
		NSWindowCollectionBehaviorStationary |
		NSWindowCollectionBehaviorIgnoresCycle;
}

// Configures frameless floating panels (glance, tray) for transparent rounded
// backing, crisp shadow outline, fullscreen-space overlay, and snap show/hide.
static int dollyConfigureFramelessPanel(void *nsWindowPtr, double cornerRadius) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		if ([window animationBehavior] != NSWindowAnimationBehaviorNone) {
			[window setAnimationBehavior:NSWindowAnimationBehaviorNone];
		}
		if ([window isOpaque]) {
			[window setOpaque:NO];
		}
		[window setBackgroundColor:[NSColor clearColor]];
		if (![window hasShadow]) {
			[window setHasShadow:YES];
		}
		NSWindowCollectionBehavior desired = dollyFloatingPanelCollectionBehavior();
		if ([window collectionBehavior] != desired) {
			[window setCollectionBehavior:desired];
		}
		NSView *contentView = [window contentView];
		if (contentView && cornerRadius > 0.0) {
			if (![contentView wantsLayer]) {
				[contentView setWantsLayer:YES];
			}
			CALayer *layer = [contentView layer];
			if (layer) {
				layer.cornerRadius = (CGFloat)cornerRadius;
				layer.masksToBounds = YES;
#if MAC_OS_X_VERSION_MAX_ALLOWED >= 101500
				if (@available(macOS 10.15, *)) {
					layer.cornerCurve = kCACornerCurveCircular;
				}
#endif
			}
		}
		[window invalidateShadow];
		return 1;
	}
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

static BOOL dollyShouldSkipActivation(BOOL isVisible, BOOL appActive, BOOL winKey) {
	return !isVisible || (appActive && winKey);
}

static int dollyActivateWindow(void *nsWindowPtr) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		dollyInstallTrafficLightKeeper(window);
		if ([window isVisible] && [NSApp isActive] && [window isKeyWindow]) {
			return 0;
		}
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
		if (dollyShouldSkipActivation([window isVisible], [NSApp isActive], [window isKeyWindow])) {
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

static void dollyProbeFramelessPanelConfig(
	int *okOut,
	int *animNoneOut,
	int *hasAllSpacesOut,
	int *hasFullScreenAuxOut,
	int *hasStationaryOut,
	int *hasIgnoresCycleOut,
	int *opaqueOut,
	int *hasShadowOut,
	double *cornerRadiusOut,
	int *masksToBoundsOut,
	int *circularCurveOut,
	int *hiddenActivateOut
) {
	@autoreleasepool {
		NSPanel *panel = [[NSPanel alloc]
			initWithContentRect:NSMakeRect(0, 0, 300, 190)
			styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
			backing:NSBackingStoreBuffered
			defer:NO];
		[panel setCollectionBehavior:NSWindowCollectionBehaviorFullScreenPrimary];
		[panel setAnimationBehavior:NSWindowAnimationBehaviorDocumentWindow];
		[panel setOpaque:YES];
		[panel setHasShadow:NO];

		*okOut = dollyConfigureFramelessPanel((__bridge void *)panel, 12.0);
		NSWindowCollectionBehavior cb = [panel collectionBehavior];
		*animNoneOut = ([panel animationBehavior] == NSWindowAnimationBehaviorNone) ? 1 : 0;
		*hasAllSpacesOut = ((cb & NSWindowCollectionBehaviorCanJoinAllSpaces) != 0) ? 1 : 0;
		*hasFullScreenAuxOut = ((cb & NSWindowCollectionBehaviorFullScreenAuxiliary) != 0 &&
			(cb & NSWindowCollectionBehaviorFullScreenPrimary) == 0) ? 1 : 0;
		*hasStationaryOut = ((cb & NSWindowCollectionBehaviorStationary) != 0) ? 1 : 0;
		*hasIgnoresCycleOut = ((cb & NSWindowCollectionBehaviorIgnoresCycle) != 0) ? 1 : 0;
		*opaqueOut = [panel isOpaque] ? 1 : 0;
		*hasShadowOut = [panel hasShadow] ? 1 : 0;

		CALayer *layer = [[panel contentView] layer];
		*cornerRadiusOut = layer ? (double)layer.cornerRadius : -1.0;
		*masksToBoundsOut = (layer && layer.masksToBounds) ? 1 : 0;
		*circularCurveOut = 1;
#if MAC_OS_X_VERSION_MAX_ALLOWED >= 101500
		if (@available(macOS 10.15, *)) {
			*circularCurveOut = (layer && [layer.cornerCurve isEqualToString:kCACornerCurveCircular]) ? 1 : 0;
		}
#endif
		*hiddenActivateOut = dollyActivateWindowIfVisible((__bridge void *)panel);
		[panel release];
	}
}

static int dollyProbeShouldSkipActivation(int isVisible, int appActive, int winKey) {
	return dollyShouldSkipActivation(isVisible != 0, appActive != 0, winKey != 0) ? 1 : 0;
}
*/
import "C"

import (
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func configureFramelessPanel(nativeWindow unsafe.Pointer, cornerRadius float64) bool {
	if nativeWindow == nil {
		return false
	}
	return C.dollyConfigureFramelessPanel(nativeWindow, C.double(cornerRadius)) != 0
}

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

type framelessPanelProbeResult struct {
	ok             bool
	animNone       bool
	hasAllSpaces   bool
	hasFullScreen  bool
	hasStationary  bool
	hasIgnoreCycle bool
	opaque         bool
	hasShadow      bool
	cornerRadius   float64
	masksToBounds  bool
	circularCurve  bool
	hiddenActivate bool
}

func probeFramelessPanelConfig() framelessPanelProbeResult {
	var ok, animNone, allSpaces, fullScreen, stationary, ignoreCycle, opaque, hasShadow, masks, circular, hiddenAct C.int
	var radius C.double
	C.dollyProbeFramelessPanelConfig(&ok, &animNone, &allSpaces, &fullScreen, &stationary, &ignoreCycle, &opaque, &hasShadow, &radius, &masks, &circular, &hiddenAct)
	return framelessPanelProbeResult{
		ok:             ok != 0,
		animNone:       animNone != 0,
		hasAllSpaces:   allSpaces != 0,
		hasFullScreen:  fullScreen != 0,
		hasStationary:  stationary != 0,
		hasIgnoreCycle: ignoreCycle != 0,
		opaque:         opaque != 0,
		hasShadow:      hasShadow != 0,
		cornerRadius:   float64(radius),
		masksToBounds:  masks != 0,
		circularCurve:  circular != 0,
		hiddenActivate: hiddenAct != 0,
	}
}

func probeShouldSkipActivation(isVisible, appActive, winKey bool) bool {
	b2i := func(v bool) C.int {
		if v {
			return 1
		}
		return 0
	}
	return C.dollyProbeShouldSkipActivation(b2i(isVisible), b2i(appActive), b2i(winKey)) != 0
}

func attachWindowWebViewConfig(app *application.App, window *application.WebviewWindow, framelessCornerRadius float64) func() {
	var done atomic.Bool
	applyNow := func() {
		if window == nil {
			return
		}
		nw := window.NativeWindow()
		if nw == nil {
			return
		}
		if framelessCornerRadius > 0 {
			configureFramelessPanel(nw, framelessCornerRadius)
		}
		if done.Load() {
			return
		}
		found, _, _ := configureNativeWindowWebView(nw)
		if found {
			done.Store(true)
		}
	}
	tryConfigure := func() {
		if done.Load() && framelessCornerRadius <= 0 {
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

var (
	windowActivateGenMu sync.Mutex
	windowActivateGen   = map[string]uint64{}
)

func nextWindowActivateGen(label string) uint64 {
	windowActivateGenMu.Lock()
	defer windowActivateGenMu.Unlock()
	next := windowActivateGen[label] + 1
	windowActivateGen[label] = next
	return next
}

func isCurrentWindowActivateGen(label string, gen uint64) bool {
	windowActivateGenMu.Lock()
	defer windowActivateGenMu.Unlock()
	return windowActivateGen[label] == gen
}

func showNativeWindow(window application.Window, label string, ensureConfigured func(), followUpDelay time.Duration) {
	if window == nil {
		return
	}
	if windowShouldActivateApp(label) {
		gen := nextWindowActivateGen(label)
		application.InvokeAsync(func() {
			if ensureConfigured != nil {
				ensureConfigured()
			}
			window.UnMinimise()
			window.Show()
			activateNativeWindow(window.NativeWindow())
		})
		if followUpDelay > 0 {
			time.AfterFunc(followUpDelay, func() {
				if !isCurrentWindowActivateGen(label, gen) {
					return
				}
				application.InvokeAsync(func() {
					if !isCurrentWindowActivateGen(label, gen) {
						return
					}
					activateNativeWindowIfVisible(window.NativeWindow())
				})
			})
		}
		return
	}

	application.InvokeAsync(func() {
		if ensureConfigured != nil {
			ensureConfigured()
		}
		if !windowShouldFocus(label) {
			// Order non-activating HUDs (glance) directly without calling window.Show() first.
			if !orderFrontWithoutActivating(window.NativeWindow()) {
				window.Show()
			}
			return
		}
		window.Show()
		window.Focus()
	})
}
