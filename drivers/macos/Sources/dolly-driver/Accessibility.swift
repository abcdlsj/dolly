import AppKit
import ApplicationServices
import Foundation

/// Control discovery and pressing through the accessibility tree: the route
/// for controls a click cannot reach (menu items, toolbar buttons, rows
/// behind a hover), for verifying that a label exists before filming it, and
/// for reading a window's controls so an agent can aim at them.
enum Accessibility {
    static func trusted() -> Bool {
        AXIsProcessTrusted()
    }

    /// Asks macOS to show the Accessibility prompt for this binary.
    static func requestTrust() {
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
    }

    /// Presses the first match and returns its description.
    static func press(pid: pid_t, label: String) throws -> String {
        guard let element = matches(pid: pid, label: label).first else {
            throw Failure("no control labelled \"\(label)\" in pid \(pid)", code: .failed)
        }
        let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
        guard result == .success else {
            throw Failure("press \"\(label)\" failed with AXError \(result.rawValue)", code: .failed)
        }
        return describe(element)
    }

    /// Every element whose title, description, help or value equals `label`,
    /// case-insensitively.
    static func matches(pid: pid_t, label: String) -> [AXUIElement] {
        var found: [AXUIElement] = []
        walk(AXUIElementCreateApplication(pid), depth: 0, label: label.lowercased(), into: &found)
        return found
    }

    /// Brings an app forward through LaunchServices and Accessibility.
    /// `NSRunningApplication.activate` handles normal app bundles and Spaces;
    /// AX activation also handles raw binaries without an app bundle.
    static func activate(pid: pid_t) throws {
        let activatedByAppKit = NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps]) ?? false
        let app = AXUIElementCreateApplication(pid)
        let error = AXUIElementSetAttributeValue(
            app,
            kAXFrontmostAttribute as CFString,
            kCFBooleanTrue
        )
        guard error == .success || activatedByAppKit else {
            throw Failure("cannot focus pid \(pid): AXError \(error.rawValue)", code: .failed)
        }
    }

    /// Status-bar items (NSStatusBar / MenuBarExtra) owned by `pid`.
    /// Checks `AXExtrasMenuBar` first (where macOS puts right-side status items).
    static func menuBarItems(pid: pid_t) -> (elements: [AXUIElement], json: [[String: Any]]) {
        let app = AXUIElementCreateApplication(pid)
        var found: [AXUIElement] = []
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, "AXExtrasMenuBar" as CFString, &value) == .success,
           let extras = value {
            found = children(extras as! AXUIElement)
        }
        // Fallback: some LSUIElement apps expose status items on AXMenuBar directly when they have no main menu.
        if found.isEmpty,
           AXUIElementCopyAttributeValue(app, kAXMenuBarAttribute as CFString, &value) == .success,
           let bar = value {
            let items = children(bar as! AXUIElement).filter { element in
                guard let rect = frame(element) else { return false }
                return rect.width > 0 && rect.height > 0 && rect.minX > 200
            }
            found = items
        }
        var items: [[String: Any]] = []
        for (index, element) in found.enumerated() {
            var entry: [String: Any] = ["index": index]
            if let title = string(element, kAXTitleAttribute) { entry["title"] = title }
            if let desc = string(element, kAXDescriptionAttribute) { entry["description"] = desc }
            if let help = string(element, kAXHelpAttribute) { entry["help"] = help }
            if let rect = frame(element) {
                entry["frame"] = [Double(rect.minX), Double(rect.minY), Double(rect.width), Double(rect.height)]
                entry["center"] = [Double(rect.midX), Double(rect.midY)]
            }
            items.append(entry)
        }
        return (found, items)
    }

    /// Presses the app's menu bar status item (default index 0) to open its popover/menu.
    static func pressMenuBarItem(pid: pid_t, index: Int) throws -> [String: Any] {
        let (elements, items) = menuBarItems(pid: pid)
        guard index >= 0, index < elements.count else {
            throw Failure("no menu bar item at index \(index) for pid \(pid) (found \(elements.count))", code: .failed)
        }
        let element = elements[index]
        let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
        if result != .success {
            // Some custom NSStatusItem buttons ignore AXPress; fall back to clicking its frame centre.
            guard let rect = frame(element), rect.width > 0, rect.height > 0 else {
                throw Failure("press menu bar item \(index) failed with AXError \(result.rawValue)", code: .failed)
            }
            let center = CGPoint(x: rect.midX, y: rect.midY)
            _ = try Timeline.play([
                ["ms": 0.0, "type": "move", "x": Double(center.x), "y": Double(center.y)],
                ["ms": 20.0, "type": "down", "button": "left", "clicks": 1, "modifiers": []],
                ["ms": 60.0, "type": "up", "button": "left", "clicks": 1, "modifiers": []],
            ])
        }
        return ["items": items, "pressed": items[index]]
    }

    /// Every control AX exposes under a pid, for aiming a press when the exact
    /// label is unknown.
    static func controls(pid: pid_t, role: String) -> [String] {
        var found: [AXUIElement] = []
        collect(AXUIElementCreateApplication(pid), depth: 0, role: role, into: &found)
        return found.map(describe)
    }

    private static func collect(_ element: AXUIElement, depth: Int, role: String, into found: inout [AXUIElement]) {
        guard depth < 80, found.count < 400 else { return }
        if string(element, kAXRoleAttribute) == role { found.append(element) }
        for child in children(element) {
            collect(child, depth: depth + 1, role: role, into: &found)
        }
    }

    /// Resizes an app's main window: a film wants a big canvas so split panes
    /// still read.
    static func resize(pid: pid_t, width: Double, height: Double) throws {
        guard let window = mainWindow(pid: pid) else {
            throw Failure("no window for pid \(pid)", code: .failed)
        }
        var size = CGSize(width: width, height: height)
        guard let axial = AXValueCreate(.cgSize, &size) else {
            throw Failure("cannot build a size", code: .failed)
        }
        let result = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, axial)
        guard result == .success else {
            throw Failure("cannot resize window: AXError \(result.rawValue)", code: .failed)
        }
    }

    private static func mainWindow(pid: pid_t) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return nil }
        return windows.first
    }

    /// Moves an app's main window, so a recording can happen on a display
    /// nothing else is using.
    static func place(pid: pid_t, at point: CGPoint) throws {
        let app = AXUIElementCreateApplication(pid)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement],
              let window = windows.first else {
            throw Failure("no window for pid \(pid)", code: .failed)
        }
        var position = CGPoint(x: point.x, y: point.y)
        guard let axial = AXValueCreate(.cgPoint, &position) else {
            throw Failure("cannot build a point", code: .failed)
        }
        let result = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, axial)
        guard result == .success else {
            throw Failure("cannot move window: AXError \(result.rawValue)", code: .failed)
        }
    }

    /// The controls an agent can see and aim at, as a flat list: role, the
    /// texts AX exposes, actions and the frame in screen points. Plain
    /// containers are walked through but left out, so a window reads as its
    /// buttons, fields and labels rather than its layout groups. Centres and
    /// window fractions are computed in TypeScript (`placeControls`).
    static func tree(pid: pid_t, within window: CGRect, depth maxDepth: Int, limit: Int, menus: Bool) -> (nodes: [[String: Any]], truncated: Bool) {
        var nodes: [[String: Any]] = []
        var truncated = false
        var visited: [AXUIElement] = []

        func alreadyVisited(_ element: AXUIElement) -> Bool {
            if visited.contains(where: { CFEqual($0, element) }) { return true }
            visited.append(element)
            return false
        }

        func visit(_ element: AXUIElement, depth: Int, parent: Int?) {
            guard depth <= maxDepth else { return }
            guard nodes.count < limit else { truncated = true; return }
            if depth <= 2, alreadyVisited(element) { return }
            let role = string(element, kAXRoleAttribute) ?? ""
            if !menus, role == kAXMenuBarRole as String { return }

            var index = parent
            let frame = self.frame(element)
            let candidates: [(String, String?)] = [
                ("title", string(element, kAXTitleAttribute)),
                ("description", string(element, kAXDescriptionAttribute)),
                ("value", string(element, kAXValueAttribute)),
                ("help", string(element, kAXHelpAttribute)),
            ]
            let texts = candidates.compactMap { key, value in value.map { (key, String($0.prefix(120))) } }
            let actions = self.actions(element)
            let visible = frame.map { $0.width > 0 && $0.height > 0 && $0.intersects(window) } ?? false
            let interesting = !texts.isEmpty || !actions.isEmpty || Self.controlRoles.contains(role)

            if visible, interesting, role != kAXApplicationRole as String, let frame {
                var node: [String: Any] = [
                    "role": role,
                    "frame": [frame.minX, frame.minY, frame.width, frame.height].map { Double($0) },
                ]
                if let parent { node["parent"] = parent }
                if let subrole = string(element, kAXSubroleAttribute) { node["subrole"] = subrole }
                for (key, value) in texts { node[key] = value }
                if !actions.isEmpty { node["actions"] = actions }
                if bool(element, kAXEnabledAttribute) == false { node["enabled"] = false }
                if bool(element, kAXFocusedAttribute) == true { node["focused"] = true }
                index = nodes.count
                nodes.append(node)
            }
            for child in children(element) {
                visit(child, depth: depth + 1, parent: index)
                if nodes.count >= limit { truncated = true; return }
            }
        }

        let app = AXUIElementCreateApplication(pid)
        // Walk explicit AXWindows / AXFocusedWindow first: menubar popovers and
        // floating panels often appear in AXWindows even when omitted from AXChildren.
        var winRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &winRef) == .success,
           let axWindows = winRef as? [AXUIElement] {
            for w in axWindows {
                visit(w, depth: 1, parent: nil)
                if nodes.count >= limit { truncated = true; break }
            }
        }
        var focusedRef: CFTypeRef?
        if nodes.count < limit,
           AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef {
            visit(focused as! AXUIElement, depth: 1, parent: nil)
        }
        if nodes.count < limit {
            visit(app, depth: 0, parent: nil)
        }
        return (nodes, truncated)
    }

    private static let controlRoles: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton",
        "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXSlider",
        "AXLink", "AXTab", "AXRow", "AXCell", "AXImage", "AXStaticText",
        "AXDisclosureTriangle", "AXIncrementor", "AXColorWell", "AXSegmentedControl",
    ]

    private static func frame(_ element: AXUIElement) -> CGRect? {
        var position = CGPoint.zero
        var size = CGSize.zero
        guard let origin = axValue(element, kAXPositionAttribute),
              AXValueGetValue(origin, .cgPoint, &position),
              let extent = axValue(element, kAXSizeAttribute),
              AXValueGetValue(extent, .cgSize, &size) else { return nil }
        return CGRect(origin: position, size: size)
    }

    private static func axValue(_ element: AXUIElement, _ attribute: String) -> AXValue? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        return (value as! AXValue)
    }

    private static func bool(_ element: AXUIElement, _ attribute: String) -> Bool? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value as? Bool
    }

    /// Actions worth naming: scrolling into view and the context menu are on
    /// nearly everything and say nothing about what a control does.
    private static func actions(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success,
              let list = names as? [String] else { return [] }
        return list.filter { $0 != "AXScrollToVisible" && $0 != (kAXShowMenuAction as String) }
    }

    static func describe(_ element: AXUIElement) -> String {
        [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute]
            .compactMap { string(element, $0) }
            .joined(separator: " | ")
    }

    /// Up to 60 levels deep, capped at 8 hits: enough for a window's chrome,
    /// bounded so a huge tree cannot stall a recording.
    private static func walk(_ element: AXUIElement, depth: Int, label: String, into found: inout [AXUIElement]) {
        guard depth < 60, found.count < 8 else { return }
        let attributes = [
            kAXTitleAttribute,
            kAXDescriptionAttribute,
            kAXHelpAttribute,
            kAXValueAttribute,
        ]
        if attributes.contains(where: { string(element, $0)?.lowercased() == label }) {
            found.append(element)
            return
        }
        for child in children(element) {
            walk(child, depth: depth + 1, label: label, into: &found)
            if found.count >= 8 { return }
        }
    }

    private static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
              let text = value as? String, !text.isEmpty else { return nil }
        return text
    }

    private static func children(_ element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success,
              let list = value as? [AXUIElement] else { return [] }
        return list
    }
}
