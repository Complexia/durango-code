// One process per live session. Only the elected source is streamed. Audio
// becomes text here, never PCM on the wire. No recording or attachment files.
import AVFoundation
import CoreImage
import Foundation
import Vision
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif
#if compiler(>=6.2) && canImport(Speech)
import Speech
#endif

private func companionFailure(_ reason: String, permission: String? = nil) -> Never {
  var event = ["event": "error", "message": reason]
  event["permission"] = permission
  emit(event)
  exit(1)
}

#if canImport(ScreenCaptureKit)
@available(macOS 13, *)
private final class CompanionStream: NSObject, SCStreamOutput, SCStreamDelegate {
  private let context = CIContext(options: [.cacheIntermediates: false])
  private let videoQueue = DispatchQueue(label: "companion.screen", qos: .utility)
  private var stream: SCStream?
  var finishDictation: (() async throws -> Void)?
  private var micEngine: AVAudioEngine?
  private var latestImage: CGImage?
  private var lastOcrAt: CFAbsoluteTime = 0
  private var lastOcrText: String?
  // Separate analyzers and serial queues keep room audio and the user's
  // microphone distinct, even when the sources overlap.
  private var meeting: ((CMSampleBuffer) -> Void)?
  private var microphone: ((CMSampleBuffer) -> Void)?

  func requestSnapshot(id: Int) {
    videoQueue.async { [weak self] in
      autoreleasepool {
        guard let image = self?.latestImage,
              let jpeg = encodeImageData(image, format: "jpeg", quality: 0.74) else {
          emit(["event": "snapshot", "id": id])
          return
        }
        emit(["event": "snapshot", "id": id, "jpeg": jpeg.base64EncodedString()])
      }
    }
  }

  func start(_ args: Arguments) async throws {
    let screen = args.has("screen")
    let audio = args.has("audio")
    let mic = args.has("mic")
    guard audio || screen || mic else { companionFailure("Choose a capture source.") }
    if (screen || audio) && !CGPreflightScreenCaptureAccess() && !CGRequestScreenCaptureAccess() {
      companionFailure("Allow Screen & System Audio Recording for Durango Code, then reopen the app.", permission: "screen")
    }
    if audio || mic {
      #if compiler(>=6.2) && canImport(Speech)
      guard #available(macOS 26, *) else { companionFailure("Live audio needs macOS 26 or later.") }
      if mic && AVCaptureDevice.authorizationStatus(for: .audio) != .authorized {
        companionFailure("Allow microphone access for Durango Code.", permission: "microphone")
      }
      let locale = try await CompanionSpeech.prepare(dictation: args.has("dictation"))
      if audio { meeting = try await CompanionSpeech.start("system", locale: locale).receive }
      if mic {
        let speech = try await CompanionSpeech.start("mic", locale: locale)
        if !screen && !audio {
          // A microphone-only session needs no screen recording permission.
          let engine = AVAudioEngine()
          micEngine = engine
          let input = engine.inputNode
          let format = input.outputFormat(forBus: 0)
          guard format.sampleRate > 0 && format.channelCount > 0 else {
            companionFailure("No microphone is available.")
          }
          input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in speech.append(buffer) }
          if args.has("dictation") {
            finishDictation = {
              input.removeTap(onBus: 0)
              engine.stop()
              try await speech.finish()
              emit(["event": "finished"])
            }
          }
          try engine.start()
          emit(["event": "ready"])
          return
        }
        microphone = speech.receive
      }
      #else
      companionFailure("This build does not support live audio. Update Durango Code.")
      #endif
    }

    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let config = SCStreamConfiguration()
    let filter: SCContentFilter
    let size: CGSize
    let excludedId = args.int("exclude-id", 0)
    if args.has("window-id") {
      let targetId = args.int("window-id", 0)
      guard targetId != excludedId,
            let target = content.windows.first(where: { Int($0.windowID) == targetId }) else {
        companionFailure("That window is no longer available. Choose another source.")
      }
      filter = SCContentFilter(desktopIndependentWindow: target)
      size = target.frame.size
      if #available(macOS 14, *) { config.ignoreShadowsSingleWindow = true }
    } else {
      let displayId = args.int("display-id", 0)
      guard let display = content.displays.first(where: { Int($0.displayID) == displayId }) else {
        companionFailure("That display was disconnected. Choose another source.")
      }
      let excluded = content.windows.filter { Int($0.windowID) == excludedId }
      if excludedId != 0 && excluded.isEmpty && !args.has("panel-protected") {
        // Some non-activating panels are omitted from the window list. When
        // content protection is off, exclude the owner app to prevent loops.
        let owner = content.applications.filter { $0.processID == getppid() }
        filter = SCContentFilter(display: display, excludingApplications: owner, exceptingWindows: [])
      } else {
        filter = SCContentFilter(display: display, excludingWindows: excluded)
      }
      size = display.frame.size
    }

    let scale = min(2, 1440 / max(1, size.width, size.height))
    config.width = screen ? max(2, Int(size.width * scale)) : 2
    config.height = screen ? max(2, Int(size.height * scale)) : 2
    config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
    config.queueDepth = 3
    config.showsCursor = false
    config.capturesAudio = audio
    config.channelCount = 1
    config.sampleRate = 48000
    if #available(macOS 15, *) { config.captureMicrophone = mic }

    let stream = SCStream(filter: filter, configuration: config, delegate: self)
    self.stream = stream
    if screen { try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoQueue) }
    if audio {
      try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: DispatchQueue(label: "companion.system"))
    }
    if mic, #available(macOS 15, *) {
      try stream.addStreamOutput(self, type: .microphone, sampleHandlerQueue: DispatchQueue(label: "companion.mic"))
    }
    try await stream.startCapture()
    emit(["event": "ready"])
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    // Never restart by ourselves. This callback also fires for a deliberate
    // stop from the macOS menu bar.
    companionFailure("macOS stopped capture. Resume to reconnect, or end this session to choose a new source.")
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    guard sample.isValid else { return }
    if type == .audio { meeting?(sample); return }
    if #available(macOS 15, *), type == .microphone { microphone?(sample); return }
    guard type == .screen,
          let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
    // .idle means the frame is unchanged. Never retain a stale slide when
    // the source is blanked, suspended or stopped.
    if status == .idle { return }
    guard status == .complete, let buffer = sample.imageBuffer else {
      latestImage = nil
      lastOcrAt = 0
      lastOcrText = nil
      emit(["event": "blank"])
      return
    }
    autoreleasepool {
      let ci = CIImage(cvPixelBuffer: buffer)
      guard let image = context.createCGImage(ci, from: ci.extent) else { return }
      latestImage = image
      // Keep the latest image ready for on-demand questions without encoding
      // a JPEG or running Vision OCR every second during live video calls.
      let now = CFAbsoluteTimeGetCurrent()
      if lastOcrText != nil && now - lastOcrAt < 3.0 { return }
      lastOcrAt = now
      let request = VNRecognizeTextRequest()
      request.recognitionLevel = .fast
      request.usesLanguageCorrection = false
      try? VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
      let lines = request.results?.compactMap { $0.topCandidates(1).first?.string } ?? []
      let text = String(lines.joined(separator: "\n").prefix(3500))
      if lastOcrText == nil || text != lastOcrText {
        lastOcrText = text
        emit(["event": "frame", "text": text])
      }
    }
  }
}
#endif

#if compiler(>=6.2) && canImport(Speech)
@available(macOS 26, *)
final class CompanionSpeech {
  private let format: AVAudioFormat
  private let analyzer: SpeechAnalyzer
  private let detectPauses: Bool
  private let inputs = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingNewest(200))
  private var converter: AVAudioConverter?
  private var consecutiveErrors = 0

  private init(format: AVAudioFormat, analyzer: SpeechAnalyzer, detectPauses: Bool) {
    self.format = format
    self.analyzer = analyzer
    self.detectPauses = detectPauses
  }

  private var results: Task<Void, Never>?

  func finish() async throws {
    inputs.continuation.finish()
    try await analyzer.finalizeAndFinishThroughEndOfInput()
    await results?.value
  }

  static func prepare(dictation: Bool = false) async throws -> Locale {
    guard SpeechTranscriber.isAvailable else {
      companionFailure("On-device transcription is unavailable on this Mac.")
    }
    let preferred = dictation || Locale.current.language.languageCode?.identifier == "en" ? Locale.current : Locale(identifier: "en-US")
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: preferred) else {
      companionFailure("Transcription is unavailable for this language on this Mac.")
    }
    let module = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
    if let install = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
      emit(["event": "preparing", "message": "Downloading Apple’s speech model…"])
      try await install.downloadAndInstall()
    }
    return locale
  }

  static func start(_ source: String, locale: Locale) async throws -> CompanionSpeech {
    let module = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
    let analyzer = SpeechAnalyzer(modules: [module])
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
      companionFailure("Could not prepare on-device transcription.")
    }
    let input = CompanionSpeech(format: format, analyzer: analyzer, detectPauses: source == "system")
    try await analyzer.prepareToAnalyze(in: format)
    input.results = Task {
      do {
        for try await result in module.results {
          emit(["event": "speech", "source": source, "text": String(result.text.characters),
                "start": finite(result.range.start.seconds), "end": finite(result.range.end.seconds),
                "final": result.isFinal])
        }
      } catch {
        companionFailure("Transcription stopped. Check your audio source and start again.")
      }
    }
    try await analyzer.start(inputSequence: input.inputs.stream)
    return input
  }

  private func recordAudioError(_ reason: String) {
    converter = nil
    consecutiveErrors += 1
    if consecutiveErrors >= 50 { companionFailure(reason) }
  }

  func receive(_ sample: CMSampleBuffer) {
    let frames = CMSampleBufferGetNumSamples(sample)
    guard frames > 0, let description = sample.formatDescription else { return }
    let sourceFormat = AVAudioFormat(cmAudioFormatDescription: description)
    guard let pcm = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: AVAudioFrameCount(frames)) else { return }
    pcm.frameLength = pcm.frameCapacity
    guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(frames),
                                                       into: pcm.mutableAudioBufferList) == noErr else {
      recordAudioError("Could not read the audio source.")
      return
    }
    append(pcm)
  }

  private var speakingFrames = 0
  private var quietFrames = 0
  private var noiseFloor = 0.002

  // Only use silence as a latency hint. Track an adaptive noise floor so
  // background hiss on real calls doesn't suppress end-of-speech hints.
  // No samples leave the helper.
  private func checkForPause(_ buffer: AVAudioPCMBuffer) {
    let frames = Int(buffer.frameLength)
    guard frames > 0 else { return }
    var sumSquares = 0.0
    if let samples = buffer.int16ChannelData?[0] {
      let ptr = UnsafeBufferPointer(start: samples, count: frames)
      for sample in ptr {
        let normalized = Double(sample) / 32768.0
        sumSquares += normalized * normalized
      }
    } else if let samples = buffer.floatChannelData?[0] {
      let ptr = UnsafeBufferPointer(start: samples, count: frames)
      for sample in ptr {
        let value = Double(sample)
        sumSquares += value * value
      }
    } else { return }
    let rms = sqrt(sumSquares / Double(frames))
    let threshold = max(0.003, noiseFloor * 2.8)
    let audible = rms > threshold
    if rms < noiseFloor {
      noiseFloor = max(0.0005, noiseFloor * 0.92 + rms * 0.08)
    } else if !audible {
      noiseFloor = min(0.05, noiseFloor * 0.992 + rms * 0.008)
    }
    if audible {
      speakingFrames += frames
      quietFrames = 0
    } else if speakingFrames > 0 {
      quietFrames += frames
      if Double(quietFrames) >= format.sampleRate * 0.44 {
        // Let an introductory name or a brief interjection stay attached
        // to the question. The normal segmenter still handles short speech.
        if Double(speakingFrames) >= format.sampleRate * 0.85 {
          let analyzer = self.analyzer
          Task { try? await analyzer.finalize(through: nil) }
        }
        speakingFrames = 0
        quietFrames = 0
      }
    }
  }

  // Preserve the converter's resampling history across short audio buffers.
  // A device switch can change the input format mid-session.
  func append(_ pcm: AVAudioPCMBuffer) {
    if converter?.inputFormat != pcm.format {
      converter = AVAudioConverter(from: pcm.format, to: format)
      converter?.primeMethod = .none
    }
    let frames = ceil(Double(pcm.frameLength) * format.sampleRate / pcm.format.sampleRate)
    guard let converter, let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames) + 32)
    else {
      recordAudioError("Unsupported audio format.")
      return
    }
    var supplied = false
    let status = converter.convert(to: output, error: nil) { _, state in
      if supplied { state.pointee = .noDataNow; return nil }
      supplied = true
      state.pointee = .haveData
      return pcm
    }
    if status == .error {
      recordAudioError("Could not convert the audio source.")
      return
    }
    if output.frameLength > 0 {
      consecutiveErrors = 0
      inputs.continuation.yield(AnalyzerInput(buffer: output))
      if detectPauses { checkForPause(output) }
    }
  }
}
#endif

// Check only capability. Never request permission, install assets or open a device.
func checkDictationSupport() -> Never {
  #if compiler(>=6.2) && canImport(Speech)
  if #available(macOS 26, *), SpeechTranscriber.isAvailable {
    Task {
      let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current)
      exit(locale == nil ? 1 : 0)
    }
    dispatchMain()
  }
  #endif
  exit(1)
}

func runCompanion(_ args: Arguments) -> Never {
  #if canImport(ScreenCaptureKit)
  if #available(macOS 13, *) {
    let capture = CompanionStream()
    var stdinBuffer = Data()
    // Electron holds the only writer. EOF also covers parent crashes during
    // speech asset preparation, before there is an SCStream to shut down.
    FileHandle.standardInput.readabilityHandler = { handle in
      let chunk = handle.availableData
      if chunk.isEmpty { exit(0) }
      stdinBuffer.append(chunk)
      while let newline = stdinBuffer.firstIndex(of: 0x0A) {
        let lineData = stdinBuffer.subdata(in: stdinBuffer.startIndex..<newline)
        stdinBuffer.removeSubrange(stdinBuffer.startIndex...newline)
        guard let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
              let cmd = obj["cmd"] as? String else { continue }
        if cmd == "finish", let finish = capture.finishDictation {
          capture.finishDictation = nil
          Task {
            do { try await finish() }
            catch { companionFailure("Could not finish dictation.") }
          }
          continue
        }
        guard cmd == "snapshot",
              let id = intValue(obj["id"]) else { continue }
        capture.requestSnapshot(id: id)
      }
    }
    Task {
      do {
        try await capture.start(args)
        while getppid() > 1 { try await Task.sleep(nanoseconds: 1_000_000_000) }
        withExtendedLifetime(capture) { exit(0) }
      } catch {
        companionFailure("Could not start capture. \(error.localizedDescription)")
      }
    }
    dispatchMain()
  }
  #endif
  companionFailure("Companion capture requires macOS 13 or later.")
}
