import AppKit
import AVFoundation
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit

/// Window-only capture. Uses ScreenCaptureKit + hardware H.264 AVAssetWriter
/// for reliable, constant-duration, high-FPS window video (at any window layer,
/// including menu bar popovers) with optional cursor, and `screencapture` for
/// fast single-frame stills.
enum Capture {
    /// One window recorded as video via ScreenCaptureKit + AVAssetWriter.
    /// Keeps crisp native display scale, captures cursor by default so hover
    /// and drag interactions are visible, and repeats the last frame during
    /// static holds so the output duration always matches `seconds`.
    static func video(
        windowID: Int,
        file: URL,
        seconds: Double,
        cursor: Bool = true,
        fps: Int = 60,
        readyFile: URL? = nil
    ) throws -> [String: Any] {
        guard seconds > 0 else {
            throw Failure("duration must be positive", code: .usage)
        }
        try requireScreenUnlocked()
        guard CGPreflightScreenCaptureAccess() else {
            throw Failure("Screen Recording is not granted to dolly-driver; grant it in System Settings > Privacy & Security > Screen Recording", code: .untrusted)
        }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: file.path) {
            try FileManager.default.removeItem(at: file)
        }
        if let readyFile, FileManager.default.fileExists(atPath: readyFile.path) {
            try? FileManager.default.removeItem(at: readyFile)
        }

        let scWindow = try findSCWindow(windowID: windowID)
        let scale = scaleFor(cgFrame: scWindow.frame)
        let width = max(2, Int((scWindow.frame.width * scale).rounded()) & ~1)
        let height = max(2, Int((scWindow.frame.height * scale).rounded()) & ~1)
        let targetFPS = max(1, min(fps, 120))

        let recorder = try WindowVideoRecorder(
            window: scWindow,
            file: file,
            width: width,
            height: height,
            fps: targetFPS,
            cursor: cursor,
            readyFile: readyFile
        )
        let stats = try recorder.record(seconds: seconds)
        return [
            "started": milliseconds(stats.started),
            "pixels": [stats.width, stats.height],
            "frames": stats.frames,
            "duration": (stats.duration * 1000).rounded() / 1000,
        ]
    }

    /// One frame of one window, shadow left out so the image is exactly the
    /// window's frame at the display's scale, then fitted to `longest` pixels
    /// (0 keeps it): a model reads a smaller image just as well.
    static func still(windowID: Int, file: URL, longest: Int) throws -> [String: Any] {
        try requireScreenUnlocked()
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try run("/usr/sbin/screencapture", ["-l", String(windowID), "-o", "-x", "-t", "png", file.path],
                failure: "screencapture failed for window \(windowID); is Screen Recording granted?")
        guard FileManager.default.fileExists(atPath: file.path) else {
            throw Failure("screencapture wrote no file for window \(windowID)", code: .failed)
        }
        if longest > 0, let size = imageSize(file), max(size.width, size.height) > longest {
            try run("/usr/bin/sips", ["-Z", String(longest), file.path], failure: "sips could not resize \(file.path)")
        }
        guard let size = imageSize(file) else { throw Failure("cannot read \(file.path)", code: .failed) }
        return ["pixels": [size.width, size.height]]
    }

    /// Frames are written under their millisecond timestamp, so a cut can pick
    /// any span without re-encoding the whole take first.
    static func frames(
        windowID: Int,
        directory: URL,
        seconds: Double,
        loops: Int
    ) throws -> [String: Any] {
        let binary = URL(fileURLWithPath: "/usr/sbin/screencapture")
        guard FileManager.default.isExecutableFile(atPath: binary.path) else {
            throw Failure("screencapture is missing", code: .failed)
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

        let started = Date()
        let deadline = started.addingTimeInterval(seconds)
        let group = DispatchGroup()
        let counter = StampCounter()

        for _ in 0..<max(loops, 1) {
            DispatchQueue.global(qos: .userInitiated).async(group: group) {
                while Date() < deadline {
                    let stamp = counter.nextStamp()
                    let frame = directory.appendingPathComponent("\(stamp).png")
                    let process = Process()
                    process.executableURL = binary
                    process.arguments = ["-l", String(windowID), "-o", "-x", "-t", "png", frame.path]
                    process.standardError = FileHandle.nullDevice
                    process.standardOutput = FileHandle.nullDevice
                    try? process.run()
                    process.waitUntilExit()
                    if process.terminationStatus == 0, FileManager.default.fileExists(atPath: frame.path) {
                        counter.increment()
                    }
                }
            }
        }
        group.wait()

        let duration = Date().timeIntervalSince(started)
        return [
            "started": milliseconds(started),
            "frames": counter.value,
            "seconds": (duration * 1000).rounded() / 1000,
        ]
    }

    // MARK: - Helpers

    /// macOS refuses window capture and drops HID events while the lock screen
    /// is up; fail fast with a clear message instead of a silent empty take.
    private static func requireScreenUnlocked() throws {
        if let session = CGSessionCopyCurrentDictionary() as? [String: Any],
           let locked = session["CGSSessionScreenIsLocked"] as? Bool,
           locked {
            throw Failure("the Mac screen is locked; unlock the screen before capturing", code: .failed)
        }
    }

    private static func findSCWindow(windowID: Int) throws -> SCWindow {
        let sem = DispatchSemaphore(value: 0)
        var fetched: SCShareableContent?
        var fetchError: Error?
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
            fetched = content
            fetchError = error
            sem.signal()
        }
        if sem.wait(timeout: .now() + 10) != .success {
            throw Failure("timed out querying ScreenCaptureKit windows", code: .failed)
        }
        if let fetchError {
            throw Failure("ScreenCaptureKit failed: \(fetchError.localizedDescription)", code: .failed)
        }
        guard let window = fetched?.windows.first(where: { Int($0.windowID) == windowID }) else {
            throw Failure("no shareable window \(windowID); is the window visible?", code: .failed)
        }
        return window
    }

    /// Backing scale factor of the screen containing `cgFrame` (CG coordinates:
    /// top-left origin of the primary display).
    private static func scaleFor(cgFrame: CGRect) -> CGFloat {
        let screens = NSScreen.screens
        guard let primaryHeight = screens.first?.frame.height else {
            return NSScreen.main?.backingScaleFactor ?? 2
        }
        let center = CGPoint(x: cgFrame.midX, y: primaryHeight - cgFrame.midY)
        if let match = screens.first(where: { $0.frame.contains(center) }) {
            return match.backingScaleFactor
        }
        return NSScreen.main?.backingScaleFactor ?? 2
    }

    private static func imageSize(_ file: URL) -> (width: Int, height: Int)? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else { return nil }
        return (width, height)
    }

    private static func run(_ binary: String, _ arguments: [String], failure: String) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: binary)
        process.arguments = arguments
        let errors = Pipe()
        process.standardOutput = FileHandle.nullDevice
        process.standardError = errors
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            let said = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            throw Failure(said.isEmpty ? failure : "\(failure) (\(said))", code: .failed)
        }
    }

    private static func milliseconds(_ date: Date) -> Int {
        Int(date.timeIntervalSince1970 * 1000)
    }

    private final class StampCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        private var lastStamp = 0

        func nextStamp() -> Int {
            lock.lock()
            defer { lock.unlock() }
            let now = Int(Date().timeIntervalSince1970 * 1000)
            let stamp = max(now, lastStamp + 1)
            lastStamp = stamp
            return stamp
        }

        func increment() {
            lock.lock()
            count += 1
            lock.unlock()
        }

        var value: Int {
            lock.lock()
            defer { lock.unlock() }
            return count
        }
    }
}

// MARK: - ScreenCaptureKit Video Recorder

private final class WindowVideoRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let filter: SCContentFilter
    private let config: SCStreamConfiguration
    private let stream: SCStream
    private let queue = DispatchQueue(label: "dolly.capture.video")
    private let file: URL
    private let readyFile: URL?
    private let fps: Int

    private var writer: AVAssetWriter?
    private var input: AVAssetWriterInput?
    private var adaptor: AVAssetWriterInputPixelBufferAdaptor?
    private var encodedWidth: Int
    private var encodedHeight: Int

    private var startedAt: Date?
    private var firstSamplePTS: CMTime?
    private var lastWrittenPTS: CMTime = .invalid
    private var lastPixelBuffer: CVPixelBuffer?
    private var framesWritten = 0
    private var streamError: Error?
    private var finished = false

    init(window: SCWindow, file: URL, width: Int, height: Int, fps: Int, cursor: Bool, readyFile: URL? = nil) throws {
        self.file = file
        self.readyFile = readyFile
        self.fps = fps
        self.encodedWidth = width
        self.encodedHeight = height

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        config.showsCursor = cursor
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.scalesToFit = true
        config.queueDepth = 6

        self.filter = filter
        self.config = config
        self.stream = SCStream(filter: filter, configuration: config, delegate: nil)
        super.init()
        try self.stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.queue)
    }

    private func setupWriterIfNeeded(for pixelBuffer: CVPixelBuffer) -> Bool {
        if writer != nil { return true }
        let w = max(2, CVPixelBufferGetWidth(pixelBuffer) & ~1)
        let h = max(2, CVPixelBufferGetHeight(pixelBuffer) & ~1)
        self.encodedWidth = w
        self.encodedHeight = h

        do {
            let fileType: AVFileType = file.pathExtension.lowercased() == "mp4" ? .mp4 : .mov
            let assetWriter = try AVAssetWriter(outputURL: file, fileType: fileType)
            assetWriter.shouldOptimizeForNetworkUse = true

            let bitrate = min(max(w * h * 6, 8_000_000), 24_000_000)
            let settings: [String: Any] = [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: w,
                AVVideoHeightKey: h,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: bitrate,
                    AVVideoMaxKeyFrameIntervalKey: fps,
                ],
            ]
            let writerInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
            writerInput.expectsMediaDataInRealTime = true
            let bufferAttrs: [String: Any] = [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: w,
                kCVPixelBufferHeightKey as String: h,
                kCVPixelBufferIOSurfacePropertiesKey as String: [:],
            ]
            let pixelAdaptor = AVAssetWriterInputPixelBufferAdaptor(
                assetWriterInput: writerInput,
                sourcePixelBufferAttributes: bufferAttrs
            )
            guard assetWriter.canAdd(writerInput) else {
                streamError = Failure("cannot configure H.264 writer for \(w)x\(h)", code: .failed)
                return false
            }
            assetWriter.add(writerInput)
            guard assetWriter.startWriting() else {
                streamError = assetWriter.error ?? Failure("AVAssetWriter failed to start", code: .failed)
                return false
            }
            assetWriter.startSession(atSourceTime: .zero)
            self.writer = assetWriter
            self.input = writerInput
            self.adaptor = pixelAdaptor
            return true
        } catch {
            streamError = error
            return false
        }
    }

    func record(seconds: Double) throws -> (started: Date, width: Int, height: Int, frames: Int, duration: Double) {
        let startSem = DispatchSemaphore(value: 0)
        var startError: Error?
        stream.startCapture { error in
            startError = error
            startSem.signal()
        }
        if startSem.wait(timeout: .now() + 10) != .success {
            throw Failure("timed out starting ScreenCaptureKit stream", code: .failed)
        }
        if let startError {
            throw Failure("failed to start capture: \(startError.localizedDescription)", code: .failed)
        }

        // Seed an immediate initial frame so completely static windows still
        // record full-duration video even if SCStream only emits `.idle`.
        seedInitialFrameIfNeeded()
        if let readyFile {
            try? FileManager.default.createDirectory(at: readyFile.deletingLastPathComponent(), withIntermediateDirectories: true)
            let stamp = "\(Int(Date().timeIntervalSince1970 * 1000))\n"
            try? Data(stamp.utf8).write(to: readyFile, options: .atomic)
        }

        let wallStart = Date()
        // Emit heartbeat frames during static UI periods so the clip always
        // spans the full requested duration.
        let heartbeat = DispatchSource.makeTimerSource(queue: queue)
        heartbeat.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
        heartbeat.setEventHandler { [weak self] in
            self?.emitHeartbeat()
        }
        heartbeat.resume()

        let maxDeadline = wallStart.addingTimeInterval(seconds + 1.5)
        while Date() < maxDeadline {
            let elapsed: Double? = queue.sync {
                guard let s = self.startedAt else { return nil }
                return Date().timeIntervalSince(s)
            }
            if let elapsed, elapsed >= seconds { break }
            if elapsed == nil, Date().timeIntervalSince(wallStart) >= seconds { break }
            let remaining = elapsed.map { seconds - $0 } ?? 0.05
            Thread.sleep(forTimeInterval: min(max(remaining, 0.01), 0.05))
        }

        heartbeat.cancel()

        let stopSem = DispatchSemaphore(value: 0)
        stream.stopCapture { _ in stopSem.signal() }
        _ = stopSem.wait(timeout: .now() + 5)

        let summary: (started: Date, width: Int, height: Int, frames: Int, duration: Double, error: Error?, writer: AVAssetWriter?, input: AVAssetWriterInput?) = queue.sync {
            self.finished = true
            let origin = self.startedAt ?? wallStart
            let finalDuration = max(seconds, self.lastWrittenPTS.isValid ? self.lastWrittenPTS.seconds : 0)
            if let buffer = self.lastPixelBuffer,
               let writerInput = self.input,
               let pixelAdaptor = self.adaptor,
               writerInput.isReadyForMoreMediaData {
                let endPTS = CMTime(seconds: seconds, preferredTimescale: 600)
                if !self.lastWrittenPTS.isValid || CMTimeCompare(endPTS, self.lastWrittenPTS) > 0 {
                    if pixelAdaptor.append(buffer, withPresentationTime: endPTS) {
                        self.lastWrittenPTS = endPTS
                        self.framesWritten += 1
                    }
                }
            }
            return (origin, self.encodedWidth, self.encodedHeight, self.framesWritten, finalDuration, self.streamError, self.writer, self.input)
        }

        if let writerInput = summary.input, let assetWriter = summary.writer {
            writerInput.markAsFinished()
            let finishSem = DispatchSemaphore(value: 0)
            assetWriter.finishWriting { finishSem.signal() }
            _ = finishSem.wait(timeout: .now() + 15)
        }

        if let err = summary.error ?? summary.writer?.error {
            try? FileManager.default.removeItem(at: file)
            let ns = err as NSError
            let detail = "\(ns.domain) (\(ns.code)): \(ns.localizedDescription) \(ns.localizedFailureReason ?? "")"
            throw Failure("video capture failed: \(detail.trimmingCharacters(in: .whitespaces))", code: .failed)
        }
        guard summary.frames > 0,
              let attrs = try? FileManager.default.attributesOfItem(atPath: file.path),
              let size = attrs[.size] as? Int, size > 0 else {
            try? FileManager.default.removeItem(at: file)
            throw Failure("video capture produced 0 frames; is the window visible and on screen?", code: .failed)
        }
        return (summary.started, summary.width, summary.height, summary.frames, summary.duration)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, !finished, sampleBuffer.isValid else { return }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let statusRaw = attachments.first?[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRaw),
           status != .complete {
            return
        }
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        guard setupWriterIfNeeded(for: pixelBuffer),
              let writerInput = input,
              let pixelAdaptor = adaptor else { return }

        let samplePTS = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        let relativePTS: CMTime
        if let first = firstSamplePTS {
            let delta = CMTimeSubtract(samplePTS, first)
            relativePTS = CMTimeConvertScale(delta, timescale: 600, method: .default)
        } else {
            firstSamplePTS = samplePTS
            startedAt = Date()
            relativePTS = .zero
        }

        if let buffer = copyBuffer(pixelBuffer, width: encodedWidth, height: encodedHeight, pool: pixelAdaptor.pixelBufferPool) {
            if lastWrittenPTS.isValid, CMTimeCompare(relativePTS, lastWrittenPTS) <= 0 {
                lastPixelBuffer = buffer
                return
            }
            guard writerInput.isReadyForMoreMediaData else {
                lastPixelBuffer = buffer
                return
            }
            if pixelAdaptor.append(buffer, withPresentationTime: relativePTS) {
                lastWrittenPTS = relativePTS
                lastPixelBuffer = buffer
                framesWritten += 1
            }
        }
    }

    /// Copies a ScreenCaptureKit IOSurface buffer into an independent BGRA
    /// pixel buffer so SCStream can recycle its pool while we safely hold the
    /// last frame for static-UI heartbeats.
    private func copyBuffer(_ src: CVPixelBuffer, width: Int, height: Int, pool: CVPixelBufferPool?) -> CVPixelBuffer? {
        var dstOpt: CVPixelBuffer?
        if let pool, CVPixelBufferPoolCreatePixelBuffer(nil, pool, &dstOpt) == kCVReturnSuccess {
            // Allocated from AVAssetWriter's pool.
        } else {
            let attrs: [String: Any] = [
                kCVPixelBufferIOSurfacePropertiesKey as String: [:],
            ]
            CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &dstOpt)
        }
        guard let dst = dstOpt else { return nil }
        CVPixelBufferLockBaseAddress(src, .readOnly)
        CVPixelBufferLockBaseAddress(dst, [])
        defer {
            CVPixelBufferUnlockBaseAddress(dst, [])
            CVPixelBufferUnlockBaseAddress(src, .readOnly)
        }
        guard let srcBase = CVPixelBufferGetBaseAddress(src),
              let dstBase = CVPixelBufferGetBaseAddress(dst) else { return nil }
        let srcStride = CVPixelBufferGetBytesPerRow(src)
        let dstStride = CVPixelBufferGetBytesPerRow(dst)
        let rows = min(CVPixelBufferGetHeight(src), height)
        let rowBytes = min(min(CVPixelBufferGetWidth(src), width) * 4, min(srcStride, dstStride))
        for y in 0..<rows {
            memcpy(dstBase.advanced(by: y * dstStride), srcBase.advanced(by: y * srcStride), rowBytes)
        }
        return dst
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async {
            if !self.finished {
                self.streamError = error
            }
        }
    }

    private func emitHeartbeat() {
        guard !finished,
              let started = startedAt,
              let buffer = lastPixelBuffer,
              let writerInput = input,
              let pixelAdaptor = adaptor,
              writerInput.isReadyForMoreMediaData else { return }
        let elapsed = Date().timeIntervalSince(started)
        let nextPTS = CMTime(seconds: elapsed, preferredTimescale: 600)
        if lastWrittenPTS.isValid, (nextPTS.seconds - lastWrittenPTS.seconds) < 0.08 { return }
        if pixelAdaptor.append(buffer, withPresentationTime: nextPTS) {
            lastWrittenPTS = nextPTS
            framesWritten += 1
        }
    }

    private func seedInitialFrameIfNeeded() {
        guard #available(macOS 14.0, *) else { return }
        // Give SCStream a brief moment to emit its own first frame before seeding.
        Thread.sleep(forTimeInterval: 0.12)
        let alreadyHasFrame = queue.sync { self.framesWritten > 0 }
        if alreadyHasFrame { return }

        let sem = DispatchSemaphore(value: 0)
        var captured: CGImage?
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, _ in
            captured = image
            sem.signal()
        }
        guard sem.wait(timeout: .now() + 2) == .success, let image = captured else { return }
        queue.sync {
            guard !self.finished, self.framesWritten == 0 else { return }
            guard let buffer = self.pixelBuffer(from: image, width: self.encodedWidth, height: self.encodedHeight),
                  self.setupWriterIfNeeded(for: buffer),
                  let writerInput = self.input,
                  let pixelAdaptor = self.adaptor,
                  writerInput.isReadyForMoreMediaData else { return }
            self.startedAt = Date()
            if pixelAdaptor.append(buffer, withPresentationTime: .zero) {
                self.lastWrittenPTS = .zero
                self.lastPixelBuffer = buffer
                self.framesWritten += 1
            }
        }
    }

    private func pixelBuffer(from image: CGImage, width: Int, height: Int) -> CVPixelBuffer? {
        var bufferOpt: CVPixelBuffer?
        let attrs: [String: Any] = [kCVPixelBufferIOSurfacePropertiesKey as String: [:]]
        guard CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &bufferOpt) == kCVReturnSuccess,
              let buffer = bufferOpt else { return nil }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let base = CVPixelBufferGetBaseAddress(buffer),
              let ctx = CGContext(
                  data: base,
                  width: width,
                  height: height,
                  bitsPerComponent: 8,
                  bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                  space: CGColorSpaceCreateDeviceRGB(),
                  bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
              ) else { return nil }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return buffer
    }
}
