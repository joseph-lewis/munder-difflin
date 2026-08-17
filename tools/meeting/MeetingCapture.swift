// MeetingCapture.swift — window-targeted screen + audio capture for the Munder
// Difflin meeting recorder, built on ScreenCaptureKit (macOS 13+; mic stream on
// macOS 15+).
//
// WHY A SWIFT SIDECAR: Electron/Node cannot drive ScreenCaptureKit directly.
// This is a tiny, self-contained CLI the main process spawns (like the app's
// slack-trigger.cjs sidecar). It speaks line-delimited JSON on stdout so the
// TypeScript side can react to lifecycle events, and takes a JSON command on
// argv/stdin.
//
// It targets a specific WINDOW (SCContentFilter over one SCWindow), so the
// meeting keeps recording when its window is backgrounded or on another monitor.
// (Fully-minimized windows may stop producing frames — ScreenCaptureKit only
// vends on-screen window content; we surface a frame-health signal so the TS
// layer can fall back to audio-only. This is the known macOS limitation Codex
// flagged.)
//
// Subcommands:
//   list-windows                       → JSON array of candidate windows
//   record --window <id> --out <dir> [--mic] [--system] [--display <id>]
//                                      → records; emits {event} lines; stop on SIGINT/SIGTERM
//
// Output files in <dir>:
//   screen.mov     (H.264/HEVC video of the window)
//   system.m4a     (far-end / system audio)   — when --system
//   mic.m4a        (the user's microphone)     — when --mic
//
// Build:
//   swiftc -O -o MeetingCapture MeetingCapture.swift \
//     -framework ScreenCaptureKit -framework AVFoundation -framework CoreMedia

import Foundation
import ScreenCaptureKit
import AVFoundation
import CoreMedia

// Global stop flag toggled by the SIGINT/SIGTERM handler; polled by the RunLoop
// timer in `record`. Declared at top so the C signal handler can reference it.
var stopRequested = false

// MARK: - JSON line emitter

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj),
          let s = String(data: data, encoding: .utf8) else { return }
    FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
}

func fail(_ msg: String) -> Never {
    emit(["event": "error", "message": msg])
    exit(1)
}

// MARK: - Window enumeration

@available(macOS 13.0, *)
func listWindows() async {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        var out: [[String: Any]] = []
        for w in content.windows {
            // Skip our own + windowless entries; keep everything with a title or app.
            let appName = w.owningApplication?.applicationName ?? ""
            let bundleId = w.owningApplication?.bundleIdentifier ?? ""
            out.append([
                "windowId": w.windowID,
                "title": w.title ?? "",
                "app": appName,
                "bundleId": bundleId,
                "width": Int(w.frame.width),
                "height": Int(w.frame.height),
                "onScreen": w.isOnScreen,
                "active": w.isActive
            ])
        }
        emit(["event": "windows", "windows": out])
    } catch {
        fail("listWindows failed: \(error.localizedDescription)")
    }
}

// MARK: - Recorder

@available(macOS 15.0, *)
final class Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
    let outDir: URL
    let wantMic: Bool
    let wantSystem: Bool

    private var stream: SCStream?
    private var videoWriter: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var systemAudioWriter: AVAssetWriter?
    private var systemAudioInput: AVAssetWriterInput?
    private var micWriter: AVAssetWriter?
    private var micInput: AVAssetWriterInput?

    private var sessionStarted = false
    private var frameCount = 0
    private var lastFrameEmit = Date()
    // Serializes the one-time writer-session startup across the separate
    // screen/system/mic dispatch queues, so two first-samples can't both see
    // sessionStarted==false and call startSession twice (or append before start).
    private let sessionLock = NSLock()

    init(outDir: URL, wantMic: Bool, wantSystem: Bool) {
        self.outDir = outDir
        self.wantMic = wantMic
        self.wantSystem = wantSystem
    }

    func start(window: SCWindow) async throws {
        let filter = SCContentFilter(desktopIndependentWindow: window)

        let config = SCStreamConfiguration()
        config.width = Int(window.frame.width) * 2   // retina
        config.height = Int(window.frame.height) * 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 10) // ~10fps is plenty for a meeting
        config.queueDepth = 6
        config.showsCursor = true
        config.capturesAudio = wantSystem            // system/far-end audio
        config.captureMicrophone = wantMic           // dedicated mic stream (macOS 15+)

        try setupWriters(width: config.width, height: config.height)

        let stream = SCStream(filter: filter, configuration: config, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "md.screen"))
        if wantSystem {
            try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: DispatchQueue(label: "md.sys"))
        }
        if wantMic {
            try stream.addStreamOutput(self, type: .microphone, sampleHandlerQueue: DispatchQueue(label: "md.mic"))
        }
        self.stream = stream
        try await stream.startCapture()
        emit(["event": "started", "window": window.windowID, "mic": wantMic, "system": wantSystem])
    }

    private func setupWriters(width: Int, height: Int) throws {
        // Video (screen)
        let vURL = outDir.appendingPathComponent("screen.mov")
        try? FileManager.default.removeItem(at: vURL)
        let vw = try AVAssetWriter(outputURL: vURL, fileType: .mov)
        let vSettings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height
        ]
        let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: vSettings)
        vInput.expectsMediaDataInRealTime = true
        if vw.canAdd(vInput) { vw.add(vInput) }
        vw.startWriting()
        self.videoWriter = vw
        self.videoInput = vInput

        let audioSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 48000,
            AVNumberOfChannelsKey: 2,
            AVEncoderBitRateKey: 128000
        ]

        if wantSystem {
            let sURL = outDir.appendingPathComponent("system.m4a")
            try? FileManager.default.removeItem(at: sURL)
            let sw = try AVAssetWriter(outputURL: sURL, fileType: .m4a)
            let sInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
            sInput.expectsMediaDataInRealTime = true
            if sw.canAdd(sInput) { sw.add(sInput) }
            sw.startWriting()
            self.systemAudioWriter = sw
            self.systemAudioInput = sInput
        }

        if wantMic {
            let mURL = outDir.appendingPathComponent("mic.m4a")
            try? FileManager.default.removeItem(at: mURL)
            let mw = try AVAssetWriter(outputURL: mURL, fileType: .m4a)
            let mInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
            mInput.expectsMediaDataInRealTime = true
            if mw.canAdd(mInput) { mw.add(mInput) }
            mw.startWriting()
            self.micWriter = mw
            self.micInput = mInput
        }
    }

    // SCStreamOutput
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)

        // One-time, thread-safe session startup. All writers start at the same
        // source time (the first sample seen on any queue). Until the session is
        // started we DROP samples rather than append them, because appending
        // before startSession fails the AVAssetWriter.
        sessionLock.lock()
        if !sessionStarted {
            sessionStarted = true
            videoWriter?.startSession(atSourceTime: pts)
            systemAudioWriter?.startSession(atSourceTime: pts)
            micWriter?.startSession(atSourceTime: pts)
        }
        sessionLock.unlock()

        switch type {
        case .screen:
            if let input = videoInput, input.isReadyForMoreMediaData {
                input.append(sampleBuffer)
                frameCount += 1
                // Emit a frame-health heartbeat ~every 5s so the TS side knows
                // whether a minimized/covered window is still producing frames.
                if Date().timeIntervalSince(lastFrameEmit) > 5 {
                    lastFrameEmit = Date()
                    emit(["event": "frames", "count": frameCount])
                }
            }
        case .audio:
            if let input = systemAudioInput, input.isReadyForMoreMediaData {
                input.append(sampleBuffer)
            }
        case .microphone:
            if let input = micInput, input.isReadyForMoreMediaData {
                input.append(sampleBuffer)
            }
        @unknown default:
            break
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emit(["event": "stream_stopped", "message": error.localizedDescription])
    }

    func stop() async {
        do { try await stream?.stopCapture() } catch { /* already stopping */ }
        videoInput?.markAsFinished()
        systemAudioInput?.markAsFinished()
        micInput?.markAsFinished()
        await videoWriter?.finishWriting()
        await systemAudioWriter?.finishWriting()
        await micWriter?.finishWriting()
        emit([
            "event": "finalized",
            "frames": frameCount,
            "screen": outDir.appendingPathComponent("screen.mov").path,
            "system": wantSystem ? outDir.appendingPathComponent("system.m4a").path : "",
            "mic": wantMic ? outDir.appendingPathComponent("mic.m4a").path : ""
        ])
    }
}

// MARK: - Arg parsing

func argValue(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}
func argFlag(_ name: String) -> Bool { CommandLine.arguments.contains(name) }

// MARK: - Main

let sub = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""

if #available(macOS 15.0, *) {
    switch sub {
    case "list-windows":
        Task { await listWindows(); exit(0) }
        RunLoop.main.run()

    case "record":
        guard let windowIdStr = argValue("--window"), let windowId = UInt32(windowIdStr) else {
            fail("record requires --window <id>")
        }
        guard let outStr = argValue("--out") else { fail("record requires --out <dir>") }
        let outDir = URL(fileURLWithPath: outStr, isDirectory: true)
        try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
        let wantMic = argFlag("--mic")
        let wantSystem = argFlag("--system")

        let recorder = Recorder(outDir: outDir, wantMic: wantMic, wantSystem: wantSystem)

        // Graceful stop on SIGINT/SIGTERM from the parent (main process).
        let sigHandler: @convention(c) (Int32) -> Void = { _ in
            // Can't await in a C handler; post to a flag the RunLoop checks.
            stopRequested = true
        }
        signal(SIGINT, sigHandler)
        signal(SIGTERM, sigHandler)

        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let window = content.windows.first(where: { $0.windowID == windowId }) else {
                    fail("window \(windowId) not found (it may have closed)")
                }
                try await recorder.start(window: window)
            } catch {
                fail("record start failed: \(error.localizedDescription)")
            }
        }

        // Poll for stop request.
        let timer = Timer(timeInterval: 0.25, repeats: true) { _ in
            if stopRequested {
                stopRequested = false
                Task { await recorder.stop(); exit(0) }
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        RunLoop.main.run()

    default:
        fail("usage: MeetingCapture <list-windows|record> [args]")
    }
} else {
    fail("macOS 15+ required for microphone capture; screen-only fallback not built in this slice")
}
