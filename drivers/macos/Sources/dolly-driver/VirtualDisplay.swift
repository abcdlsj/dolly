import AppKit
import CoreGraphics
import Foundation
import ObjectiveC

/// Manages macOS virtual displays via CoreGraphics' `CGVirtualDisplay` runtime
/// classes (no kext or SIP changes required). Virtual displays stay alive as
/// long as the `dolly-driver` service process holds references to them, giving
/// Dolly a clean off-screen stage with an optional solid/gradient backdrop.
enum VirtualDisplays {
    private final class Entry {
        let display: NSObject
        let displayID: CGDirectDisplayID
        let name: String
        let width: Int
        let height: Int
        let scale: Int
        var backdropWindow: NSWindow?

        init(display: NSObject, displayID: CGDirectDisplayID, name: String, width: Int, height: Int, scale: Int) {
            self.display = display
            self.displayID = displayID
            self.name = name
            self.width = width
            self.height = height
            self.scale = scale
        }
    }

    private static let lock = NSLock()
    private static var active: [CGDirectDisplayID: Entry] = [:]
    private static var nextSerial: UInt32 = 100

    /// Lists every active macOS display (physical + virtual), with global CG
    /// bounds (origin at main display top-left) and backing scale factor.
    static func list() -> [[String: Any]] {
        var count: UInt32 = 0
        CGGetOnlineDisplayList(0, nil, &count)
        guard count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        CGGetOnlineDisplayList(count, &ids, &count)

        lock.lock()
        let virtualIDs = Set(active.keys)
        let virtualMeta = active.mapValues { ($0.name, $0.scale) }
        lock.unlock()

        let mainID = CGMainDisplayID()
        return ids.prefix(Int(count)).map { id in
            let bounds = CGDisplayBounds(id)
            let mode = CGDisplayCopyDisplayMode(id)
            let pixelW = mode?.pixelWidth ?? Int(bounds.width)
            let scale = bounds.width > 0 ? max(1, Int((Double(pixelW) / Double(bounds.width)).rounded())) : 1
            let isVirtual = virtualIDs.contains(id)
            let name = virtualMeta[id]?.0 ?? (id == mainID ? "Main Display" : "Display \(id)")
            return [
                "id": Int(id),
                "name": name,
                "x": Double(bounds.origin.x),
                "y": Double(bounds.origin.y),
                "width": Double(bounds.width),
                "height": Double(bounds.height),
                "scale": isVirtual ? (virtualMeta[id]?.1 ?? scale) : scale,
                "main": id == mainID,
                "virtual": isVirtual,
            ]
        }
    }

    /// Creates a new HiDPI (or 1x) virtual display hosted by this process.
    static func create(name: String, width: Int, height: Int, scale: Int) throws -> [String: Any] {
        guard width >= 320, height >= 240, width <= 7680, height <= 4320 else {
            throw Failure("virtual display size must be between 320x240 and 7680x4320", code: .usage)
        }
        let hiDPI = scale >= 2
        let pixelWidth = hiDPI ? width * 2 : width
        let pixelHeight = hiDPI ? height * 2 : height

        guard let descCls = NSClassFromString("CGVirtualDisplayDescriptor") as? NSObject.Type,
              let setCls = NSClassFromString("CGVirtualDisplaySettings") as? NSObject.Type,
              let modeCls = NSClassFromString("CGVirtualDisplayMode") as? NSObject.Type,
              let dispCls = NSClassFromString("CGVirtualDisplay") as? NSObject.Type else {
            throw Failure("CGVirtualDisplay is unavailable on this macOS version", code: .failed)
        }

        lock.lock()
        nextSerial += 1
        let serial = nextSerial
        lock.unlock()

        let descriptor = descCls.init()
        descriptor.setValue(name, forKey: "name")
        descriptor.setValue(NSNumber(value: UInt32(pixelWidth)), forKey: "maxPixelsWide")
        descriptor.setValue(NSNumber(value: UInt32(pixelHeight)), forKey: "maxPixelsHigh")
        // Approximate 110 PPI physical size in mm so macOS picks crisp scaling.
        let mmW = Double(width) / 110.0 * 25.4
        let mmH = Double(height) / 110.0 * 25.4
        descriptor.setValue(NSValue(size: NSSize(width: mmW, height: mmH)), forKey: "sizeInMillimeters")
        descriptor.setValue(NSNumber(value: UInt32(0x1337)), forKey: "vendorID")
        descriptor.setValue(NSNumber(value: UInt32(0xD011)), forKey: "productID")
        descriptor.setValue(NSNumber(value: serial), forKey: "serialNum")
        descriptor.setValue(DispatchQueue.global(qos: .userInitiated), forKey: "queue")

        // Allocate and initialize `CGVirtualDisplay` with `-initWithDescriptor:`.
        let initSel = NSSelectorFromString("initWithDescriptor:")
        guard let display = allocInit(dispCls, selector: initSel, arg: descriptor) else {
            throw Failure("CGVirtualDisplay initWithDescriptor: returned nil", code: .failed)
        }

        // Build `CGVirtualDisplayMode` via `-initWithWidth:height:refreshRate:`.
        guard let mode = makeDisplayMode(modeCls, width: UInt(width), height: UInt(height), refreshRate: 60.0) else {
            throw Failure("CGVirtualDisplayMode initialization failed", code: .failed)
        }

        let settings = setCls.init()
        settings.setValue(NSNumber(value: hiDPI ? 1 : 0), forKey: "hiDPI")
        settings.setValue([mode], forKey: "modes")

        let applySel = NSSelectorFromString("applySettings:")
        guard applySettings(display, selector: applySel, settings: settings) else {
            throw Failure("CGVirtualDisplay applySettings: failed", code: .failed)
        }

        guard let idNum = display.value(forKey: "displayID") as? NSNumber else {
            throw Failure("CGVirtualDisplay produced no displayID", code: .failed)
        }
        let displayID = CGDirectDisplayID(idNum.uint32Value)
        guard displayID != 0 else {
            throw Failure("CGVirtualDisplay returned invalid displayID 0", code: .failed)
        }

        // Wait briefly for WindowServer to register the display's CG bounds.
        let deadline = Date().addingTimeInterval(2.0)
        var bounds = CGDisplayBounds(displayID)
        while Date() < deadline, (bounds.width <= 0 || bounds.height <= 0) {
            Thread.sleep(forTimeInterval: 0.05)
            bounds = CGDisplayBounds(displayID)
        }

        let entry = Entry(display: display, displayID: displayID, name: name, width: width, height: height, scale: hiDPI ? 2 : 1)
        lock.lock()
        active[displayID] = entry
        lock.unlock()

        let info: [String: Any] = [
            "id": Int(displayID),
            "name": name,
            "x": Double(bounds.origin.x),
            "y": Double(bounds.origin.y),
            "width": Double(bounds.width > 0 ? bounds.width : CGFloat(width)),
            "height": Double(bounds.height > 0 ? bounds.height : CGFloat(height)),
            "scale": hiDPI ? 2 : 1,
            "main": false,
            "virtual": true,
        ]
        return ["display": info, "displays": list()]
    }

    /// Destroys a specific virtual display, or all virtual displays when `id` is nil.
    static func destroy(id: Int?) -> [String: Any] {
        lock.lock()
        var removed = 0
        if let id {
            let key = CGDirectDisplayID(id)
            if let entry = active.removeValue(forKey: key) {
                entry.backdropWindow?.orderOut(nil)
                removed = 1
            }
        } else {
            removed = active.count
            for entry in active.values {
                entry.backdropWindow?.orderOut(nil)
            }
            active.removeAll()
        }
        lock.unlock()
        // Wait briefly for WindowServer to unplug the released virtual display.
        if removed > 0 { Thread.sleep(forTimeInterval: 0.4) }
        return ["destroyed": removed, "displays": list()]
    }

    // MARK: - Objective-C Runtime Bridges

    // `+alloc` returns a +1 Unmanaged pointer that `-init...` consumes and
    // returns as a single +1 owned object (`takeRetainedValue()` once).
    private static func allocInit(_ cls: AnyClass, selector: Selector, arg: AnyObject) -> NSObject? {
        typealias AllocFn = @convention(c) (AnyClass, Selector) -> UnsafeMutableRawPointer?
        typealias InitFn = @convention(c) (UnsafeMutableRawPointer, Selector, AnyObject) -> Unmanaged<AnyObject>?
        let allocSel = NSSelectorFromString("alloc")
        guard let allocMethod = class_getClassMethod(cls, allocSel),
              let initMethod = class_getInstanceMethod(cls, selector) else { return nil }
        let allocIMP = unsafeBitCast(method_getImplementation(allocMethod), to: AllocFn.self)
        let initIMP = unsafeBitCast(method_getImplementation(initMethod), to: InitFn.self)
        guard let raw = allocIMP(cls, allocSel),
              let initialized = initIMP(raw, selector, arg)?.takeRetainedValue() as? NSObject else { return nil }
        return initialized
    }

    private static func makeDisplayMode(_ cls: AnyClass, width: UInt, height: UInt, refreshRate: Double) -> NSObject? {
        typealias AllocFn = @convention(c) (AnyClass, Selector) -> UnsafeMutableRawPointer?
        typealias InitModeFn = @convention(c) (UnsafeMutableRawPointer, Selector, UInt, UInt, Double) -> Unmanaged<AnyObject>?
        let allocSel = NSSelectorFromString("alloc")
        let initSel = NSSelectorFromString("initWithWidth:height:refreshRate:")
        guard let allocMethod = class_getClassMethod(cls, allocSel),
              let initMethod = class_getInstanceMethod(cls, initSel) else { return nil }
        let allocIMP = unsafeBitCast(method_getImplementation(allocMethod), to: AllocFn.self)
        let initIMP = unsafeBitCast(method_getImplementation(initMethod), to: InitModeFn.self)
        guard let raw = allocIMP(cls, allocSel),
              let initialized = initIMP(raw, initSel, width, height, refreshRate)?.takeRetainedValue() as? NSObject else { return nil }
        return initialized
    }

    private static func applySettings(_ display: NSObject, selector: Selector, settings: NSObject) -> Bool {
        typealias ApplyFn = @convention(c) (AnyObject, Selector, AnyObject) -> Bool
        guard let method = class_getInstanceMethod(object_getClass(display), selector) else { return false }
        let imp = unsafeBitCast(method_getImplementation(method), to: ApplyFn.self)
        return imp(display, selector, settings)
    }
}
