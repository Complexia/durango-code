// Durango Code SnapShot & macOS Computer Use helper v3 (macOS).
//
// A small command-line tool and resident NDJSON daemon the desktop app runs to
// inspect windows and displays, capture screenshots (ScreenCaptureKit on
// macOS 14+ with in-memory frame caching), run Apple Vision OCR, read and act
// on macOS accessibility trees (viewport-prioritized BFS, popup/sheet/menu
// inspection, in-memory AXUIElement handles), synthesize tagged keyboard/mouse
// input and compound batches, invoke menu bar items, drive file pickers, and
// watch for modifier triggers or user takeover.
//
// Every command prints JSON lines on stdout and exits non-zero only on bad
// usage; failures are reported as {"ok":false,"error":"…"}.
//
// Commands:
//   version
//   displays
//   windows [--limit 200] [--app <nameOrBundleId>]
//   capture --stdin-json
//   ocr [--stdin-json] [--window-id <id>] [--display-id <id>] [--fast]
//   ax [--stdin-json] --pid <pid> [--window-id <id>] [--window-bounds x,y,w,h]
//      [--title <t>] [--max-nodes 2000] [--max-depth 40] [--deadline-ms 2500]
//      [--interactive-only] [--visible-only] [--include-popups] [--no-popups]
//   ax-action --stdin-json
//   ax-set-value --stdin-json
//   ax-get-value --stdin-json
//   ax-scroll-into-view --stdin-json
//   input --stdin-json [--dry-run]
//   input-batch --stdin-json [--dry-run]
//   app --stdin-json
//   menu --stdin-json
//   select-file --stdin-json
//   clipboard-get
//   clipboard-set --stdin-json
//   watch-modifiers --pair shift [--interval-ms 50] [--parent-pid <pid>]
//   companion --display-id <id> [--window-id <id>] [--exclude-id <id>] [--screen] [--audio] [--mic]
//   watch-takeover [--parent-pid <pid>] [--mouse-threshold 28] [--interval-ms 40]
//   trigger-steps --pair shift --polls L,LR,-,...
//   takeover-steps --stdin-json
//   serve [--parent-pid <pid>] [--mouse-threshold 28] [--interval-ms 40]
//
// Built by scripts/build-snapshot-helper.mjs. TCC (Screen Recording,
// Accessibility) attributes this process to the app that launched it.

import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif

let helperVersion = 3
let helperCapabilities = [
  "snapshot",
  "cua",
  "ax-actions",
  "screencapture",
  "takeover-watch",
  "daemon",
  "screen-capture-kit",
  "vision-ocr",
  "ax-handles",
  "ax-popups",
  "compound-ops",
]
// Magic tag stamped onto synthetic CGEventSourceUserData ("DURANGO" in ASCII).
let durangoSyntheticEventTag: Int64 = 0x445552414E474F

setvbuf(stdout, nil, _IOLBF, 0)

let emitLock = NSLock()

func emit(_ object: [String: Any]) {
  let line: String
  if JSONSerialization.isValidJSONObject(object),
     let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
     let encoded = String(data: data, encoding: .utf8) {
    line = encoded
  } else {
    var fallback: [String: Any] = ["ok": false, "error": "unserializable output"]
    if let reqId = object["id"], JSONSerialization.isValidJSONObject(["id": reqId]) {
      fallback["id"] = reqId
    }
    if let fallbackData = try? JSONSerialization.data(withJSONObject: fallback, options: [.sortedKeys]),
       let fallbackEncoded = String(data: fallbackData, encoding: .utf8) {
      line = fallbackEncoded
    } else {
      line = "{\"ok\":false,\"error\":\"unserializable output\"}"
    }
  }
  emitLock.lock()
  fputs(line + "\n", stdout)
  fflush(stdout)
  emitLock.unlock()
}

struct HelperError: Error {
  let message: String
  let extra: [String: Any]
  let exitCode: Int32

  init(_ message: String, extra: [String: Any] = [:], exitCode: Int32 = 0) {
    self.message = message
    self.extra = extra
    self.exitCode = exitCode
  }

  func toDict() -> [String: Any] {
    var payload: [String: Any] = ["ok": false, "error": message]
    for (key, value) in extra { payload[key] = value }
    return payload
  }
}

func fail(_ message: String, extra: [String: Any] = [:], code: Int32 = 0) -> Never {
  var payload: [String: Any] = ["ok": false, "error": message]
  for (key, value) in extra { payload[key] = value }
  emit(payload)
  exit(code)
}

func runCLI(_ body: () throws -> [String: Any]) -> Never {
  do {
    let result = try body()
    emit(result)
    exit(0)
  } catch let err as HelperError {
    emit(err.toDict())
    exit(err.exitCode)
  } catch {
    emit(["ok": false, "error": error.localizedDescription])
    exit(0)
  }
}

func readStdinJson() -> [String: Any] {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  guard !data.isEmpty else { fail("expected JSON payload on stdin", code: 2) }
  guard let parsed = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = parsed as? [String: Any]
  else {
    fail("invalid JSON payload on stdin", code: 2)
  }
  return dict
}

final class SendableBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var storage: T

  init(_ value: T) {
    self.storage = value
  }

  var value: T {
    get {
      lock.lock()
      defer { lock.unlock() }
      return storage
    }
    set {
      lock.lock()
      defer { lock.unlock() }
      storage = newValue
    }
  }
}

struct UncheckedSendable<T>: @unchecked Sendable {
  let value: T
  init(_ value: T) { self.value = value }
}

// MARK: - Arguments & JSON helpers

struct Arguments {
  var values: [String: [String]] = [:]
  var flags: Set<String> = []

  init(_ raw: ArraySlice<String>) {
    var key: String?
    for item in raw {
      if item.hasPrefix("--") {
        let name = String(item.dropFirst(2))
        flags.insert(name)
        if values[name] == nil { values[name] = [] }
        key = name
      } else if let current = key {
        values[current, default: []].append(item)
        key = nil
      }
    }
  }

  func has(_ name: String) -> Bool { flags.contains(name) }
  func string(_ name: String) -> String? { values[name]?.last }
  func strings(_ name: String) -> [String] { values[name] ?? [] }
  func int(_ name: String, _ fallback: Int) -> Int { string(name).flatMap { Int($0) } ?? fallback }
  func double(_ name: String, _ fallback: Double) -> Double { string(name).flatMap { Double($0) } ?? fallback }
  func doubles(_ name: String) -> [Double]? {
    guard let raw = string(name) else { return nil }
    let parts = raw.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    return parts.count == 4 ? parts : nil
  }
}

func finite(_ value: Double) -> Double {
  value.isFinite ? value : 0
}

func formatCoord(_ value: Double) -> String {
  guard value.isFinite else { return "nan" }
  return String(format: "%.0f", value)
}

func clampInt(_ value: Double, min minVal: Int = -1_000_000, max maxVal: Int = 1_000_000) -> Int {
  guard value.isFinite else { return 0 }
  let clamped = Swift.max(Double(minVal), Swift.min(Double(maxVal), value))
  return Int(clamped)
}

func number(_ value: Any?) -> Double? {
  if let n = value as? NSNumber {
    if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
    let d = n.doubleValue
    return d.isFinite ? d : nil
  }
  if let d = value as? Double { return d.isFinite ? d : nil }
  if let i = value as? Int { return Double(i) }
  return nil
}

func intValue(_ value: Any?) -> Int? {
  if let n = value as? NSNumber {
    if CFGetTypeID(n) == CFBooleanGetTypeID() { return nil }
    let d = n.doubleValue
    guard d.isFinite, d >= Double(Int.min), d < 9223372036854775808.0 else { return nil }
    return n.intValue
  }
  if let i = value as? Int { return i }
  return nil
}

func safeCGWindowID(_ value: Int) -> CGWindowID? {
  guard value > 0 else { return nil }
  return UInt32(exactly: value)
}

func safePid(_ value: Int) -> pid_t? {
  guard value > 0 else { return nil }
  return Int32(exactly: value)
}

func parseOptionalWindowId(_ raw: Any?) throws -> Int? {
  guard let raw, !(raw is NSNull) else { return nil }
  guard let wid = intValue(raw), safeCGWindowID(wid) != nil else {
    throw HelperError("invalid windowId", exitCode: 2)
  }
  return wid
}

func parseOptionalPid(_ raw: Any?) throws -> pid_t? {
  guard let raw, !(raw is NSNull) else { return nil }
  guard let rawPid = intValue(raw), let pid = safePid(rawPid) else {
    throw HelperError("invalid pid", exitCode: 2)
  }
  return pid
}

func boolValue(_ value: Any?) -> Bool? {
  if let b = value as? Bool {
    if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
      return nil
    }
    return b
  }
  return nil
}

func rectDict(_ rect: CGRect) -> [String: Double] {
  [
    "x": finite(Double(rect.origin.x)),
    "y": finite(Double(rect.origin.y)),
    "width": finite(Double(rect.size.width)),
    "height": finite(Double(rect.size.height)),
  ]
}

func parseRect(_ raw: Any?) -> CGRect? {
  if let dict = raw as? [String: Any],
     let x = number(dict["x"]), let y = number(dict["y"]),
     let w = number(dict["width"]), let h = number(dict["height"]) {
    return CGRect(x: x, y: y, width: w, height: h)
  }
  if let arr = raw as? [Any], arr.count == 4,
     let x = number(arr[0]), let y = number(arr[1]),
     let w = number(arr[2]), let h = number(arr[3]) {
    return CGRect(x: x, y: y, width: w, height: h)
  }
  return nil
}

// MARK: - version

func handleVersion() -> [String: Any] {
  ["ok": true, "version": helperVersion, "capabilities": helperCapabilities]
}

// MARK: - watch-modifiers

// Device-dependent bits of CGEventFlags (IOKit's NX_DEVICE*KEYMASK): the low
// word tells the left and right keys of a modifier apart.
let modifierPairs: [String: (left: UInt64, right: UInt64)] = [
  "shift": (0x02, 0x04),
  "control": (0x01, 0x2000),
  "option": (0x20, 0x40),
  "command": (0x08, 0x10),
]

// Other modifiers held at the same time mean the user is typing a chord, not
// asking for a capture.
let independentModifiers: [String: CGEventFlags] = [
  "shift": .maskShift,
  "control": .maskControl,
  "option": .maskAlternate,
  "command": .maskCommand,
]

func parentAlive(_ pid: pid_t) -> Bool {
  if pid <= 1 { return true }
  if getppid() != pid { return false }
  return kill(pid, 0) == 0 || errno == EPERM
}

func modifierTriggerStep(wasBothDown: Bool, flags: UInt64, both: UInt64, others: CGEventFlags)
  -> (fire: Bool, bothDown: Bool)
{
  let bothDown = (flags & both) == both
  let fire = bothDown && !wasBothDown && CGEventFlags(rawValue: flags).intersection(others).isEmpty
  return (fire, bothDown)
}

func modifierPairSetup(_ args: Arguments) -> (name: String, pair: (left: UInt64, right: UInt64), others: CGEventFlags) {
  let name = args.string("pair") ?? "shift"
  guard let pair = modifierPairs[name] else { fail("unknown modifier pair: \(name)", code: 2) }
  let others = independentModifiers.filter { $0.key != name }.reduce(CGEventFlags()) { $0.union($1.value) }
  return (name, pair, others)
}

func watchModifiers(_ args: Arguments) -> Never {
  let (name, pair, others) = modifierPairSetup(args)
  let interval = max(15, min(500, args.int("interval-ms", 50)))
  let parentPid = safePid(args.int("parent-pid", Int(getppid()))) ?? getppid()
  let both = pair.left | pair.right

  signal(SIGPIPE, SIG_IGN)
  emit(["event": "ready", "pair": name, "version": helperVersion])
  var wasBothDown = true // never fire for keys already held when the watcher starts
  var tick = 0
  while true {
    let flags = CGEventSource.flagsState(.combinedSessionState)
    let step = modifierTriggerStep(wasBothDown: wasBothDown, flags: flags.rawValue, both: both, others: others)
    if step.fire {
      emit(["event": "trigger", "pair": name, "at": Date().timeIntervalSince1970 * 1000])
    }
    wasBothDown = step.bothDown
    tick += 1
    if tick % 10 == 0 && !parentAlive(parentPid) { exit(0) }
    usleep(useconds_t(interval * 1000))
  }
}

func triggerSteps(_ args: Arguments) -> Never {
  let (name, pair, others) = modifierPairSetup(args)
  let generic = independentModifiers[name]!.rawValue
  let keys: [Character: UInt64] = [
    "L": pair.left | generic,
    "R": pair.right | generic,
    "C": CGEventFlags.maskCommand.rawValue | 0x08,
    "O": CGEventFlags.maskAlternate.rawValue | 0x20,
    "T": CGEventFlags.maskControl.rawValue | 0x01,
  ]
  var wasBothDown = true
  var fires: [Int] = []
  for (index, poll) in (args.string("polls") ?? "").split(separator: ",").enumerated() {
    var flags: UInt64 = 0
    for key in poll where key != "-" {
      guard let bits = keys[key] else { fail("unknown key in poll: \(key)", code: 2) }
      flags |= bits
    }
    let step = modifierTriggerStep(wasBothDown: wasBothDown, flags: flags, both: pair.left | pair.right, others: others)
    if step.fire { fires.append(index) }
    wasBothDown = step.bothDown
  }
  emit(["ok": true, "fires": fires])
  exit(0)
}

// MARK: - displays

struct DisplayInfo {
  let id: CGDirectDisplayID
  let main: Bool
  let scale: Double
  let bounds: CGRect
  let visibleBounds: CGRect
}

func collectDisplays() -> [DisplayInfo] {
  var count: UInt32 = 0
  CGGetActiveDisplayList(0, nil, &count)
  if count == 0 { return [] }
  var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
  CGGetActiveDisplayList(count, &ids, &count)

  // Map NSScreen visibleFrame (AppKit bottom-left origin) to CG top-left origin.
  // NSScreen.screens is an AppKit main-thread-only API; extract plain value types on main.
  let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
  let readScreens: () -> [CGDirectDisplayID: (scale: Double, visibleFrame: CGRect)] = {
    var result: [CGDirectDisplayID: (scale: Double, visibleFrame: CGRect)] = [:]
    for screen in NSScreen.screens {
      if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
        result[CGDirectDisplayID(num.uint32Value)] = (
          scale: Double(screen.backingScaleFactor),
          visibleFrame: screen.visibleFrame
        )
      }
    }
    return result
  }
  let screenById = Thread.isMainThread ? readScreens() : DispatchQueue.main.sync(execute: readScreens)

  return ids.prefix(Int(count)).map { id in
    let bounds = CGDisplayBounds(id)
    var scale: Double = 1.0
    if let screenInfo = screenById[id] {
      scale = screenInfo.scale
    } else if let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 {
      scale = Double(mode.pixelWidth) / Double(mode.width)
    }
    var visibleBounds = bounds
    if let screenInfo = screenById[id] {
      let vf = screenInfo.visibleFrame
      visibleBounds = CGRect(
        x: vf.origin.x,
        y: mainHeight - (vf.origin.y + vf.size.height),
        width: vf.size.width,
        height: vf.size.height
      )
    }
    return DisplayInfo(
      id: id,
      main: CGDisplayIsMain(id) != 0,
      scale: scale,
      bounds: bounds,
      visibleBounds: visibleBounds
    )
  }
}

func displayIdContaining(_ rect: CGRect, displays: [DisplayInfo]) -> Int {
  let center = CGPoint(x: rect.midX, y: rect.midY)
  if let match = displays.first(where: { $0.bounds.contains(center) }) {
    return Int(match.id)
  }
  if let overlap = displays.max(by: {
    let a = $0.bounds.intersection(rect)
    let b = $1.bounds.intersection(rect)
    let areaA = a.isNull ? 0 : a.width * a.height
    let areaB = b.isNull ? 0 : b.width * b.height
    return areaA < areaB
  }) {
    return Int(overlap.id)
  }
  return Int(CGMainDisplayID())
}

func handleDisplays() -> [String: Any] {
  let list = collectDisplays().map { info -> [String: Any] in
    [
      "id": Int(info.id),
      "main": info.main,
      "scale": info.scale,
      "bounds": rectDict(info.bounds),
      "visibleBounds": rectDict(info.visibleBounds),
    ]
  }
  return ["ok": true, "displays": list]
}

// MARK: - windows

func liveFrontmostApp() -> NSRunningApplication? {
  if AXIsProcessTrusted() {
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, Float(axCallTimeout))
    if let focused = axCopy(systemWide, kAXFocusedApplicationAttribute),
       CFGetTypeID(focused) == AXUIElementGetTypeID() {
      var pid: pid_t = 0
      if AXUIElementGetPid(focused as! AXUIElement, &pid) == .success,
         pid > 0,
         let app = NSRunningApplication(processIdentifier: pid) {
        let bid = app.bundleIdentifier?.lowercased() ?? ""
        if app.activationPolicy != .prohibited && bid != "com.apple.appkit.xpc.openandsavepanelservice" {
          return app
        }
      }
    }
  }
  return NSWorkspace.shared.frontmostApplication
}

func cgWindowInfo(windowId: Int) -> (pid: pid_t, title: String, appName: String, bounds: CGRect)? {
  guard let cgWid = safeCGWindowID(windowId),
        let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], cgWid) as? [[String: Any]],
        let info = list.first,
        let pidRaw = intValue(info[kCGWindowOwnerPID as String]),
        let pid = safePid(pidRaw),
        let boundsDict = info[kCGWindowBounds as String] as? [String: Any]
  else { return nil }
  let rect = CGRect(
    x: number(boundsDict["X"]) ?? 0,
    y: number(boundsDict["Y"]) ?? 0,
    width: number(boundsDict["Width"]) ?? 0,
    height: number(boundsDict["Height"]) ?? 0
  )
  let app = NSRunningApplication(processIdentifier: pid)
  let appName = app?.localizedName ?? (info[kCGWindowOwnerName as String] as? String ?? "")
  let title = info[kCGWindowName as String] as? String ?? ""
  return (pid, title, appName, rect)
}

func handleWindows(payload: [String: Any]) throws -> [String: Any] {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]]
  else {
    throw HelperError("could not read the window list")
  }
  let limit = max(1, min(500, intValue(payload["limit"]) ?? 200))
  let appFilter = (payload["app"] as? String)?.lowercased()
  let displays = collectDisplays()
  let activePid = liveFrontmostApp()?.processIdentifier
  var apps: [pid_t: NSRunningApplication?] = [:]
  var seenFocused = false
  var result: [[String: Any]] = []
  for info in list {
    if result.count >= limit { break }
    guard let windowId = intValue(info[kCGWindowNumber as String]),
          safeCGWindowID(windowId) != nil,
          let pidNum = intValue(info[kCGWindowOwnerPID as String]),
          let pid = safePid(pidNum),
          let bounds = info[kCGWindowBounds as String] as? [String: Any]
    else { continue }
    if apps[pid] == nil { apps[pid] = NSRunningApplication(processIdentifier: pid) }
    let app = apps[pid] ?? nil
    let bundleId = app?.bundleIdentifier ?? ""
    let appName = app?.localizedName ?? (info[kCGWindowOwnerName as String] as? String ?? "")
    if let filter = appFilter, !filter.isEmpty {
      if !appName.lowercased().contains(filter) && !bundleId.lowercased().contains(filter) {
        continue
      }
    }
    let layer = intValue(info[kCGWindowLayer as String]) ?? 0
    let rect = CGRect(
      x: number(bounds["X"]) ?? 0,
      y: number(bounds["Y"]) ?? 0,
      width: number(bounds["Width"]) ?? 0,
      height: number(bounds["Height"]) ?? 0
    )
    let isFocused: Bool
    if !seenFocused, let activePid, pid == activePid, layer == 0, rect.width > 50, rect.height > 50 {
      isFocused = true
      seenFocused = true
    } else {
      isFocused = false
    }
    result.append([
      "windowId": Int(windowId),
      "pid": Int(pid),
      "layer": layer,
      "alpha": Double(number(info[kCGWindowAlpha as String]) ?? 1),
      "onScreen": (info[kCGWindowIsOnscreen as String] as? Bool) ?? true,
      "focused": isFocused,
      "displayId": displayIdContaining(rect, displays: displays),
      "bundleId": bundleId,
      "appName": appName,
      "app": appName,
      "title": info[kCGWindowName as String] as? String ?? "",
      "bounds": rectDict(rect),
    ])
  }
  var output: [String: Any] = ["ok": true, "windows": result, "screenRecording": CGPreflightScreenCaptureAccess()]
  if let activePid { output["activePid"] = Int(activePid) }
  return output
}

// MARK: - capture, ScreenCaptureKit, Frame Cache & Vision OCR

struct CachedFrame {
  let image: CGImage
  let logicalBounds: CGRect
  let scale: Double
  let displayId: Int?
  let windowId: Int?
  let capturedAt: Date
}

final class CaptureFrameCache: @unchecked Sendable {
  private let lock = NSLock()
  private var entries: [String: CachedFrame] = [:]
  private var epoch: UInt64 = 0
  private let defaultTTL: TimeInterval = 0.25 // 250ms
  private let maxEntries = 8

  func currentEpoch() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return epoch
  }

  func get(key: String, maxAgeMs: Int? = nil) -> CachedFrame? {
    let ttl = maxAgeMs.map { Double(max(0, $0)) / 1000.0 } ?? defaultTTL
    guard ttl > 0 else { return nil }
    lock.lock()
    defer { lock.unlock() }
    guard let entry = entries[key] else { return nil }
    if Date().timeIntervalSince(entry.capturedAt) <= ttl {
      return entry
    }
    entries.removeValue(forKey: key)
    return nil
  }

  func set(key: String, frame: CachedFrame, expectedEpoch: UInt64? = nil) {
    lock.lock()
    defer { lock.unlock() }
    if let expectedEpoch, epoch != expectedEpoch {
      return
    }
    entries[key] = frame
    if entries.count > maxEntries {
      let oldest = entries.min { $0.value.capturedAt < $1.value.capturedAt }?.key
      if let oldest { entries.removeValue(forKey: oldest) }
    }
  }

  func invalidateAll() {
    lock.lock()
    defer { lock.unlock() }
    epoch &+= 1
    entries.removeAll()
  }
}

let captureFrameCache = CaptureFrameCache()

#if canImport(ScreenCaptureKit)
@available(macOS 14.0, *)
func captureWithScreenCaptureKit(windowId: Int?, displayId: Int?, scale: Double) -> CGImage? {
  let contentSem = DispatchSemaphore(value: 0)
  let contentBox = SendableBox<SCShareableContent?>(nil)
  SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, _ in
    contentBox.value = content
    contentSem.signal()
  }
  guard contentSem.wait(timeout: .now() + 2.0) == .success, let content = contentBox.value else {
    return nil
  }

  let filter: SCContentFilter
  let config = SCStreamConfiguration()
  config.scalesToFit = true
  config.showsCursor = false

  if let windowId {
    guard let scWin = content.windows.first(where: { Int($0.windowID) == windowId }) else {
      return nil
    }
    let w = clampInt((Double(scWin.frame.width) * scale).rounded(), min: 1, max: 32_768)
    let h = clampInt((Double(scWin.frame.height) * scale).rounded(), min: 1, max: 32_768)
    config.width = w
    config.height = h
    config.ignoreShadowsSingleWindow = true
    filter = SCContentFilter(desktopIndependentWindow: scWin)
  } else if let displayId {
    guard let scDisplay = content.displays.first(where: { Int($0.displayID) == displayId }) else {
      return nil
    }
    let w = clampInt((Double(scDisplay.width) * scale).rounded(), min: 1, max: 32_768)
    let h = clampInt((Double(scDisplay.height) * scale).rounded(), min: 1, max: 32_768)
    config.width = w
    config.height = h
    filter = SCContentFilter(display: scDisplay, excludingWindows: [])
  } else {
    return nil
  }

  let imageSem = DispatchSemaphore(value: 0)
  let imageBox = SendableBox<CGImage?>(nil)
  SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, _ in
    imageBox.value = image
    imageSem.signal()
  }
  guard imageSem.wait(timeout: .now() + 3.0) == .success else {
    return nil
  }
  return imageBox.value
}
#endif

func resizeImageIfNeeded(_ image: CGImage, maxEdge: Int) -> CGImage {
  let w = image.width
  let h = image.height
  let longest = max(w, h)
  guard maxEdge > 0, longest > maxEdge else { return image }
  let ratio = Double(maxEdge) / Double(longest)
  let newW = max(1, Int((Double(w) * ratio).rounded()))
  let newH = max(1, Int((Double(h) * ratio).rounded()))
  guard let colorSpace = image.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
        let ctx = CGContext(
          data: nil,
          width: newW,
          height: newH,
          bitsPerComponent: 8,
          bytesPerRow: 0,
          space: colorSpace,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )
  else { return image }
  ctx.interpolationQuality = .high
  ctx.draw(image, in: CGRect(x: 0, y: 0, width: newW, height: newH))
  return ctx.makeImage() ?? image
}

func encodeImageData(_ image: CGImage, format: String, quality: Double) -> Data? {
  let isPng = format.lowercased() == "png"
  let uti = (isPng ? UTType.png.identifier : UTType.jpeg.identifier) as CFString
  let data = NSMutableData()
  guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, uti, 1, nil) else {
    return nil
  }
  var props: [CFString: Any] = [:]
  if !isPng {
    let normalized = quality > 1.0 ? (quality / 100.0) : quality
    props[kCGImageDestinationLossyCompressionQuality] = max(0.1, min(1.0, normalized))
  }
  CGImageDestinationAddImage(dest, image, props as CFDictionary)
  guard CGImageDestinationFinalize(dest) else { return nil }
  return data as Data
}

func writeImage(_ image: CGImage, to path: String, format: String, quality: Double) -> Bool {
  let url = URL(fileURLWithPath: path)
  let dir = url.deletingLastPathComponent()
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  let isPng = format.lowercased() == "png"
  let uti = (isPng ? UTType.png.identifier : UTType.jpeg.identifier) as CFString
  guard let dest = CGImageDestinationCreateWithURL(url as CFURL, uti, 1, nil) else { return false }
  var props: [CFString: Any] = [:]
  if !isPng {
    let normalized = quality > 1.0 ? (quality / 100.0) : quality
    props[kCGImageDestinationLossyCompressionQuality] = max(0.1, min(1.0, normalized))
  }
  CGImageDestinationAddImage(dest, image, props as CFDictionary)
  return CGImageDestinationFinalize(dest)
}

func fallbackScreencapture(args: [String]) -> CGImage? {
  let tmp = FileManager.default.temporaryDirectory
    .appendingPathComponent("durango-cap-\(UUID().uuidString).png")
  defer { try? FileManager.default.removeItem(at: tmp) }
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  proc.arguments = args + [tmp.path]
  do {
    try proc.run()
    proc.waitUntilExit()
  } catch {
    return nil
  }
  guard proc.terminationStatus == 0,
        let src = CGImageSourceCreateWithURL(tmp as CFURL, nil),
        let img = CGImageSourceCreateImageAtIndex(src, 0, nil)
  else { return nil }
  return img
}

func cropImageToLogicalRegion(
  image: CGImage,
  fullLogicalBounds: CGRect,
  clippedGlobal: CGRect
) -> (image: CGImage, logicalBounds: CGRect)? {
  guard fullLogicalBounds.width > 0, fullLogicalBounds.height > 0 else { return nil }
  let sx = Double(image.width) / Double(fullLogicalBounds.width)
  let sy = Double(image.height) / Double(fullLogicalBounds.height)
  let px0 = clampInt((Double(clippedGlobal.minX - fullLogicalBounds.minX) * sx).rounded(.down), min: 0, max: image.width)
  let py0 = clampInt((Double(clippedGlobal.minY - fullLogicalBounds.minY) * sy).rounded(.down), min: 0, max: image.height)
  let px1 = clampInt((Double(clippedGlobal.maxX - fullLogicalBounds.minX) * sx).rounded(.up), min: px0, max: image.width)
  let py1 = clampInt((Double(clippedGlobal.maxY - fullLogicalBounds.minY) * sy).rounded(.up), min: py0, max: image.height)
  let cropRect = CGRect(x: px0, y: py0, width: px1 - px0, height: py1 - py0)
  guard cropRect.width >= 1, cropRect.height >= 1, let cropped = image.cropping(to: cropRect) else {
    return nil
  }
  let baseOrigin = fullLogicalBounds.origin
  let adjustedBounds = CGRect(
    x: baseOrigin.x + Double(px0) / sx,
    y: baseOrigin.y + Double(py0) / sy,
    width: Double(cropped.width) / sx,
    height: Double(cropped.height) / sy
  )
  return (cropped, adjustedBounds)
}

struct CapturedFrameResult {
  let image: CGImage
  let logicalBounds: CGRect
  let scale: Double
  let displayId: Int?
  let windowId: Int?
  let fromCache: Bool
}

func captureRawFrame(
  windowId: Int?,
  displayIdParam: Int?,
  region: CGRect?,
  regionSpace: String,
  useCache: Bool,
  maxAgeMs: Int?
) throws -> CapturedFrameResult {
  guard CGPreflightScreenCaptureAccess() else {
    throw HelperError("screen-recording-denied")
  }

  let displays = collectDisplays()

  if let windowId {
    guard let cgWindowId = safeCGWindowID(windowId) else {
      throw HelperError("invalid windowId: \(windowId)", exitCode: 2)
    }
    guard let info = cgWindowInfo(windowId: windowId), info.bounds.width > 0, info.bounds.height > 0 else {
      throw HelperError("window \(windowId) not found or has empty bounds")
    }
    var logicalBounds = info.bounds
    let resolvedDisplayId = displayIdContaining(info.bounds, displays: displays)
    var scale: Double = 1.0
    if let d = displays.first(where: { Int($0.id) == resolvedDisplayId }) { scale = d.scale }

    let cacheKey = "win:\(windowId)"
    var captured: CGImage?
    var fromCache = false

    if useCache,
       let cached = captureFrameCache.get(key: cacheKey, maxAgeMs: maxAgeMs),
       distance(cached.logicalBounds, info.bounds) <= 1.0 {
      captured = cached.image
      logicalBounds = cached.logicalBounds
      scale = cached.scale
      fromCache = true
    } else {
      let startEpoch = captureFrameCache.currentEpoch()
      let captureStartedAt = Date()
      #if canImport(ScreenCaptureKit)
      if #available(macOS 14.0, *) {
        captured = captureWithScreenCaptureKit(windowId: windowId, displayId: nil, scale: scale)
      }
      #endif
      if captured == nil {
        captured = CGWindowListCreateImage(
          .null,
          .optionIncludingWindow,
          cgWindowId,
          [.boundsIgnoreFraming, .bestResolution]
        ) ?? fallbackScreencapture(args: ["-l", String(windowId), "-o", "-x"])
      }
      if useCache, let fullImg = captured {
        captureFrameCache.set(
          key: cacheKey,
          frame: CachedFrame(
            image: fullImg,
            logicalBounds: logicalBounds,
            scale: scale,
            displayId: resolvedDisplayId,
            windowId: windowId,
            capturedAt: captureStartedAt
          ),
          expectedEpoch: startEpoch
        )
      }
    }

    guard var img = captured else {
      throw HelperError("could not capture screen or window image (check Screen Recording permission)")
    }

    if let region {
      guard region.width > 0, region.height > 0 else {
        throw HelperError("capture region must have positive width and height", exitCode: 2)
      }
      let requestedGlobal = regionSpace == "window"
        ? CGRect(
            x: logicalBounds.origin.x + region.origin.x,
            y: logicalBounds.origin.y + region.origin.y,
            width: region.width,
            height: region.height
          )
        : region
      let clippedGlobal = logicalBounds.intersection(requestedGlobal)
      guard !clippedGlobal.isNull, clippedGlobal.width >= 1, clippedGlobal.height >= 1 else {
        throw HelperError("capture region lies outside window bounds")
      }
      guard let cropped = cropImageToLogicalRegion(
        image: img,
        fullLogicalBounds: logicalBounds,
        clippedGlobal: clippedGlobal
      ) else {
        throw HelperError("could not crop window capture to requested region")
      }
      img = cropped.image
      logicalBounds = cropped.logicalBounds
    }

    return CapturedFrameResult(
      image: img,
      logicalBounds: logicalBounds,
      scale: scale,
      displayId: resolvedDisplayId,
      windowId: windowId,
      fromCache: fromCache
    )
  }

  let targetDisplay: DisplayInfo
  if let did = displayIdParam {
    guard let found = displays.first(where: { Int($0.id) == did }) else {
      throw HelperError("display \(did) not found")
    }
    targetDisplay = found
  } else if let main = displays.first(where: { $0.main }) ?? displays.first {
    targetDisplay = main
  } else {
    throw HelperError("no active displays found")
  }
  let resolvedDisplayId = Int(targetDisplay.id)
  let scale = targetDisplay.scale
  let cacheKey = "disp:\(resolvedDisplayId)"

  var clippedRegion: CGRect?
  if let region {
    guard region.width > 0, region.height > 0 else {
      throw HelperError("capture region must have positive width and height", exitCode: 2)
    }
    let requestedGlobal = regionSpace == "display"
      ? CGRect(
          x: targetDisplay.bounds.origin.x + region.origin.x,
          y: targetDisplay.bounds.origin.y + region.origin.y,
          width: region.width,
          height: region.height
        )
      : region
    let clippedGlobal = targetDisplay.bounds.intersection(requestedGlobal)
    guard !clippedGlobal.isNull, clippedGlobal.width >= 1, clippedGlobal.height >= 1 else {
      throw HelperError("capture region lies outside display bounds")
    }
    clippedRegion = clippedGlobal
  }

  var fullDisplayImage: CGImage?
  var fromCache = false
  if useCache, let cached = captureFrameCache.get(key: cacheKey, maxAgeMs: maxAgeMs) {
    fullDisplayImage = cached.image
    fromCache = true
  }

  if let clippedGlobal = clippedRegion {
    if let fullImg = fullDisplayImage,
       let cropped = cropImageToLogicalRegion(
         image: fullImg,
         fullLogicalBounds: targetDisplay.bounds,
         clippedGlobal: clippedGlobal
       ) {
      return CapturedFrameResult(
        image: cropped.image,
        logicalBounds: cropped.logicalBounds,
        scale: scale,
        displayId: resolvedDisplayId,
        windowId: nil,
        fromCache: fromCache
      )
    }
    let startEpoch = captureFrameCache.currentEpoch()
    let captureStartedAt = Date()
    var sckFull: CGImage?
    #if canImport(ScreenCaptureKit)
    if #available(macOS 14.0, *) {
      sckFull = captureWithScreenCaptureKit(windowId: nil, displayId: resolvedDisplayId, scale: scale)
    }
    #endif
    if let sckFull {
      if useCache {
        captureFrameCache.set(
          key: cacheKey,
          frame: CachedFrame(
            image: sckFull,
            logicalBounds: targetDisplay.bounds,
            scale: scale,
            displayId: resolvedDisplayId,
            windowId: nil,
            capturedAt: captureStartedAt
          ),
          expectedEpoch: startEpoch
        )
      }
      if let cropped = cropImageToLogicalRegion(
        image: sckFull,
        fullLogicalBounds: targetDisplay.bounds,
        clippedGlobal: clippedGlobal
      ) {
        return CapturedFrameResult(
          image: cropped.image,
          logicalBounds: cropped.logicalBounds,
          scale: scale,
          displayId: resolvedDisplayId,
          windowId: nil,
          fromCache: false
        )
      }
    }
    let direct = CGWindowListCreateImage(clippedGlobal, .optionOnScreenOnly, kCGNullWindowID, [.bestResolution])
      ?? fallbackScreencapture(args: [
        "-x", "-R",
        "\(clampInt(Double(clippedGlobal.origin.x))),\(clampInt(Double(clippedGlobal.origin.y))),\(clampInt(Double(clippedGlobal.width))),\(clampInt(Double(clippedGlobal.height)))",
      ])
    guard let img = direct else {
      throw HelperError("could not capture screen or window image (check Screen Recording permission)")
    }
    return CapturedFrameResult(
      image: img,
      logicalBounds: clippedGlobal,
      scale: scale,
      displayId: resolvedDisplayId,
      windowId: nil,
      fromCache: false
    )
  }

  if fullDisplayImage == nil {
    let startEpoch = captureFrameCache.currentEpoch()
    let captureStartedAt = Date()
    #if canImport(ScreenCaptureKit)
    if #available(macOS 14.0, *) {
      fullDisplayImage = captureWithScreenCaptureKit(windowId: nil, displayId: resolvedDisplayId, scale: scale)
    }
    #endif
    if fullDisplayImage == nil {
      fullDisplayImage = CGDisplayCreateImage(targetDisplay.id)
        ?? fallbackScreencapture(args: [
          "-x", "-R",
          "\(clampInt(Double(targetDisplay.bounds.origin.x))),\(clampInt(Double(targetDisplay.bounds.origin.y))),\(clampInt(Double(targetDisplay.bounds.width))),\(clampInt(Double(targetDisplay.bounds.height)))",
        ])
    }
    if useCache, let img = fullDisplayImage {
      captureFrameCache.set(
        key: cacheKey,
        frame: CachedFrame(
          image: img,
          logicalBounds: targetDisplay.bounds,
          scale: scale,
          displayId: resolvedDisplayId,
          windowId: nil,
          capturedAt: captureStartedAt
        ),
        expectedEpoch: startEpoch
      )
    }
  }

  guard let img = fullDisplayImage else {
    throw HelperError("could not capture screen or window image (check Screen Recording permission)")
  }
  return CapturedFrameResult(
    image: img,
    logicalBounds: targetDisplay.bounds,
    scale: scale,
    displayId: resolvedDisplayId,
    windowId: nil,
    fromCache: fromCache
  )
}

func handleCapture(payload: [String: Any], useCache: Bool) throws -> [String: Any] {
  let outPath = payload["out"] as? String
  let inlineBase64 = boolValue(payload["inlineBase64"]) ?? false
  if !inlineBase64 {
    guard let outPath, !outPath.isEmpty else {
      throw HelperError("capture requires an `out` file path", exitCode: 2)
    }
  }
  let windowId = try parseOptionalWindowId(payload["windowId"])
  let displayIdParam = intValue(payload["displayId"])
  let region = parseRect(payload["region"])
  let regionSpace = ((payload["regionSpace"] as? String) ?? "global").lowercased()
  let maxEdge = max(64, min(4096, intValue(payload["maxEdge"]) ?? 1440))
  let format = ((payload["format"] as? String) ?? "jpeg").lowercased()
  let quality = number(payload["quality"]) ?? 0.8
  let maxAgeMs = intValue(payload["maxAgeMs"])

  let frame = try captureRawFrame(
    windowId: windowId,
    displayIdParam: displayIdParam,
    region: region,
    regionSpace: regionSpace,
    useCache: useCache,
    maxAgeMs: maxAgeMs
  )
  let finalImage = resizeImageIfNeeded(frame.image, maxEdge: maxEdge)

  var result: [String: Any] = [
    "ok": true,
    "mimeType": format == "png" ? "image/png" : "image/jpeg",
    "imageWidth": finalImage.width,
    "imageHeight": finalImage.height,
    "logicalBounds": rectDict(frame.logicalBounds),
    "scale": frame.scale,
  ]
  if let wid = frame.windowId { result["windowId"] = wid }
  if let did = frame.displayId { result["displayId"] = did }
  if frame.fromCache { result["cached"] = true }

  if inlineBase64 {
    guard let encoded = encodeImageData(finalImage, format: format, quality: quality) else {
      throw HelperError("could not encode captured image in memory")
    }
    result["data"] = encoded.base64EncodedString()
    if let outPath, !outPath.isEmpty {
      let url = URL(fileURLWithPath: outPath)
      try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      do {
        try encoded.write(to: url)
        result["path"] = outPath
      } catch {
        throw HelperError("could not write captured image to \(outPath)")
      }
    }
  } else if let outPath {
    guard writeImage(finalImage, to: outPath, format: format, quality: quality) else {
      throw HelperError("could not write captured image to \(outPath)")
    }
    result["path"] = outPath
  }

  return result
}

func handleOCR(payload: [String: Any], useCache: Bool) throws -> [String: Any] {
  let windowId = try parseOptionalWindowId(payload["windowId"])
  let displayIdParam = intValue(payload["displayId"])
  let region = parseRect(payload["region"])
  let regionSpace = ((payload["regionSpace"] as? String) ?? "global").lowercased()
  let fast = boolValue(payload["fast"]) ?? false
  let maxAgeMs = intValue(payload["maxAgeMs"])

  let frame = try captureRawFrame(
    windowId: windowId,
    displayIdParam: displayIdParam,
    region: region,
    regionSpace: regionSpace,
    useCache: useCache,
    maxAgeMs: maxAgeMs
  )

  let request = VNRecognizeTextRequest()
  request.recognitionLevel = fast ? .fast : .accurate
  request.usesLanguageCorrection = true

  let handler = VNImageRequestHandler(cgImage: frame.image, options: [:])
  do {
    try handler.perform([request])
  } catch {
    throw HelperError("vision-ocr failed: \(error.localizedDescription)")
  }

  let observations: [VNRecognizedTextObservation] = request.results ?? []
  let imgW = Double(frame.image.width)
  let imgH = Double(frame.image.height)
  let lb = frame.logicalBounds

  struct RawOCRItem {
    let rowBand: Int
    let lx: Double
    let ly: Double
    let dict: [String: Any]
  }

  var rawItems: [RawOCRItem] = []
  rawItems.reserveCapacity(observations.count)

  for obs in observations {
    guard let top = obs.topCandidates(1).first else { continue }
    let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { continue }
    let bb = obs.boundingBox
    // Vision boundingBox is normalized [0, 1] with bottom-left origin;
    // convert to top-left global logical coordinates and top-left image pixels.
    let normLeft = Double(bb.origin.x)
    let normTop = 1.0 - Double(bb.origin.y + bb.size.height)
    let normW = Double(bb.size.width)
    let normH = Double(bb.size.height)

    let lx = finite(Double(lb.origin.x) + normLeft * Double(lb.size.width))
    let ly = finite(Double(lb.origin.y) + normTop * Double(lb.size.height))
    let lw = finite(normW * Double(lb.size.width))
    let lh = finite(normH * Double(lb.size.height))

    let ix = finite(normLeft * imgW)
    let iy = finite(normTop * imgH)
    let iw = finite(normW * imgW)
    let ih = finite(normH * imgH)

    let item: [String: Any] = [
      "text": text,
      "confidence": finite(Double(top.confidence)),
      "frame": [lx, ly, lw, lh],
      "imageBounds": [ix, iy, iw, ih],
    ]
    let rowBand = clampInt((ly / 12.0).rounded())
    rawItems.append(RawOCRItem(rowBand: rowBand, lx: lx, ly: ly, dict: item))
  }

  rawItems.sort { a, b in
    if a.rowBand != b.rowBand { return a.rowBand < b.rowBand }
    if a.lx != b.lx { return a.lx < b.lx }
    return a.ly < b.ly
  }

  var result: [String: Any] = [
    "ok": true,
    "items": rawItems.map { $0.dict },
    "logicalBounds": rectDict(frame.logicalBounds),
    "imageWidth": frame.image.width,
    "imageHeight": frame.image.height,
    "scale": frame.scale,
  ]
  if let wid = frame.windowId { result["windowId"] = wid }
  if let did = frame.displayId { result["displayId"] = did }
  if frame.fromCache { result["cached"] = true }
  return result
}

// MARK: - ax & AXHandleCache

let nodeAttributes = [
  kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
  kAXValueAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute,
  kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute,
]

let interestingAXActions: Set<String> = [
  "AXPress", "AXConfirm", "AXShowMenu", "AXScrollToVisible", "AXRaise",
  "AXIncrement", "AXDecrement", "AXPick", "AXCancel",
]

// StaticText intentionally omitted to avoid expensive axActionNames Mach IPC on every label.
let interactiveRoles: Set<String> = [
  "Button", "TextField", "TextArea", "CheckBox", "RadioButton", "PopUpButton",
  "MenuButton", "MenuItem", "Tab", "TabButton", "Link", "Slider", "Switch",
  "Toggle", "ComboBox", "SearchField", "DisclosureTriangle", "Incrementor",
  "SegmentedControl", "ColorWell", "DateField", "Cell", "Row",
]

let editableRoles: Set<String> = [
  "TextField", "TextArea", "ComboBox", "SearchField", "Slider", "CheckBox", "Switch", "DateField",
]

let popupWindowSubroles: Set<String> = [
  "AXDialog", "AXSystemDialog", "AXSheet", "AXFloatingWindow", "AXPopover", "AXMenu", "AXUnknown",
  "Dialog", "SystemDialog", "Sheet", "FloatingWindow", "Popover", "Menu", "Unknown",
]

let valueLimit = 500

final class AXHandleCache: @unchecked Sendable {
  struct Entry {
    let element: AXUIElement
    let pid: pid_t
    let generation: Int
  }

  private let lock = NSLock()
  private var entries: [Int: Entry] = [:]
  private var nextId: Int = 1
  private var currentGeneration: Int = 0
  private let maxEntries: Int = 16_000

  func beginGeneration() -> Int {
    lock.lock()
    defer { lock.unlock() }
    currentGeneration += 1
    return currentGeneration
  }

  func store(_ element: AXUIElement, pid: pid_t, generation: Int) -> Int {
    lock.lock()
    defer { lock.unlock() }
    let id = nextId
    nextId += 1
    entries[id] = Entry(element: element, pid: pid, generation: generation)
    if entries.count > maxEntries {
      pruneLocked()
    }
    return id
  }

  func get(_ id: Int) -> Entry? {
    lock.lock()
    defer { lock.unlock() }
    return entries[id]
  }

  func clear() {
    lock.lock()
    defer { lock.unlock() }
    entries.removeAll()
  }

  private func pruneLocked() {
    let target = (maxEntries * 3) / 4
    let gens = Set(entries.values.map(\.generation)).sorted()
    for g in gens {
      if entries.count <= target || g >= currentGeneration { break }
      entries = entries.filter { $0.value.generation > g }
    }
    if entries.count > target {
      let sortedKeys = entries.keys.sorted()
      let removeCount = entries.count - target
      for key in sortedKeys.prefix(removeCount) {
        entries.removeValue(forKey: key)
      }
    }
  }
}

let axHandleCache = AXHandleCache()

func axCopy(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
}

func axPoint(_ value: AnyObject?) -> CGPoint? {
  guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
  var point = CGPoint.zero
  return AXValueGetValue(value as! AXValue, .cgPoint, &point) ? point : nil
}

func axSize(_ value: AnyObject?) -> CGSize? {
  guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
  var size = CGSize.zero
  return AXValueGetValue(value as! AXValue, .cgSize, &size) ? size : nil
}

func isAXError(_ value: AnyObject?) -> Bool {
  guard let value else { return true }
  if value is NSNull { return true }
  return CFGetTypeID(value) == AXValueGetTypeID() && AXValueGetType(value as! AXValue) == .axError
}

func clean(_ text: String, limit: Int) -> String {
  let collapsed = text.replacingOccurrences(of: "\u{0}", with: "")
  if collapsed.count <= limit { return collapsed }
  return String(collapsed.prefix(limit)) + "…"
}

func describeValue(_ value: AnyObject?) -> String? {
  guard !isAXError(value), let value else { return nil }
  if let text = value as? String { return text.isEmpty ? nil : clean(text, limit: valueLimit) }
  if let attributed = value as? NSAttributedString {
    return attributed.string.isEmpty ? nil : clean(attributed.string, limit: valueLimit)
  }
  if let n = value as? NSNumber { return n.stringValue }
  return nil
}

func stripAX(_ role: String) -> String {
  role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
}

func distance(_ frame: CGRect, _ bounds: CGRect) -> Double {
  abs(frame.minX - bounds.minX) + abs(frame.minY - bounds.minY)
    + abs(frame.width - bounds.width) + abs(frame.height - bounds.height)
}

func compareIntPaths(_ a: [Int], _ b: [Int]) -> Bool {
  let count = min(a.count, b.count)
  for i in 0..<count {
    if a[i] != b[i] { return a[i] < b[i] }
  }
  return a.count < b.count
}

let axCallTimeout: Double = 0.75

struct AXBudget {
  let deadline: Date

  var remaining: TimeInterval { deadline.timeIntervalSinceNow }

  func arm(_ element: AXUIElement) -> Bool {
    let left = remaining
    guard left > 0.01 else { return false }
    AXUIElementSetMessagingTimeout(element, Float(min(axCallTimeout, left)))
    return true
  }
}

struct AXTimedOut: Error {}

struct CollectedAXNode {
  let rootIndex: Int
  let path: [Int]
  let dict: [String: Any]
}

final class AXTraversalState: @unchecked Sendable {
  private let lock = NSLock()
  private var nodes: [CollectedAXNode] = []
  private var meta: [String: Any] = [:]
  private var cancelled = false
  private var truncated = false
  private var error: HelperError?

  var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return nodes.count
  }

  func cancel() {
    lock.lock()
    cancelled = true
    lock.unlock()
  }

  func setMeta(_ extra: [String: Any]) {
    lock.lock()
    for (k, v) in extra { meta[k] = v }
    lock.unlock()
  }

  func append(_ item: CollectedAXNode) {
    lock.lock()
    nodes.append(item)
    lock.unlock()
  }

  func markTruncated() {
    lock.lock()
    truncated = true
    lock.unlock()
  }

  func setError(_ err: HelperError) {
    lock.lock()
    if error == nil { error = err }
    lock.unlock()
  }

  func snapshotResult(forceTruncated: Bool, emptyError: String? = nil) throws -> [String: Any] {
    lock.lock()
    let currentError = error
    let currentNodes = nodes
    let currentMeta = meta
    let wasTruncated = truncated || forceTruncated
    lock.unlock()

    if let currentError, currentNodes.isEmpty {
      throw currentError
    }
    if currentNodes.isEmpty, let emptyError {
      throw HelperError(emptyError)
    }

    let sorted = currentNodes.sorted { a, b in
      if a.rootIndex != b.rootIndex { return a.rootIndex < b.rootIndex }
      return compareIntPaths(a.path, b.path)
    }
    var payload: [String: Any] = [
      "ok": true,
      "nodes": sorted.map { $0.dict },
      "truncated": wasTruncated,
    ]
    for (k, v) in currentMeta { payload[k] = v }
    return payload
  }
}

func matchWindow(app: AXUIElement, bounds: CGRect?, title: String?, budget: AXBudget) throws -> AXUIElement? {
  guard budget.arm(app) else { throw AXTimedOut() }
  var list: AnyObject?
  if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &list) == .cannotComplete { throw AXTimedOut() }
  let windows = (list as? [AXUIElement]) ?? []
  if let bounds {
    var best: (AXUIElement, Double)?
    for window in windows {
      guard budget.arm(window) else { throw AXTimedOut() }
      guard let origin = axPoint(axCopy(window, kAXPositionAttribute)) else { continue }
      guard budget.arm(window) else { throw AXTimedOut() }
      guard let size = axSize(axCopy(window, kAXSizeAttribute)) else { continue }
      let score = distance(CGRect(origin: origin, size: size), bounds)
      if best == nil || score < best!.1 { best = (window, score) }
    }
    if let best, best.1 <= 12 { return best.0 }
  }
  if let title, !title.isEmpty {
    for window in windows {
      guard budget.arm(window) else { throw AXTimedOut() }
      if (axCopy(window, kAXTitleAttribute) as? String) == title { return window }
    }
  }
  guard budget.arm(app) else { throw AXTimedOut() }
  if let focused = axCopy(app, kAXFocusedWindowAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() {
    return (focused as! AXUIElement)
  }
  return windows.first
}

func addUniqueRoot(_ element: AXUIElement, seen: inout [AXUIElement], popups: inout [AXUIElement]) {
  for existing in seen {
    if CFEqual(existing, element) { return }
  }
  seen.append(element)
  popups.append(element)
}

func discoverPopupRoots(app: AXUIElement, mainWindow: AXUIElement, pid: pid_t, budget: AXBudget) -> [AXUIElement] {
  var seen: [AXUIElement] = [mainWindow]
  var popups: [AXUIElement] = []

  // Collect CGWindow bounds for overlay windows (layer > 0) belonging to this pid
  // (e.g., Chrome/Electron dropdowns, popovers, autocomplete lists).
  var overlayBounds: [CGRect] = []
  if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
    for info in list {
      guard let p = intValue(info[kCGWindowOwnerPID as String]),
            let ownerPid = safePid(p),
            ownerPid == pid
      else { continue }
      let layer = intValue(info[kCGWindowLayer as String]) ?? 0
      if layer <= 0 { continue }
      let alpha = Double(number(info[kCGWindowAlpha as String]) ?? 1)
      if alpha <= 0.01 { continue }
      if let b = info[kCGWindowBounds as String] as? [String: Any] {
        let r = CGRect(
          x: number(b["X"]) ?? 0,
          y: number(b["Y"]) ?? 0,
          width: number(b["Width"]) ?? 0,
          height: number(b["Height"]) ?? 0
        )
        if r.width > 1 && r.height > 1 { overlayBounds.append(r) }
      }
    }
  }

  func isPopupCandidate(_ candidate: AXUIElement) -> Bool {
    if budget.arm(candidate) {
      let role = (axCopy(candidate, kAXRoleAttribute) as? String) ?? ""
      let subrole = (axCopy(candidate, kAXSubroleAttribute) as? String) ?? ""
      let ident = ((axCopy(candidate, "AXIdentifier") as? String) ?? "").lowercased()
      if role == "AXSheet" || role == "AXPopover" || role == "AXMenu"
        || popupWindowSubroles.contains(role)
        || popupWindowSubroles.contains(subrole)
        || (axCopy(candidate, "AXModal") as? Bool) == true
        || ident.contains("open-panel") || ident.contains("save-panel") {
        return true
      }
    }
    if !overlayBounds.isEmpty && budget.arm(candidate) {
      if let origin = axPoint(axCopy(candidate, kAXPositionAttribute)),
         budget.arm(candidate),
         let size = axSize(axCopy(candidate, kAXSizeAttribute)),
         size.width > 1, size.height > 1 {
        let frame = CGRect(origin: origin, size: size)
        if overlayBounds.contains(where: { distance(frame, $0) <= 16 }) {
          return true
        }
      }
    }
    return false
  }

  // 1. Attached sheets on the matched window.
  if budget.arm(mainWindow), let sheets = axCopy(mainWindow, "AXSheets") as? [AXUIElement] {
    for sheet in sheets {
      addUniqueRoot(sheet, seen: &seen, popups: &popups)
    }
  }

  // 2. Focused window of the app if different from the matched window AND it is a popup/sheet/dialog/overlay.
  if budget.arm(app),
     let focused = axCopy(app, kAXFocusedWindowAttribute),
     CFGetTypeID(focused) == AXUIElementGetTypeID() {
    let focusedEl = focused as! AXUIElement
    if !seen.contains(where: { CFEqual($0, focusedEl) }), isPopupCandidate(focusedEl) {
      addUniqueRoot(focusedEl, seen: &seen, popups: &popups)
    }
  }

  // 3. Other AXWindows of the same pid with dialog/sheet/popover/floating/unknown subroles
  // or matching a CGWindowLayer > 0 overlay window.
  if budget.arm(app), let allWindows = axCopy(app, kAXWindowsAttribute) as? [AXUIElement] {
    for candidate in allWindows {
      guard budget.remaining > 0.05 else { break }
      if seen.contains(where: { CFEqual($0, candidate) }) { continue }
      if isPopupCandidate(candidate) {
        addUniqueRoot(candidate, seen: &seen, popups: &popups)
      }
    }
  }

  // 3b. Window/sheet owning the focused UI element (catches Go to Folder popovers
  // and XPC sheets not listed in kAXWindowsAttribute).
  var focusedPopups: [AXUIElement] = []
  if budget.remaining > 0.05,
     budget.arm(app),
     let focusedUI = axCopy(app, "AXFocusedUIElement"),
     CFGetTypeID(focusedUI) == AXUIElementGetTypeID() {
    let focusedEl = focusedUI as! AXUIElement
    if budget.arm(focusedEl),
       let ownerWinObj = axCopy(focusedEl, "AXWindow"),
       CFGetTypeID(ownerWinObj) == AXUIElementGetTypeID() {
      let ownerWin = ownerWinObj as! AXUIElement
      if !seen.contains(where: { CFEqual($0, ownerWin) }), isPopupCandidate(ownerWin) {
        addUniqueRoot(ownerWin, seen: &seen, popups: &popups)
        focusedPopups.append(ownerWin)
      } else if popups.contains(where: { CFEqual($0, ownerWin) }) {
        focusedPopups.append(ownerWin)
      }
    }
  }

  // 3c. Nested AXSheets attached to any discovered popup/sheet (e.g., Go to Folder
  // sheet attached to an NSOpenPanel sheet). Collect deepest nested sheets first so
  // they sort ahead of their parent sheet in the snapshot.
  var nestedPopups: [AXUIElement] = []
  var nestedIdx = 0
  while nestedIdx < popups.count && popups.count < 16 && budget.remaining > 0.05 {
    let candidate = popups[nestedIdx]
    nestedIdx += 1
    if budget.arm(candidate), let nestedSheets = axCopy(candidate, "AXSheets") as? [AXUIElement] {
      for nested in nestedSheets {
        if !seen.contains(where: { CFEqual($0, nested) }) {
          addUniqueRoot(nested, seen: &seen, popups: &popups)
          nestedPopups.append(nested)
        }
      }
    }
  }

  // 4. Open AXMenu under the app's kAXMenuBarAttribute (only selected/open menu bar items).
  if budget.remaining > 0.05,
     budget.arm(app),
     let menuBarObj = axCopy(app, kAXMenuBarAttribute),
     CFGetTypeID(menuBarObj) == AXUIElementGetTypeID() {
    let menuBar = menuBarObj as! AXUIElement
    if budget.arm(menuBar), let barItems = axCopy(menuBar, kAXChildrenAttribute) as? [AXUIElement] {
      for barItem in barItems {
        guard budget.remaining > 0.05, budget.arm(barItem) else { break }
        guard (axCopy(barItem, kAXSelectedAttribute) as? Bool) == true else { continue }
        guard budget.arm(barItem), let menuChildren = axCopy(barItem, kAXChildrenAttribute) as? [AXUIElement] else { continue }
        for mc in menuChildren {
          guard budget.arm(mc) else { break }
          let role = (axCopy(mc, kAXRoleAttribute) as? String) ?? ""
          if role == "AXMenu" || role == "Menu" {
            addUniqueRoot(mc, seen: &seen, popups: &popups)
          }
        }
      }
    }
  }

  // Order deepest nested sheets & currently focused popups first (rootIndex 0)
  // so foreground sub-sheets (like Go to Folder over NSOpenPanel) are never
  // truncated behind a 500-row parent file list.
  if !nestedPopups.isEmpty || !focusedPopups.isEmpty {
    var ordered: [AXUIElement] = []
    for el in nestedPopups.reversed() {
      if !ordered.contains(where: { CFEqual($0, el) }) { ordered.append(el) }
    }
    for el in focusedPopups {
      if !ordered.contains(where: { CFEqual($0, el) }) { ordered.append(el) }
    }
    for el in popups {
      if !ordered.contains(where: { CFEqual($0, el) }) { ordered.append(el) }
    }
    return ordered
  }

  return popups
}

func axActionNames(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success,
        let list = names as? [String]
  else { return [] }
  return list.filter { interestingAXActions.contains($0) }
}

func axValueEditable(_ element: AXUIElement) -> Bool {
  var settable: DarwinBoolean = false
  return AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue
}

func walkAXPath(root: AXUIElement, path: [Int], budget: AXBudget) throws -> AXUIElement? {
  var current = root
  for idx in path {
    guard idx >= 0, budget.arm(current) else { return nil }
    var raw: AnyObject?
    let status = AXUIElementCopyAttributeValue(current, kAXChildrenAttribute as CFString, &raw)
    if status == .cannotComplete { throw AXTimedOut() }
    guard status == .success, let children = raw as? [AXUIElement], idx < children.count else {
      return nil
    }
    current = children[idx]
  }
  return current
}

let axWatchdogGrace: TimeInterval = 0.25

func handleAX(payload: [String: Any], daemonMode: Bool) throws -> [String: Any] {
  let windowIdArg = try parseOptionalWindowId(payload["windowId"])
  var pidValue = try parseOptionalPid(payload["pid"])
  var bounds = parseRect(payload["windowBounds"])
  var titleArg = payload["title"] as? String
  var appName = ""

  if let windowIdArg, let info = cgWindowInfo(windowId: windowIdArg) {
    if pidValue == nil { pidValue = info.pid }
    if bounds == nil { bounds = info.bounds }
    if titleArg == nil && !info.title.isEmpty { titleArg = info.title }
    appName = info.appName
  }

  guard let pid = pidValue else {
    throw HelperError("--pid or --window-id is required", exitCode: 2)
  }
  guard AXIsProcessTrusted() else {
    throw HelperError("accessibility-denied")
  }
  if appName.isEmpty {
    appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? ""
  }

  let interactiveOnly = boolValue(payload["interactiveOnly"]) ?? false
  let visibleOnly = boolValue(payload["visibleOnly"]) ?? false
  let includePopups = boolValue(payload["includePopups"]) ?? true
  let maxNodes = max(1, min(10000, intValue(payload["maxNodes"]) ?? 2000))
  let maxDepth = max(1, min(200, intValue(payload["maxDepth"]) ?? 40))
  let deadlineMs = max(100, intValue(payload["deadlineMs"]) ?? 2500)
  let budget = AXBudget(deadline: Date().addingTimeInterval(Double(deadlineMs) / 1000.0))

  let state = AXTraversalState()
  state.setMeta(["pid": Int(pid), "app": appName])

  let targetBounds = bounds
  let targetTitle = titleArg
  let handleGen = daemonMode ? axHandleCache.beginGeneration() : 0
  let sem = DispatchSemaphore(value: 0)

  DispatchQueue.global(qos: .userInitiated).async {
    defer { sem.signal() }

    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(axCallTimeout))
    let app = AXUIElementCreateApplication(pid)
    if budget.arm(app) {
      AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }

    let found: AXUIElement?
    do {
      found = try matchWindow(app: app, bounds: targetBounds, title: targetTitle, budget: budget)
    } catch {
      state.setError(HelperError("ax-timeout"))
      return
    }
    guard let window = found else {
      state.setError(HelperError("no-ax-window"))
      return
    }

    var resolvedTitle = targetTitle ?? ""
    if budget.arm(window), let t = axCopy(window, kAXTitleAttribute) as? String, !t.isEmpty {
      resolvedTitle = t
    }
    var resolvedWindowBounds = targetBounds
    if resolvedWindowBounds == nil, budget.arm(window),
       let origin = axPoint(axCopy(window, kAXPositionAttribute)),
       budget.arm(window),
       let size = axSize(axCopy(window, kAXSizeAttribute)) {
      resolvedWindowBounds = CGRect(origin: origin, size: size)
    }

    let popupRoots: [AXUIElement] = includePopups
      ? discoverPopupRoots(app: app, mainWindow: window, pid: pid, budget: budget)
      : []

    var windowMeta: [String: Any] = [
      "title": resolvedTitle,
      "popupCount": popupRoots.count,
    ]
    if let wb = resolvedWindowBounds { windowMeta["windowBounds"] = rectDict(wb) }
    state.setMeta(windowMeta)

    struct QueueEntry {
      let element: AXUIElement
      let depth: Int
      let path: [Int]
      let rootIndex: Int
      let isPopup: Bool
    }

    struct DeferredOffscreen {
      let node: CollectedAXNode?
      let children: [AXUIElement]
      let depth: Int
      let path: [Int]
      let rootIndex: Int
      let isPopup: Bool
    }

    // Traverse active popups/sheets/menus FIRST (rootIndex 0..<popupRoots.count) so
    // foreground dialogs and menus are never starved by a huge background window
    // (e.g., Chrome pages) and never truncated off the bottom by maxChars.
    var popupQueue: [QueueEntry] = []
    for (idx, popup) in popupRoots.enumerated() {
      popupQueue.append(
        QueueEntry(element: popup, depth: 0, path: [], rootIndex: idx, isPopup: true)
      )
    }
    var popupHead = 0
    var visibleQueue: [QueueEntry] = [
      QueueEntry(element: window, depth: 0, path: [], rootIndex: popupRoots.count, isPopup: false)
    ]
    var visibleHead = 0
    var deferredOffscreen: [DeferredOffscreen] = []
    var offscreenQueue: [QueueEntry] = []
    var offscreenHead = 0

    func processEntry(_ item: QueueEntry, deferIfOffscreen: Bool) -> Bool {
      if state.isCancelled || state.count >= maxNodes || !budget.arm(item.element) {
        state.markTruncated()
        return false
      }
      var raw: CFArray?
      let status = AXUIElementCopyMultipleAttributeValues(
        item.element,
        nodeAttributes as CFArray,
        AXCopyMultipleAttributeOptions(),
        &raw
      )
      guard status == .success, let values = raw as? [AnyObject], values.count == nodeAttributes.count else {
        if status == .cannotComplete { state.markTruncated() }
        return true
      }

      let roleStr = (values[0] as? String).map(stripAX)
      let subroleStr = (values[1] as? String).map(stripAX)
      let titleStr = describeValue(values[2])
      let descStr = describeValue(values[3])
      let isSecureField = (subroleStr == "SecureTextField" || roleStr == "SecureTextField")
      let rawValueStr = describeValue(values[4])
      let valueStr = isSecureField ? (rawValueStr == nil ? nil : "••••") : rawValueStr
      let enabledBool = values[5] as? Bool
      let focusedBool = values[6] as? Bool
      let selectedBool = values[7] as? Bool
      let frameOrigin = axPoint(values[8])
      let frameSize = axSize(values[9])

      let isOffscreen: Bool
      if !item.isPopup, item.depth > 0, let wb = resolvedWindowBounds,
         let origin = frameOrigin, let size = frameSize,
         size.width > 0, size.height > 0 {
        let nf = CGRect(origin: origin, size: size)
        isOffscreen = !nf.intersects(wb)
      } else {
        isOffscreen = false
      }

      if isOffscreen && visibleOnly {
        // Skip node and its entire offscreen subtree when visibleOnly is requested.
        return true
      }

      var actions: [String] = []
      var editable = false
      let likelyInteractive = (roleStr.map { interactiveRoles.contains($0) } ?? false) || (focusedBool == true)
      if likelyInteractive && budget.arm(item.element) {
        actions = axActionNames(item.element)
        if let r = roleStr, editableRoles.contains(r), budget.arm(item.element) {
          editable = axValueEditable(item.element)
        }
      }

      let keepNode: Bool
      if !interactiveOnly {
        keepNode = true
      } else {
        keepNode = item.depth == 0
          || !actions.isEmpty
          || editable
          || (focusedBool == true)
          || (roleStr.map { interactiveRoles.contains($0) } ?? false)
          || titleStr != nil || descStr != nil || valueStr != nil
      }

      var collected: CollectedAXNode?
      if keepNode {
        var node: [String: Any] = ["depth": item.depth, "path": item.path]
        if let roleStr { node["role"] = roleStr }
        if let subroleStr { node["subrole"] = subroleStr }
        if let titleStr { node["title"] = titleStr }
        if let descStr { node["description"] = descStr }
        if let valueStr { node["value"] = valueStr }
        if let enabledBool, !enabledBool { node["enabled"] = false }
        if let focusedBool, focusedBool { node["focused"] = true }
        if let selectedBool, selectedBool { node["selected"] = true }
        if editable { node["editable"] = true }
        if !actions.isEmpty { node["actions"] = actions }
        if item.isPopup { node["popup"] = true }
        if let origin = frameOrigin, let size = frameSize {
          node["frame"] = [
            finite(Double(origin.x)),
            finite(Double(origin.y)),
            finite(Double(size.width)),
            finite(Double(size.height)),
          ]
        }
        if daemonMode {
          node["handleId"] = axHandleCache.store(item.element, pid: pid, generation: handleGen)
        }
        collected = CollectedAXNode(rootIndex: item.rootIndex, path: item.path, dict: node)
      }

      var children: [AXUIElement] = []
      if item.depth + 1 > maxDepth {
        if !isAXError(values[10]), let rawChildren = values[10] as? [AnyObject], !rawChildren.isEmpty {
          state.markTruncated()
        }
      } else if !isAXError(values[10]), let rawChildren = values[10] as? [AXUIElement] {
        children = rawChildren
      }

      if deferIfOffscreen && isOffscreen {
        deferredOffscreen.append(
          DeferredOffscreen(
            node: collected,
            children: children,
            depth: item.depth,
            path: item.path,
            rootIndex: item.rootIndex,
            isPopup: item.isPopup
          )
        )
        return true
      }

      if let collected {
        state.append(collected)
      }
      if !children.isEmpty {
        if item.isPopup {
          for (idx, child) in children.enumerated() {
            popupQueue.append(
              QueueEntry(
                element: child,
                depth: item.depth + 1,
                path: item.path + [idx],
                rootIndex: item.rootIndex,
                isPopup: true
              )
            )
          }
        } else if deferIfOffscreen {
          for (idx, child) in children.enumerated() {
            visibleQueue.append(
              QueueEntry(
                element: child,
                depth: item.depth + 1,
                path: item.path + [idx],
                rootIndex: item.rootIndex,
                isPopup: false
              )
            )
          }
        } else {
          for (idx, child) in children.enumerated() {
            offscreenQueue.append(
              QueueEntry(
                element: child,
                depth: item.depth + 1,
                path: item.path + [idx],
                rootIndex: item.rootIndex,
                isPopup: false
              )
            )
          }
        }
      }
      return true
    }

    // Phase A0: BFS over active popups/sheets/menus first.
    // For non-modal floating windows (e.g., inspector palettes), reserve at least 25% of
    // maxNodes for the requested mainWindow so floating palettes cannot starve it.
    let popupHasModal: Bool = popupRoots.contains { popup in
      guard budget.arm(popup) else { return false }
      let role = (axCopy(popup, kAXRoleAttribute) as? String) ?? ""
      let subrole = (axCopy(popup, kAXSubroleAttribute) as? String) ?? ""
      let ident = ((axCopy(popup, "AXIdentifier") as? String) ?? "").lowercased()
      return role == "AXSheet" || subrole == "AXSheet" || subrole == "AXDialog"
        || subrole == "AXSystemDialog" || (axCopy(popup, "AXModal") as? Bool) == true
        || ident.contains("open-panel") || ident.contains("save-panel")
    }
    let popupNodeCap = popupHasModal ? maxNodes : max(64, (maxNodes * 3) / 4)
    while popupHead < popupQueue.count {
      if state.count >= popupNodeCap {
        state.markTruncated()
        break
      }
      let entry = popupQueue[popupHead]
      popupHead += 1
      if !processEntry(entry, deferIfOffscreen: false) {
        break
      }
    }
    if popupHead < popupQueue.count {
      state.markTruncated()
    }

    // Phase A1: BFS over visible main-window nodes.
    while visibleHead < visibleQueue.count {
      let entry = visibleQueue[visibleHead]
      visibleHead += 1
      if !processEntry(entry, deferIfOffscreen: true) {
        break
      }
    }
    if visibleHead < visibleQueue.count {
      state.markTruncated()
    }

    // Phase B: if !visibleOnly and budget/node slots remain, drain deferred offscreen nodes in BFS order.
    if !visibleOnly && !state.isCancelled {
      for deferred in deferredOffscreen {
        if state.isCancelled || state.count >= maxNodes || budget.remaining <= 0.01 {
          state.markTruncated()
          break
        }
        if let node = deferred.node {
          state.append(node)
        }
        for (idx, child) in deferred.children.enumerated() {
          offscreenQueue.append(
            QueueEntry(
              element: child,
              depth: deferred.depth + 1,
              path: deferred.path + [idx],
              rootIndex: deferred.rootIndex,
              isPopup: deferred.isPopup
            )
          )
        }
      }
      while offscreenHead < offscreenQueue.count {
        let entry = offscreenQueue[offscreenHead]
        offscreenHead += 1
        if !processEntry(entry, deferIfOffscreen: false) {
          break
        }
      }
      if offscreenHead < offscreenQueue.count {
        state.markTruncated()
      }
    }
  }

  let waitResult = sem.wait(timeout: .now() + max(0.2, budget.remaining + axWatchdogGrace))
  if waitResult == .timedOut {
    state.cancel()
    return try state.snapshotResult(forceTruncated: true, emptyError: "ax-timeout")
  }
  return try state.snapshotResult(forceTruncated: false)
}

// MARK: - allowedApps scope helpers

func matchesAllowedApps(appName: String, bundleId: String, allowedApps: [String]) -> Bool {
  let normalizedApp = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  let normalizedBundle = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  for entry in allowedApps {
    let needle = entry.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if needle.isEmpty { continue }
    if !normalizedBundle.isEmpty && normalizedBundle == needle { return true }
    if !normalizedApp.isEmpty && normalizedApp == needle { return true }
  }
  return false
}

func topWindowAt(point: CGPoint) -> (windowId: Int, pid: pid_t, appName: String, bundleId: String)? {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]]
  else { return nil }
  let selfPid = getpid()
  let maxHitLayer = Int(CGWindowLevelForKey(.popUpMenuWindow))
  for info in list {
    let layer = intValue(info[kCGWindowLayer as String]) ?? 0
    if layer < 0 || layer > maxHitLayer { continue }
    let alpha = Double(number(info[kCGWindowAlpha as String]) ?? 1)
    if alpha <= 0.01 { continue }
    guard let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
          let pidNum = intValue(info[kCGWindowOwnerPID as String]),
          let pid = safePid(pidNum),
          let winNum = intValue(info[kCGWindowNumber as String]),
          safeCGWindowID(winNum) != nil
    else { continue }
    if pid == selfPid { continue }
    let ownerName = (info[kCGWindowOwnerName as String] as? String) ?? ""
    if ownerName == "Window Server" { continue }
    let rect = CGRect(
      x: number(boundsDict["X"]) ?? 0,
      y: number(boundsDict["Y"]) ?? 0,
      width: number(boundsDict["Width"]) ?? 0,
      height: number(boundsDict["Height"]) ?? 0
    )
    if rect.width <= 0 || rect.height <= 0 { continue }
    if rect.contains(point) {
      let running = NSRunningApplication(processIdentifier: pid)
      let appName = running?.localizedName ?? ownerName
      let bundleId = running?.bundleIdentifier ?? ""
      return (winNum, pid, appName, bundleId)
    }
  }
  return nil
}

func enforceAllowedAppsForPid(_ pid: pid_t, allowedApps: [String]?, context: String) throws {
  guard let allowedApps, !allowedApps.isEmpty else { return }
  let running = NSRunningApplication(processIdentifier: pid)
  let appName = running?.localizedName ?? ""
  let bundleId = running?.bundleIdentifier ?? ""
  if !matchesAllowedApps(appName: appName, bundleId: bundleId, allowedApps: allowedApps) {
    throw HelperError("scope-violation: \(context) target \"\(appName)\" (\(bundleId)) is outside Allowed Apps")
  }
}

func enforceAllowedAppsAtPoint(_ point: CGPoint, allowedApps: [String]?, context: String) throws {
  guard let allowedApps, !allowedApps.isEmpty else { return }
  guard let top = topWindowAt(point: point) else {
    throw HelperError("scope-violation: no allowed app window is visible at (\(formatCoord(Double(point.x))), \(formatCoord(Double(point.y)))) for \(context)")
  }
  if !matchesAllowedApps(appName: top.appName, bundleId: top.bundleId, allowedApps: allowedApps) {
    throw HelperError("scope-violation: \(context) at (\(formatCoord(Double(point.x))), \(formatCoord(Double(point.y)))) would hit \"\(top.appName)\" (\(top.bundleId)), which is outside Allowed Apps")
  }
}

func enforceAllowedAppsFrontmost(allowedApps: [String]?, context: String) throws {
  guard let allowedApps, !allowedApps.isEmpty else { return }
  guard let front = liveFrontmostApp() else {
    throw HelperError("scope-violation: no frontmost application for \(context)")
  }
  let appName = front.localizedName ?? ""
  let bundleId = front.bundleIdentifier ?? ""
  if !matchesAllowedApps(appName: appName, bundleId: bundleId, allowedApps: allowedApps) {
    throw HelperError("scope-violation: frontmost app \"\(appName)\" (\(bundleId)) is outside Allowed Apps for \(context)")
  }
}

// MARK: - ax-action, ax-set-value, ax-get-value & ax-scroll-into-view

func collapseWhitespace(_ text: String) -> String {
  text.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
}

func stripDirtySuffixes(_ title: String) -> String {
  var s = title.trimmingCharacters(in: .whitespacesAndNewlines)
  let suffixes = [" — Edited", " - Edited", " •", "•", " *", "*"]
  var changed = true
  while changed {
    changed = false
    for suffix in suffixes {
      if s.hasSuffix(suffix) {
        s = String(s.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        changed = true
      }
    }
  }
  return s
}

func matchesExpectedLabel(actual: String, expected: String) -> Bool {
  let normExpected = expected.trimmingCharacters(in: .whitespacesAndNewlines)
  if normExpected.isEmpty { return true }
  let normActual = actual.trimmingCharacters(in: .whitespacesAndNewlines)
  if normActual == normExpected { return true }
  let collapsedActual = collapseWhitespace(normActual)
  let collapsedExpected = collapseWhitespace(normExpected)
  if collapsedActual == collapsedExpected { return true }
  if normExpected.hasSuffix("…") {
    let prefix = String(normExpected.dropLast())
    if !prefix.isEmpty && (normActual.hasPrefix(prefix) || collapsedActual.hasPrefix(collapseWhitespace(prefix))) {
      return true
    }
  }
  return false
}

func matchesExpectedWindowTitle(actual: String, expected: String) -> Bool {
  if actual.isEmpty || expected.isEmpty { return true }
  if actual == expected { return true }
  let cleanActual = stripDirtySuffixes(actual)
  let cleanExpected = stripDirtySuffixes(expected)
  if cleanActual == cleanExpected { return true }
  if expected.hasSuffix("…") {
    let prefix = stripDirtySuffixes(String(expected.dropLast()))
    if !prefix.isEmpty && cleanActual.hasPrefix(prefix) { return true }
  }
  if cleanExpected.hasSuffix("…") {
    let prefix = String(cleanExpected.dropLast())
    if !prefix.isEmpty && cleanActual.hasPrefix(prefix) { return true }
  }
  return false
}

func verifyAXElementMatches(element: AXUIElement, payload: [String: Any], budget: AXBudget) throws {
  if let expectedRole = payload["expectedRole"] as? String, !expectedRole.isEmpty, budget.arm(element) {
    let actual = (axCopy(element, kAXRoleAttribute) as? String).map(stripAX) ?? ""
    if actual != stripAX(expectedRole) {
      throw HelperError(
        "stale-element: expected role \(stripAX(expectedRole)), got \(actual)",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
  }
  if let expectedTitle = payload["expectedTitle"] as? String, !expectedTitle.isEmpty, budget.arm(element) {
    let actualTitle = describeValue(axCopy(element, kAXTitleAttribute)) ?? ""
    let actualDesc = describeValue(axCopy(element, kAXDescriptionAttribute)) ?? ""
    let matched = matchesExpectedLabel(actual: actualTitle, expected: expectedTitle)
      || matchesExpectedLabel(actual: actualDesc, expected: expectedTitle)
    if !matched {
      let normExpected = expectedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
      let shown = actualTitle.isEmpty ? actualDesc : actualTitle
      throw HelperError(
        "stale-element: expected label \"\(normExpected)\", got \"\(shown)\"",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
  }
}

func resolveAXTarget(_ payload: [String: Any]) throws -> (element: AXUIElement, budget: AXBudget) {
  guard AXIsProcessTrusted() else { throw HelperError("accessibility-denied") }
  let windowId = try parseOptionalWindowId(payload["windowId"])
  let allowedApps = payload["allowedApps"] as? [String]
  var pidVal = try parseOptionalPid(payload["pid"])
  var bounds = parseRect(payload["windowBounds"])
  var title = payload["title"] as? String
  let deadlineMs = max(200, min(10000, intValue(payload["deadlineMs"]) ?? 2500))
  let budget = AXBudget(deadline: Date().addingTimeInterval(Double(deadlineMs) / 1000.0))

  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(axCallTimeout))

  // Fast O(1) in-memory handle lookup (daemon mode).
  let requestedHandleId = intValue(payload["handleId"])
  if let handleId = requestedHandleId, handleId > 0,
     let cached = axHandleCache.get(handleId) {
    let pidMatches = pidVal == nil || pidVal == cached.pid
    if pidMatches {
      try enforceAllowedAppsForPid(cached.pid, allowedApps: allowedApps, context: "AX operation")
      var roleCheck: AnyObject?
      let status: AXError = budget.arm(cached.element)
        ? AXUIElementCopyAttributeValue(cached.element, kAXRoleAttribute as CFString, &roleCheck)
        : .cannotComplete
      if status == .success {
        try verifyAXElementMatches(element: cached.element, payload: payload, budget: budget)
        return (cached.element, budget)
      }
      // If handle element became invalid, fall through to path resolution when available.
    }
  }

  if boolValue(payload["popup"]) == true {
    if requestedHandleId != nil {
      throw HelperError(
        "stale-element: popup element handle expired; take a fresh snapshot",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
    throw HelperError(
      "popup element requires resident daemon handle for AX mutation",
      extra: ["unsupported": true, "fallbackRecommended": true]
    )
  }

  let hasExplicitPath = payload["path"] is [Any]
  if let handleId = requestedHandleId, handleId > 0, !hasExplicitPath {
    throw HelperError(
      "stale-element: AX handle \(handleId) is no longer valid",
      extra: ["stale": true, "fallbackRecommended": false]
    )
  }

  if let windowId {
    guard let info = cgWindowInfo(windowId: windowId) else {
      throw HelperError(
        "stale-element: window \(windowId) no longer exists",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
    if pidVal == nil { pidVal = info.pid }
    if bounds == nil { bounds = info.bounds }
    if title == nil && !info.title.isEmpty { title = info.title }
  }
  guard let pid = pidVal else {
    if let handleId = intValue(payload["handleId"]), handleId > 0 {
      throw HelperError(
        "stale-element: AX handle \(handleId) no longer exists",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
    throw HelperError("pid or windowId is required", exitCode: 2)
  }
  try enforceAllowedAppsForPid(pid, allowedApps: allowedApps, context: "AX operation")
  let path = (payload["path"] as? [Any])?.compactMap { intValue($0) } ?? []

  let app = AXUIElementCreateApplication(pid)
  if budget.arm(app) {
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  }

  let window: AXUIElement?
  do {
    window = try matchWindow(app: app, bounds: bounds, title: title, budget: budget)
  } catch {
    throw HelperError("ax-timeout", extra: ["stale": false, "fallbackRecommended": false])
  }
  guard let matchedWindow = window else {
    throw HelperError("no-ax-window", extra: ["stale": true, "fallbackRecommended": false])
  }

  if let expectedWinTitle = title, !expectedWinTitle.isEmpty, bounds != nil, budget.arm(matchedWindow) {
    let actualWinTitle = (axCopy(matchedWindow, kAXTitleAttribute) as? String) ?? ""
    if !matchesExpectedWindowTitle(actual: actualWinTitle, expected: expectedWinTitle) {
      throw HelperError(
        "stale-element: window title changed from \"\(expectedWinTitle)\" to \"\(actualWinTitle)\"",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
  }

  let target: AXUIElement?
  do {
    target = try walkAXPath(root: matchedWindow, path: path, budget: budget)
  } catch {
    throw HelperError("ax-timeout", extra: ["stale": false, "fallbackRecommended": false])
  }
  guard let element = target else {
    throw HelperError("stale-element: element path no longer exists", extra: ["stale": true, "fallbackRecommended": false])
  }

  try verifyAXElementMatches(element: element, payload: payload, budget: budget)
  return (element, budget)
}

func isUnsupportedAXError(_ status: AXError) -> Bool {
  status == .actionUnsupported || status == .attributeUnsupported || status == .notImplemented || status == .noValue
}

func handleAXAction(payload: [String: Any]) throws -> [String: Any] {
  guard let action = payload["action"] as? String, !action.isEmpty else {
    throw HelperError("ax-action requires an `action` name", exitCode: 2)
  }
  let (element, budget) = try resolveAXTarget(payload)
  guard budget.arm(element) else {
    throw HelperError("ax-timeout", extra: ["fallbackRecommended": false])
  }
  let status = AXUIElementPerformAction(element, action as CFString)
  if status == .success {
    return ["ok": true, "performed": action]
  }
  let unsupported = isUnsupportedAXError(status)
  throw HelperError("AXUIElementPerformAction(\(action)) failed with code \(status.rawValue)", extra: [
    "axError": Int(status.rawValue),
    "unsupported": unsupported,
    "fallbackRecommended": unsupported,
  ])
}

func handleAXSetValue(payload: [String: Any]) throws -> [String: Any] {
  guard let value = payload["value"] as? String else {
    throw HelperError("ax-set-value requires a string `value`", exitCode: 2)
  }
  let (element, budget) = try resolveAXTarget(payload)
  guard budget.arm(element) else {
    throw HelperError("ax-timeout", extra: ["fallbackRecommended": false])
  }
  var settable: DarwinBoolean = false
  let check = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
  guard check == .success, settable.boolValue else {
    throw HelperError("element value is not settable via AX", extra: ["unsupported": true, "fallbackRecommended": true])
  }
  if budget.arm(element) {
    _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  }
  guard budget.arm(element) else {
    throw HelperError("ax-timeout", extra: ["fallbackRecommended": false])
  }
  let status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
  if status == .success {
    return ["ok": true]
  }
  let unsupported = isUnsupportedAXError(status)
  throw HelperError("AXUIElementSetAttributeValue failed with code \(status.rawValue)", extra: [
    "axError": Int(status.rawValue),
    "unsupported": unsupported,
    "fallbackRecommended": unsupported,
  ])
}

func handleAXGetValue(payload: [String: Any]) throws -> [String: Any] {
  let (element, budget) = try resolveAXTarget(payload)
  guard budget.arm(element) else { throw HelperError("ax-timeout") }
  let role = (axCopy(element, kAXRoleAttribute) as? String).map(stripAX)
  let subrole = (axCopy(element, kAXSubroleAttribute) as? String).map(stripAX)
  if role == "SecureTextField" || subrole == "SecureTextField" {
    throw HelperError("cannot read raw value from a secure text field")
  }
  guard budget.arm(element) else { throw HelperError("ax-timeout") }
  let raw = axCopy(element, kAXValueAttribute)
  var str = ""
  if let s = raw as? String {
    str = s
  } else if let attr = raw as? NSAttributedString {
    str = attr.string
  } else if let n = raw as? NSNumber {
    str = n.stringValue
  }
  return ["ok": true, "value": str]
}

func handleAXScrollIntoView(payload: [String: Any]) throws -> [String: Any] {
  let (element, budget) = try resolveAXTarget(payload)
  guard budget.arm(element) else {
    throw HelperError("ax-timeout", extra: ["fallbackRecommended": false])
  }
  let status = AXUIElementPerformAction(element, "AXScrollToVisible" as CFString)
  guard status == .success else {
    let unsupported = isUnsupportedAXError(status)
    throw HelperError(
      "AXUIElementPerformAction(AXScrollToVisible) failed with code \(status.rawValue)",
      extra: [
        "axError": Int(status.rawValue),
        "unsupported": unsupported,
        "fallbackRecommended": unsupported,
      ]
    )
  }
  usleep(15_000)
  var res: [String: Any] = ["ok": true, "scrolled": true]
  if budget.arm(element),
     let origin = axPoint(axCopy(element, kAXPositionAttribute)),
     budget.arm(element),
     let size = axSize(axCopy(element, kAXSizeAttribute)) {
    res["frame"] = [
      finite(Double(origin.x)),
      finite(Double(origin.y)),
      finite(Double(size.width)),
      finite(Double(size.height)),
    ]
  }
  return res
}

// MARK: - input (CGEvent, tagged with durangoSyntheticEventTag)

let virtualKeyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "equal": 24, "equals": 24,
  "9": 25, "7": 26, "-": 27, "minus": 27, "8": 28,
  "0": 29, "]": 30, "bracketright": 30, "o": 31, "u": 32, "[": 33, "bracketleft": 33,
  "i": 34, "p": 35, "return": 36, "enter": 36,
  "l": 37, "j": 38, "'": 39, "quote": 39, "apostrophe": 39, "k": 40,
  ";": 41, "semicolon": 41, "\\": 42, "backslash": 42, ",": 43, "comma": 43,
  "/": 44, "slash": 44, "n": 45,
  "m": 46, ".": 47, "period": 47, "tab": 48, "space": 49, "spacebar": 49, " ": 49,
  "`": 50, "backtick": 50, "backquote": 50, "grave": 50, "backspace": 51, "delete": 51,
  "escape": 53, "esc": 53,
  "f17": 64, "f18": 79, "f19": 80, "f20": 90,
  "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f13": 105,
  "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113,
  "help": 114, "home": 115, "pageup": 116, "page_up": 116, "forwarddelete": 117, "del": 117,
  "f4": 118, "end": 119, "f2": 120, "pagedown": 121, "page_down": 121, "f1": 122,
  "arrowleft": 123, "left": 123, "arrowright": 124, "right": 124,
  "arrowdown": 125, "down": 125, "arrowup": 126, "up": 126,
]

let shiftedSymbolKeyCodes: [String: CGKeyCode] = [
  "+": 24, "plus": 24, "_": 27, "?": 44, "!": 18, "@": 19, "#": 20, "$": 21,
  "%": 23, "^": 22, "&": 26, "*": 28, "(": 25, ")": 29, "{": 33, "}": 30,
  "|": 42, ":": 41, "\"": 39, "<": 43, ">": 47, "~": 50,
]

func modifierFlags(from names: [String]?) -> CGEventFlags {
  var flags = CGEventFlags()
  for raw in names ?? [] {
    switch raw.lowercased() {
    case "cmd", "command", "meta", "super", "cmdorctrl", "commandorcontrol":
      flags.insert(.maskCommand)
    case "ctrl", "control":
      flags.insert(.maskControl)
    case "alt", "option", "opt":
      flags.insert(.maskAlternate)
    case "shift":
      flags.insert(.maskShift)
    case "fn", "function":
      flags.insert(.maskSecondaryFn)
    default:
      break
    }
  }
  return flags
}

func makeEventSource() -> CGEventSource? {
  let src = CGEventSource(stateID: .hidSystemState)
  src?.userData = durangoSyntheticEventTag
  return src
}

func postEvent(_ event: CGEvent) {
  event.setIntegerValueField(.eventSourceUserData, value: durangoSyntheticEventTag)
  event.post(tap: .cghidEventTap)
}

func postKeyPress(source: CGEventSource?, keyCode: CGKeyCode, flags: CGEventFlags) {
  if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
     let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
    // Always set flags explicitly (including empty []) so stray HID modifier state
    // (e.g., Caps Lock or a just-released Cmd/Shift chord) never corrupts plain keys.
    down.flags = flags
    up.flags = flags
    postEvent(down)
    usleep(18_000)
    postEvent(up)
  }
}

func mouseTypes(button: String) -> (down: CGEventType, up: CGEventType, drag: CGEventType, cgButton: CGMouseButton) {
  switch button.lowercased() {
  case "right":
    return (.rightMouseDown, .rightMouseUp, .rightMouseDragged, .right)
  case "middle":
    return (.otherMouseDown, .otherMouseUp, .otherMouseDragged, .center)
  default:
    return (.leftMouseDown, .leftMouseUp, .leftMouseDragged, .left)
  }
}

final class ActiveDragGuard: @unchecked Sendable {
  private let lock = NSLock()
  private var held = false
  private var upType: CGEventType = .leftMouseUp
  private var cgButton: CGMouseButton = .left
  private var point = CGPoint.zero

  func begin(upType: CGEventType, cgButton: CGMouseButton, point: CGPoint) {
    lock.lock()
    self.held = true
    self.upType = upType
    self.cgButton = cgButton
    self.point = point
    lock.unlock()
  }

  func update(point: CGPoint) {
    lock.lock()
    self.point = point
    lock.unlock()
  }

  func endIfHeld() -> (upType: CGEventType, cgButton: CGMouseButton, point: CGPoint)? {
    lock.lock()
    defer { lock.unlock() }
    guard held else { return nil }
    held = false
    return (upType, cgButton, point)
  }

  func releaseNow() {
    if let state = endIfHeld() {
      let source = makeEventSource()
      if let up = CGEvent(
        mouseEventSource: source,
        mouseType: state.upType,
        mouseCursorPosition: state.point,
        mouseButton: state.cgButton
      ) {
        postEvent(up)
      }
    }
  }
}

let activeDragGuard = ActiveDragGuard()

enum TypeStep {
  case text([UniChar])
  case special(CGKeyCode)
}

// Builds typing events on Unicode scalar boundaries (max 16 UTF-16 code units
// per chunk so 4-byte emoji surrogate pairs are never split) and normalizes
// CRLF into a single Return key event.
func buildTypePlan(_ text: String) -> [TypeStep] {
  var steps: [TypeStep] = []
  var chunk: [UniChar] = []
  let flush = {
    if !chunk.isEmpty {
      steps.append(.text(chunk))
      chunk.removeAll(keepingCapacity: true)
    }
  }
  let scalars = Array(text.unicodeScalars)
  var i = 0
  while i < scalars.count {
    let s = scalars[i]
    if s == "\r" {
      flush()
      steps.append(.special(36))
      if i + 1 < scalars.count && scalars[i + 1] == "\n" {
        i += 2
      } else {
        i += 1
      }
      continue
    }
    if s == "\n" {
      flush()
      steps.append(.special(36))
      i += 1
      continue
    }
    if s == "\t" {
      flush()
      steps.append(.special(48))
      i += 1
      continue
    }
    let units = Array(s.utf16)
    if chunk.count + units.count > 16 {
      flush()
    }
    chunk.append(contentsOf: units)
    i += 1
  }
  flush()
  return steps
}

func executeTypePlan(_ plan: [TypeStep], delayMs: Int, source: CGEventSource?) {
  for step in plan {
    switch step {
    case .text(var slice):
      if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
         let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
        down.flags = []
        up.flags = []
        down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
        up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
        postEvent(down)
        postEvent(up)
      }
    case .special(let keyCode):
      if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
         let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
        down.flags = []
        up.flags = []
        postEvent(down)
        postEvent(up)
      }
    }
    if delayMs > 0 { usleep(useconds_t(delayMs * 1000)) }
  }
}

let pasteboardLock = NSLock()

// Atomically pastes `text` while preserving any previous text-only clipboard.
// Falls back to direct Unicode typing when the clipboard holds non-text data
// (images, files, PDFs) so user clipboard contents are never clobbered.
func performSafePaste(text: String, restoreDelayMs: Int = 180, source: CGEventSource?) -> String {
  var prevText: String? = nil
  var hadPrev = false
  var expectedChangeCount = 0
  var shouldFallback = false

  pasteboardLock.lock()
  do {
    defer { pasteboardLock.unlock() }
    let pb = NSPasteboard.general
    if pasteboardHasNonText(pb) {
      shouldFallback = true
    } else {
      prevText = pb.string(forType: .string)
      hadPrev = (prevText != nil)
      pb.clearContents()
      if pb.setString(text, forType: .string) {
        expectedChangeCount = pb.changeCount
      } else {
        shouldFallback = true
      }
    }
  }

  if shouldFallback {
    executeTypePlan(buildTypePlan(text), delayMs: 2, source: source)
    return "type-fallback"
  }

  postKeyPress(source: source, keyCode: 9, flags: .maskCommand) // Cmd+V
  if restoreDelayMs > 0 {
    usleep(useconds_t(restoreDelayMs * 1000))
  }

  pasteboardLock.lock()
  defer { pasteboardLock.unlock() }
  let pb = NSPasteboard.general
  if pb.changeCount == expectedChangeCount {
    pb.clearContents()
    if hadPrev, let prev = prevText {
      _ = pb.setString(prev, forType: .string)
    }
  }
  return "clipboard"
}

func handleInput(
  payload: [String: Any],
  dryRun: Bool,
  isDaemon: Bool,
  takeoverWatcher: DaemonTakeoverWatcher? = nil
) throws -> [String: Any] {
  guard let op = payload["op"] as? String else {
    throw HelperError("input requires an `op` field", exitCode: 2)
  }
  let allowedApps = payload["allowedApps"] as? [String]
  if !dryRun {
    guard AXIsProcessTrusted() else { throw HelperError("accessibility-denied") }
  }

  let source = dryRun ? nil : makeEventSource()

  switch op {
  case "move":
    guard let x = number(payload["x"]), let y = number(payload["y"]) else {
      throw HelperError("move requires numeric x and y", exitCode: 2)
    }
    if dryRun {
      return ["ok": true, "dryRun": true, "op": op, "x": x, "y": y]
    }
    let pt = CGPoint(x: x, y: y)
    try enforceAllowedAppsAtPoint(pt, allowedApps: allowedApps, context: "move")
    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
      postEvent(move)
    }
    return ["ok": true, "op": op, "x": x, "y": y]

  case "click":
    guard let x = number(payload["x"]), let y = number(payload["y"]) else {
      throw HelperError("click requires numeric x and y", exitCode: 2)
    }
    let button = (payload["button"] as? String) ?? "left"
    let count = max(1, min(3, intValue(payload["count"]) ?? 1))
    let mods = modifierFlags(from: payload["modifiers"] as? [String])
    if dryRun {
      return ["ok": true, "dryRun": true, "op": op, "x": x, "y": y, "button": button, "count": count, "modifiers": mods.rawValue]
    }
    let pt = CGPoint(x: x, y: y)
    try enforceAllowedAppsAtPoint(pt, allowedApps: allowedApps, context: "click")
    let types = mouseTypes(button: button)
    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: types.cgButton) {
      if !mods.isEmpty { move.flags = mods }
      postEvent(move)
      usleep(12_000)
    }
    for clickIdx in 1...count {
      if let down = CGEvent(mouseEventSource: source, mouseType: types.down, mouseCursorPosition: pt, mouseButton: types.cgButton),
         let up = CGEvent(mouseEventSource: source, mouseType: types.up, mouseCursorPosition: pt, mouseButton: types.cgButton) {
        down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
        up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
        if !mods.isEmpty {
          down.flags = mods
          up.flags = mods
        }
        postEvent(down)
        usleep(18_000)
        postEvent(up)
        if clickIdx < count { usleep(35_000) }
      }
    }
    return ["ok": true, "op": op, "x": x, "y": y, "button": button, "count": count]

  case "drag":
    guard let fromX = number(payload["fromX"]), let fromY = number(payload["fromY"]),
          let toX = number(payload["toX"]), let toY = number(payload["toY"])
    else {
      throw HelperError("drag requires fromX, fromY, toX, toY", exitCode: 2)
    }
    let durationMs = max(40, min(5000, intValue(payload["durationMs"]) ?? 220))
    let button = (payload["button"] as? String) ?? "left"
    let steps = max(4, min(60, durationMs / 16))
    if dryRun {
      return ["ok": true, "dryRun": true, "op": op, "steps": steps, "button": button]
    }
    let types = mouseTypes(button: button)
    let start = CGPoint(x: fromX, y: fromY)
    let end = CGPoint(x: toX, y: toY)
    try enforceAllowedAppsAtPoint(start, allowedApps: allowedApps, context: "drag start")
    try enforceAllowedAppsAtPoint(end, allowedApps: allowedApps, context: "drag end")

    // In CLI mode install a per-command SIGTERM handler to release the held mouse
    // button on cancel. In daemon mode serveCommand installs a single global one.
    var termSource: DispatchSourceSignal?
    if !isDaemon {
      signal(SIGTERM, SIG_IGN)
      let src = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global(qos: .userInteractive))
      src.setEventHandler {
        activeDragGuard.releaseNow()
        exit(143)
      }
      src.resume()
      termSource = src
    }
    defer {
      termSource?.cancel()
      if !isDaemon {
        signal(SIGTERM, SIG_DFL)
      }
    }

    takeoverWatcher?.setExpected(
      x: fromX,
      y: fromY,
      untilMs: Date().timeIntervalSince1970 * 1000 + 600
    )
    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: types.cgButton) {
      postEvent(move)
      usleep(15_000)
    }
    if let down = CGEvent(mouseEventSource: source, mouseType: types.down, mouseCursorPosition: start, mouseButton: types.cgButton) {
      activeDragGuard.begin(upType: types.up, cgButton: types.cgButton, point: start)
      postEvent(down)
      usleep(20_000)
    }
    takeoverWatcher?.setExpected(
      x: toX,
      y: toY,
      untilMs: Date().timeIntervalSince1970 * 1000 + Double(durationMs) + 600,
      anchor: start
    )
    let stepSleep = useconds_t((durationMs * 1000) / steps)
    for step in 1...steps {
      let t = Double(step) / Double(steps)
      let pt = CGPoint(x: fromX + (toX - fromX) * t, y: fromY + (toY - fromY) * t)
      activeDragGuard.update(point: pt)
      if let drag = CGEvent(mouseEventSource: source, mouseType: types.drag, mouseCursorPosition: pt, mouseButton: types.cgButton) {
        postEvent(drag)
      }
      usleep(stepSleep)
    }
    if activeDragGuard.endIfHeld() != nil,
       let up = CGEvent(mouseEventSource: source, mouseType: types.up, mouseCursorPosition: end, mouseButton: types.cgButton) {
      postEvent(up)
    }
    return ["ok": true, "op": op, "steps": steps]

  case "scroll":
    let x = number(payload["x"])
    let y = number(payload["y"])
    if (x != nil) != (y != nil) {
      throw HelperError("scroll requires both x and y when specifying coordinates", exitCode: 2)
    }
    let clampedDx = max(-100_000.0, min(100_000.0, number(payload["dx"]) ?? 0))
    let clampedDy = max(-100_000.0, min(100_000.0, number(payload["dy"]) ?? 0))
    let dx = Int32(clampedDx)
    let dy = Int32(clampedDy)
    if dryRun {
      return ["ok": true, "dryRun": true, "op": op, "dx": Int(dx), "dy": Int(dy)]
    }
    if let x, let y {
      let pt = CGPoint(x: x, y: y)
      try enforceAllowedAppsAtPoint(pt, allowedApps: allowedApps, context: "scroll")
      if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        postEvent(move)
        usleep(10_000)
      }
    } else if let cursor = CGEvent(source: nil)?.location {
      try enforceAllowedAppsAtPoint(cursor, allowedApps: allowedApps, context: "scroll")
    } else if let allowedApps, !allowedApps.isEmpty {
      throw HelperError("scope-violation: could not determine cursor position for scroll")
    }
    // Chunk large pixel scrolls (> 180px) into smooth 3–5 micro-events 6ms apart
    // so Chromium/Electron/Cocoa scroll views process the full distance reliably.
    let mag = max(abs(Int(dx)), abs(Int(dy)))
    let stepCount: Int
    if let requested = intValue(payload["steps"]) {
      stepCount = max(1, min(20, requested))
    } else if mag > 180 {
      stepCount = max(3, min(5, (mag + 119) / 120))
    } else {
      stepCount = 1
    }
    // macOS CGEvent scroll wheel: positive wheel1 scrolls UP, negative scrolls DOWN.
    // Invert standard web/screen dy (positive = down) so dy > 0 consistently scrolls DOWN.
    let totalW1 = Int(-dy)
    let totalW2 = Int(-dx)
    var sentW1 = 0
    var sentW2 = 0
    for i in 1...stepCount {
      let targetW1 = (totalW1 * i) / stepCount
      let targetW2 = (totalW2 * i) / stepCount
      let deltaW1 = Int32(targetW1 - sentW1)
      let deltaW2 = Int32(targetW2 - sentW2)
      sentW1 = targetW1
      sentW2 = targetW2
      if deltaW1 == 0 && deltaW2 == 0 && stepCount > 1 { continue }
      if let scroll = CGEvent(
        scrollWheelEvent2Source: source,
        units: .pixel,
        wheelCount: 2,
        wheel1: deltaW1,
        wheel2: deltaW2,
        wheel3: 0
      ) {
        postEvent(scroll)
      }
      if i < stepCount { usleep(6_000) }
    }
    return ["ok": true, "op": op, "dx": Int(dx), "dy": Int(dy), "steps": stepCount]

  case "type":
    guard let text = payload["text"] as? String else {
      throw HelperError("type requires a string `text`", exitCode: 2)
    }
    let delayMs = max(0, min(100, intValue(payload["delayMs"]) ?? 4))
    let plan = buildTypePlan(text)
    if dryRun {
      var chunkSizes: [Int] = []
      var returns = 0
      var tabs = 0
      var splitSurrogate = false
      for step in plan {
        switch step {
        case .text(let units):
          chunkSizes.append(units.count)
          if let last = units.last, (0xD800...0xDBFF).contains(last) { splitSurrogate = true }
          if let first = units.first, (0xDC00...0xDFFF).contains(first) { splitSurrogate = true }
        case .special(36): returns += 1
        case .special(48): tabs += 1
        default: break
        }
      }
      return [
        "ok": true,
        "dryRun": true,
        "op": op,
        "length": text.count,
        "chunkSizes": chunkSizes,
        "returns": returns,
        "tabs": tabs,
        "splitSurrogate": splitSurrogate,
      ]
    }
    try enforceAllowedAppsFrontmost(allowedApps: allowedApps, context: "type")
    executeTypePlan(plan, delayMs: delayMs, source: source)
    return ["ok": true, "op": op, "length": text.count]

  case "paste":
    guard let text = payload["text"] as? String else {
      throw HelperError("paste requires a string `text`", exitCode: 2)
    }
    if dryRun {
      return ["ok": true, "dryRun": true, "op": op, "length": text.count]
    }
    try enforceAllowedAppsFrontmost(allowedApps: allowedApps, context: "paste")
    let restoreDelayMs = max(0, min(500, intValue(payload["restoreDelayMs"]) ?? 180))
    let method = performSafePaste(text: text, restoreDelayMs: restoreDelayMs, source: source)
    return ["ok": true, "op": op, "method": method, "length": text.count]

  case "press":
    guard let keyRaw = payload["key"] as? String, !keyRaw.isEmpty else {
      throw HelperError("press requires a `key` string", exitCode: 2)
    }
    var modsList = (payload["modifiers"] as? [String]) ?? []
    let keyToken: String
    if keyRaw == "+" {
      keyToken = "+"
    } else if keyRaw.hasSuffix("++") {
      let prefix = String(keyRaw.dropLast(2))
      if !prefix.isEmpty {
        modsList.append(contentsOf: prefix.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) })
      }
      keyToken = "+"
    } else {
      let parts = keyRaw.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
      if parts.count > 1 {
        modsList.append(contentsOf: parts.dropLast())
        keyToken = parts.last!
      } else {
        keyToken = keyRaw
      }
    }
    let normalizedKey = keyToken.lowercased()
    var mods = modifierFlags(from: modsList)
    let keyCode: CGKeyCode
    if let direct = virtualKeyCodes[normalizedKey] {
      keyCode = direct
    } else if let shifted = shiftedSymbolKeyCodes[normalizedKey] {
      keyCode = shifted
      mods.insert(.maskShift)
    } else {
      throw HelperError("unknown key: \(keyToken)", exitCode: 2)
    }
    if keyToken.count == 1, let first = keyToken.first, first.isUppercase, !mods.contains(.maskShift) {
      mods.insert(.maskShift)
    }
    if dryRun {
      return ["ok": true, "dryRun": true, "op": op, "key": normalizedKey, "keyCode": Int(keyCode), "modifiers": mods.rawValue]
    }
    try enforceAllowedAppsFrontmost(allowedApps: allowedApps, context: "press")
    postKeyPress(source: source, keyCode: keyCode, flags: mods)
    return ["ok": true, "op": op, "key": normalizedKey, "keyCode": Int(keyCode)]

  default:
    throw HelperError("unknown input op: \(op)", exitCode: 2)
  }
}

func autoExpectTakeoverForInput(_ payload: [String: Any], watcher: DaemonTakeoverWatcher?) {
  guard let watcher else { return }
  guard let op = payload["op"] as? String else { return }
  let nowMs = Date().timeIntervalSince1970 * 1000
  if op == "click" || op == "move" || op == "scroll" {
    if let x = number(payload["x"]), let y = number(payload["y"]) {
      watcher.setExpected(x: x, y: y, untilMs: nowMs + 600)
    }
  } else if op == "drag" {
    let dur = Double(max(40, min(5000, intValue(payload["durationMs"]) ?? 220)))
    if let fromX = number(payload["fromX"]), let fromY = number(payload["fromY"]) {
      watcher.setExpected(x: fromX, y: fromY, untilMs: nowMs + 600)
    } else if let toX = number(payload["toX"]), let toY = number(payload["toY"]) {
      watcher.setExpected(x: toX, y: toY, untilMs: nowMs + dur + 600)
    }
  } else if op == "press", let keyRaw = (payload["key"] as? String)?.lowercased() {
    let last = keyRaw.split(separator: "+").last.map { String($0).trimmingCharacters(in: .whitespaces) } ?? keyRaw
    if last == "escape" || last == "esc" {
      watcher.suppressEsc(untilMs: nowMs + 600)
    }
  }
}

func handleInputBatch(
  payload: [String: Any],
  dryRun: Bool,
  isDaemon: Bool,
  watcher: DaemonTakeoverWatcher?
) throws -> [String: Any] {
  guard let steps = payload["steps"] as? [[String: Any]] else {
    throw HelperError("input-batch requires a `steps` array", exitCode: 2)
  }
  let defaultAllowedApps = payload["allowedApps"] as? [String]
  let startTakeoverSeq = watcher?.currentTakeoverSequence() ?? 0
  var results: [[String: Any]] = []
  results.reserveCapacity(steps.count)

  for (idx, rawStep) in steps.enumerated() {
    if !dryRun, let watcher, watcher.hasTriggered(since: startTakeoverSeq) {
      return [
        "ok": false,
        "error": "user-takeover: input-batch aborted",
        "takeover": true,
        "completed": idx,
        "results": results,
      ]
    }
    var step = rawStep
    if let defaultAllowedApps, !defaultAllowedApps.isEmpty {
      step["allowedApps"] = defaultAllowedApps
    }
    let op = (step["op"] as? String) ?? (step["cmd"] as? String) ?? ""
    if op.isEmpty {
      return [
        "ok": false,
        "error": "input-batch step \(idx) is missing `op`",
        "completed": idx,
        "results": results,
      ]
    }

    do {
      let res: [String: Any]
      switch op {
      case "focus", "focus-window":
        if dryRun {
          res = ["ok": true, "dryRun": true, "op": op]
        } else {
          var appPayload = step
          appPayload["action"] = op
          res = try handleApp(payload: appPayload)
        }
      case "click", "move", "drag", "scroll", "type", "press", "paste":
        step["op"] = op
        if !dryRun { autoExpectTakeoverForInput(step, watcher: watcher) }
        res = try handleInput(payload: step, dryRun: dryRun, isDaemon: isDaemon, takeoverWatcher: watcher)
      case "sleep":
        let ms = max(0, min(10_000, intValue(step["ms"] ?? step["durationMs"]) ?? 50))
        if !dryRun && ms > 0 {
          var remainingMs = ms
          while remainingMs > 0 {
            if let watcher, watcher.hasTriggered(since: startTakeoverSeq) {
              return [
                "ok": false,
                "error": "user-takeover: input-batch aborted",
                "takeover": true,
                "completed": idx,
                "results": results,
              ]
            }
            let sliceMs = min(40, remainingMs)
            usleep(useconds_t(sliceMs * 1000))
            remainingMs -= sliceMs
          }
        }
        res = dryRun ? ["ok": true, "dryRun": true, "op": "sleep", "ms": ms] : ["ok": true, "op": "sleep", "ms": ms]
      case "ax-action":
        res = dryRun ? ["ok": true, "dryRun": true, "op": op] : try handleAXAction(payload: step)
      case "ax-set-value":
        res = dryRun ? ["ok": true, "dryRun": true, "op": op] : try handleAXSetValue(payload: step)
      case "ax-scroll-into-view":
        res = dryRun ? ["ok": true, "dryRun": true, "op": op] : try handleAXScrollIntoView(payload: step)
      default:
        throw HelperError("unknown input-batch op: \(op)", exitCode: 2)
      }
      results.append(res)
    } catch let err as HelperError {
      var errDict = err.toDict()
      errDict["completed"] = idx
      errDict["results"] = results
      return errDict
    } catch {
      return [
        "ok": false,
        "error": error.localizedDescription,
        "completed": idx,
        "results": results,
      ]
    }
  }

  return ["ok": true, "completed": steps.count, "results": results]
}

// MARK: - app

func findRunningApp(pid: Int?, bundleId: String?, name: String?) -> NSRunningApplication? {
  if let pid, let validPid = safePid(pid), let app = NSRunningApplication(processIdentifier: validPid) {
    return app
  }
  if let bundleId, !bundleId.isEmpty {
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
      return app
    }
  }
  if let name, !name.isEmpty {
    let needle = name.lowercased()
    if let exact = NSWorkspace.shared.runningApplications.first(where: { ($0.localizedName ?? "").lowercased() == needle }) {
      return exact
    }
    if let partial = NSWorkspace.shared.runningApplications.first(where: { ($0.localizedName ?? "").lowercased().contains(needle) }) {
      return partial
    }
  }
  return nil
}

func resolveAppUrl(bundleId: String?, name: String?) -> URL? {
  if let bundleId, !bundleId.isEmpty,
     let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
    return url
  }
  if let name, !name.isEmpty {
    let appFile = name.hasSuffix(".app") ? name : "\(name).app"
    let candidates = [
      URL(fileURLWithPath: "/Applications").appendingPathComponent(appFile),
      URL(fileURLWithPath: "/System/Applications").appendingPathComponent(appFile),
      URL(fileURLWithPath: "/System/Applications/Utilities").appendingPathComponent(appFile),
      FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").appendingPathComponent(appFile),
    ]
    for url in candidates where FileManager.default.fileExists(atPath: url.path) {
      return url
    }
  }
  return nil
}

func handleApp(payload: [String: Any]) throws -> [String: Any] {
  guard let action = payload["action"] as? String else {
    throw HelperError("app requires an `action` field", exitCode: 2)
  }
  let name = (payload["name"] as? String) ?? (payload["app"] as? String)
  let bundleId = payload["bundleId"] as? String
  let pidParam = try parseOptionalPid(payload["pid"]).map { Int($0) }
  let windowId = try parseOptionalWindowId(payload["windowId"])
  let allowedApps = payload["allowedApps"] as? [String]

  switch action {
  case "launch":
    if let running = findRunningApp(pid: pidParam, bundleId: bundleId, name: name) {
      try enforceAllowedAppsForPid(running.processIdentifier, allowedApps: allowedApps, context: "launch")
      running.activate(options: [.activateIgnoringOtherApps])
      return [
        "ok": true,
        "pid": Int(running.processIdentifier),
        "app": running.localizedName ?? "",
        "bundleId": running.bundleIdentifier ?? "",
        "alreadyRunning": true,
      ]
    }
    guard let url = resolveAppUrl(bundleId: bundleId, name: name) else {
      throw HelperError("could not find application \(bundleId ?? name ?? "(unspecified)")")
    }
    if let allowedApps, !allowedApps.isEmpty {
      let bundle = Bundle(url: url)
      let resolvedBid = bundle?.bundleIdentifier ?? ""
      let resolvedName = (bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
        ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
        ?? url.deletingPathExtension().lastPathComponent
      if !matchesAllowedApps(appName: resolvedName, bundleId: resolvedBid, allowedApps: allowedApps) {
        throw HelperError("scope-violation: cannot launch \"\(resolvedName)\" (\(resolvedBid)), outside Allowed Apps")
      }
    }
    let sem = DispatchSemaphore(value: 0)
    let launchedBox = SendableBox<NSRunningApplication?>(nil)
    let launchErrBox = SendableBox<Error?>(nil)
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = true
    NSWorkspace.shared.openApplication(at: url, configuration: cfg) { app, err in
      launchedBox.value = app
      launchErrBox.value = err
      sem.signal()
    }
    if sem.wait(timeout: .now() + 10) == .timedOut {
      throw HelperError("timed out launching application")
    }
    if let err = launchErrBox.value {
      throw HelperError("failed to launch application: \(err.localizedDescription)")
    }
    let launchedApp = launchedBox.value
    return [
      "ok": true,
      "pid": Int(launchedApp?.processIdentifier ?? 0),
      "app": launchedApp?.localizedName ?? (name ?? ""),
      "bundleId": launchedApp?.bundleIdentifier ?? (bundleId ?? ""),
    ]

  case "focus":
    if let running = findRunningApp(pid: pidParam, bundleId: bundleId, name: name) {
      try enforceAllowedAppsForPid(running.processIdentifier, allowedApps: allowedApps, context: "focus")
      running.activate(options: [.activateIgnoringOtherApps])
      return [
        "ok": true,
        "pid": Int(running.processIdentifier),
        "app": running.localizedName ?? "",
        "bundleId": running.bundleIdentifier ?? "",
      ]
    }
    throw HelperError("application is not running: \(bundleId ?? name ?? String(pidParam ?? 0))")

  case "hide":
    guard let running = findRunningApp(pid: pidParam, bundleId: bundleId, name: name) else {
      throw HelperError("application is not running")
    }
    try enforceAllowedAppsForPid(running.processIdentifier, allowedApps: allowedApps, context: "hide")
    running.hide()
    return ["ok": true, "pid": Int(running.processIdentifier), "app": running.localizedName ?? ""]

  case "focus-window":
    guard let windowId, let info = cgWindowInfo(windowId: windowId) else {
      throw HelperError("window not found")
    }
    try enforceAllowedAppsForPid(info.pid, allowedApps: allowedApps, context: "focus-window")
    let running = NSRunningApplication(processIdentifier: info.pid)
    running?.activate(options: [.activateIgnoringOtherApps])
    if AXIsProcessTrusted() {
      let budget = AXBudget(deadline: Date().addingTimeInterval(2.0))
      let axApp = AXUIElementCreateApplication(info.pid)
      if let axWin = try? matchWindow(app: axApp, bounds: info.bounds, title: info.title, budget: budget) {
        _ = AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
      }
    }
    return [
      "ok": true,
      "windowId": windowId,
      "pid": Int(info.pid),
      "app": info.appName,
      "bundleId": running?.bundleIdentifier ?? "",
    ]

  default:
    throw HelperError("unknown app action: \(action)", exitCode: 2)
  }
}

// MARK: - menu & select-file

func normalizeMenuSegment(_ raw: String) -> String {
  var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  while s.hasSuffix("...") || s.hasSuffix("…") {
    if s.hasSuffix("...") {
      s = String(s.dropLast(3))
    } else if s.hasSuffix("…") {
      s = String(s.dropLast(1))
    }
    s = s.trimmingCharacters(in: .whitespacesAndNewlines)
  }
  return s.lowercased()
}

func handleMenu(payload: [String: Any]) throws -> [String: Any] {
  guard AXIsProcessTrusted() else { throw HelperError("accessibility-denied") }
  guard let path = (payload["path"] as? [String])?.filter({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
        !path.isEmpty
  else {
    throw HelperError("menu requires a non-empty `path` array of menu item labels", exitCode: 2)
  }

  let allowedApps = payload["allowedApps"] as? [String]
  let pidParam = try parseOptionalPid(payload["pid"]).map { Int($0) }
  let bundleId = payload["bundleId"] as? String
  let name = (payload["name"] as? String) ?? (payload["app"] as? String)
  let windowId = try parseOptionalWindowId(payload["windowId"])

  var targetApp: NSRunningApplication?
  if let windowId {
    guard let info = cgWindowInfo(windowId: windowId) else {
      throw HelperError("window \(windowId) not found")
    }
    targetApp = NSRunningApplication(processIdentifier: info.pid)
  } else if pidParam != nil || bundleId != nil || name != nil {
    targetApp = findRunningApp(pid: pidParam, bundleId: bundleId, name: name)
  } else {
    targetApp = liveFrontmostApp()
  }

  guard let running = targetApp else {
    throw HelperError("application is not running: \(bundleId ?? name ?? String(pidParam ?? 0))")
  }
  let pid = running.processIdentifier
  try enforceAllowedAppsForPid(pid, allowedApps: allowedApps, context: "menu")

  let budget = AXBudget(deadline: Date().addingTimeInterval(3.0))
  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(axCallTimeout))
  let axApp = AXUIElementCreateApplication(pid)
  guard budget.arm(axApp),
        let menuBarObj = axCopy(axApp, kAXMenuBarAttribute),
        CFGetTypeID(menuBarObj) == AXUIElementGetTypeID()
  else {
    throw HelperError("could not read menu bar for application \"\(running.localizedName ?? "")\"")
  }

  var current: AXUIElement = menuBarObj as! AXUIElement
  var openedMenuItems: [AXUIElement] = []
  var menuCompleted = false
  defer {
    if !menuCompleted && !openedMenuItems.isEmpty {
      for opened in openedMenuItems.reversed() {
        AXUIElementSetMessagingTimeout(opened, 0.25)
        _ = AXUIElementPerformAction(opened, kAXCancelAction as CFString)
      }
    }
  }

  for (segIdx, segment) in path.enumerated() {
    let needle = normalizeMenuSegment(segment)
    var candidates: [AXUIElement] = []

    if segIdx == 0 {
      guard budget.arm(current) else { throw HelperError("ax-timeout") }
      candidates = (axCopy(current, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    } else {
      // Unwrap AXMenu inside the matched AXMenuBarItem / AXMenuItem.
      func readSubmenuItems(_ parent: AXUIElement) -> [AXUIElement] {
        guard budget.arm(parent), let children = axCopy(parent, kAXChildrenAttribute) as? [AXUIElement] else {
          return []
        }
        for child in children {
          guard budget.arm(child) else { break }
          let role = (axCopy(child, kAXRoleAttribute) as? String) ?? ""
          if role == "AXMenu" || role == "Menu" {
            guard budget.arm(child) else { return [] }
            return (axCopy(child, kAXChildrenAttribute) as? [AXUIElement]) ?? []
          }
        }
        return children
      }

      candidates = readSubmenuItems(current)
      if candidates.isEmpty && budget.arm(current) {
        // Some apps populate dynamic submenus lazily only after opening.
        openedMenuItems.append(current)
        _ = AXUIElementPerformAction(current, kAXPressAction as CFString)
        usleep(60_000)
        candidates = readSubmenuItems(current)
      }
    }

    var matched: AXUIElement?
    for item in candidates {
      guard budget.arm(item) else { throw HelperError("ax-timeout") }
      let rawTitle = (axCopy(item, kAXTitleAttribute) as? String) ?? ""
      let title = rawTitle.isEmpty ? ((axCopy(item, kAXDescriptionAttribute) as? String) ?? "") : rawTitle
      if title.isEmpty { continue }
      if normalizeMenuSegment(title) == needle {
        matched = item
        break
      }
    }

    guard let found = matched else {
      throw HelperError("menu item not found: \"\(segment)\" (path: \(path.joined(separator: " > ")))")
    }

    if segIdx == path.count - 1 {
      if budget.arm(found), (axCopy(found, kAXEnabledAttribute) as? Bool) == false {
        throw HelperError("menu item is disabled: \"\(segment)\"")
      }
      guard budget.arm(found) else { throw HelperError("ax-timeout") }
      let status = AXUIElementPerformAction(found, kAXPressAction as CFString)
      guard status == .success else {
        throw HelperError(
          "AXUIElementPerformAction(AXPress) on menu item \"\(segment)\" failed with code \(status.rawValue)",
          extra: ["axError": Int(status.rawValue)]
        )
      }
      menuCompleted = true
      return [
        "ok": true,
        "path": path,
        "pid": Int(pid),
        "app": running.localizedName ?? "",
      ]
    }
    current = found
  }

  throw HelperError("menu path traversal failed")
}

let fileDialogConfirmTitles: Set<String> = [
  "open", "upload", "choose", "select", "save", "export", "import", "attach", "insert",
]

let fileDialogSaveTitles: Set<String> = [
  "save", "export",
]

func axRawStringValue(_ element: AXUIElement) -> String? {
  AXUIElementSetMessagingTimeout(element, 0.35)
  guard let raw = axCopy(element, kAXValueAttribute), !isAXError(raw) else { return nil }
  if let s = raw as? String { return s }
  if let attr = raw as? NSAttributedString { return attr.string }
  if let n = raw as? NSNumber { return n.stringValue }
  return nil
}

func axStringAttr(_ element: AXUIElement, _ attr: String) -> String {
  AXUIElementSetMessagingTimeout(element, 0.35)
  return describeValue(axCopy(element, attr)) ?? ""
}

func axElementAlive(_ element: AXUIElement) -> Bool {
  AXUIElementSetMessagingTimeout(element, 0.25)
  var role: AnyObject?
  return AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success
}

func axFocusedElement(app: AXUIElement, targetPid: pid_t) -> AXUIElement? {
  AXUIElementSetMessagingTimeout(app, 0.3)
  if let focused = axCopy(app, "AXFocusedUIElement"),
     CFGetTypeID(focused) == AXUIElementGetTypeID() {
    return (focused as! AXUIElement)
  }
  // Only fall back to system-wide focused element if it belongs to targetPid or
  // macOS's out-of-process Open/Save panel XPC service while targetPid is frontmost.
  let sys = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(sys, 0.3)
  if let focused = axCopy(sys, "AXFocusedUIElement"),
     CFGetTypeID(focused) == AXUIElementGetTypeID() {
    let el = focused as! AXUIElement
    var elPid: pid_t = 0
    if AXUIElementGetPid(el, &elPid) == .success && elPid > 0 {
      if elPid == targetPid {
        return el
      }
      if liveFrontmostApp()?.processIdentifier == targetPid {
        let elBid = NSRunningApplication(processIdentifier: elPid)?.bundleIdentifier?.lowercased() ?? ""
        if elBid == "com.apple.appkit.xpc.openandsavepanelservice" {
          return el
        }
      }
    }
  }
  return nil
}

func collectShallowAXNodes(
  root: AXUIElement,
  maxNodes: Int = 140,
  maxDepth: Int = 8,
  includeSheets: Bool = false,
  skipListContents: Bool = false
) -> [AXUIElement] {
  var result: [AXUIElement] = []
  var queue: [(AXUIElement, Int)] = [(root, 0)]
  var head = 0
  while head < queue.count && result.count < maxNodes {
    let (el, depth) = queue[head]
    head += 1
    result.append(el)
    if depth >= maxDepth { continue }
    AXUIElementSetMessagingTimeout(el, 0.25)
    if skipListContents && depth > 0 {
      let role = axStringAttr(el, kAXRoleAttribute)
      if role == "AXTable" || role == "AXOutline" || role == "AXBrowser" || role == "AXList" {
        continue
      }
    }
    if includeSheets, let sheets = axCopy(el, "AXSheets") as? [AXUIElement] {
      for s in sheets {
        queue.append((s, depth + 1))
      }
    }
    if let children = axCopy(el, kAXChildrenAttribute) as? [AXUIElement] {
      for child in children {
        queue.append((child, depth + 1))
      }
    }
  }
  return result
}

func appendUniqueAX(_ element: AXUIElement, to list: inout [AXUIElement]) {
  if !list.contains(where: { CFEqual($0, element) }) {
    list.append(element)
  }
}

func isSaveAsField(_ element: AXUIElement) -> Bool {
  let role = axStringAttr(element, kAXRoleAttribute)
  if role != "AXTextField" && role != "AXComboBox" { return false }
  let subrole = axStringAttr(element, kAXSubroleAttribute)
  if subrole == "AXSearchField" { return false }
  var titleUiText = ""
  if let titleElObj = axCopy(element, "AXTitleUIElement"),
     CFGetTypeID(titleElObj) == AXUIElementGetTypeID() {
    let titleEl = titleElObj as! AXUIElement
    titleUiText = axStringAttr(titleEl, kAXValueAttribute) + " " + axStringAttr(titleEl, kAXTitleAttribute)
  }
  let combined = [
    axStringAttr(element, "AXIdentifier"),
    axStringAttr(element, kAXTitleAttribute),
    axStringAttr(element, kAXDescriptionAttribute),
    axStringAttr(element, "AXPlaceholderValue"),
    titleUiText,
  ].joined(separator: " ").lowercased()
  return combined.contains("save as") || combined.contains("saveas") || combined.contains("save_as")
    || combined.contains("filename") || combined.contains("file name") || combined.contains("export as")
}

func isGoToFolderContainer(_ element: AXUIElement) -> Bool {
  let title = axStringAttr(element, kAXTitleAttribute).lowercased()
  let ident = axStringAttr(element, "AXIdentifier").lowercased()
  if title.contains("go to") || ident.contains("goto") || ident.contains("go-to") {
    return true
  }
  if let defObj = axCopy(element, "AXDefaultButton"),
     CFGetTypeID(defObj) == AXUIElementGetTypeID() {
    let defTitle = normalizeMenuSegment(axStringAttr(defObj as! AXUIElement, kAXTitleAttribute))
    if defTitle == "go" {
      return true
    }
  }
  return false
}

func isFileDialogElement(_ element: AXUIElement) -> (matched: Bool, isSavePanel: Bool) {
  let ident = axStringAttr(element, "AXIdentifier").lowercased()
  if ident.contains("save-panel") || ident.contains("savepanel") {
    return (true, true)
  }
  if ident.contains("open-panel") || ident.contains("openpanel") {
    return (true, false)
  }
  // Never mistake an already-open Go to Folder sheet/panel for the parent file dialog.
  if isGoToFolderContainer(element) {
    return (false, false)
  }

  let role = axStringAttr(element, kAXRoleAttribute)
  let subrole = axStringAttr(element, kAXSubroleAttribute)
  let isModal = (axCopy(element, "AXModal") as? Bool) == true
  let defObj = axCopy(element, "AXDefaultButton")
  var defaultBtnIsConfirm = false
  var confirmIsSave = false
  if let defObj, CFGetTypeID(defObj) == AXUIElementGetTypeID() {
    let defTitle = normalizeMenuSegment(axStringAttr(defObj as! AXUIElement, kAXTitleAttribute))
    if fileDialogConfirmTitles.contains(defTitle) {
      defaultBtnIsConfirm = true
      if fileDialogSaveTitles.contains(defTitle) { confirmIsSave = true }
    }
  }
  let isDialogLike = role == "AXSheet" || subrole == "AXSheet" || subrole == "AXDialog"
    || subrole == "AXSystemDialog" || isModal || defaultBtnIsConfirm
  if !isDialogLike {
    return (false, false)
  }

  let nodes = collectShallowAXNodes(
    root: element,
    maxNodes: 140,
    maxDepth: 8,
    includeSheets: false,
    skipListContents: true
  )
  var hasOpenSaveIdent = false
  var hasOpenIdent = false
  var isSaveIdent = false
  var hasSaveAsField = false
  var hasCancelBtn = axCopy(element, "AXCancelButton") != nil
  var hasConfirmBtn = defaultBtnIsConfirm
  var hasFileBrowser = false

  for node in nodes {
    let nodeRole = axStringAttr(node, kAXRoleAttribute)
    let nodeIdent = axStringAttr(node, "AXIdentifier").lowercased()
    if nodeIdent.contains("open-panel") || nodeIdent.contains("openpanel")
      || nodeIdent.contains("nsopenpanel") {
      hasOpenSaveIdent = true
      hasOpenIdent = true
    }
    if nodeIdent.contains("save-panel") || nodeIdent.contains("savepanel")
      || nodeIdent.contains("nssavepanel") {
      hasOpenSaveIdent = true
      isSaveIdent = true
    }
    if nodeRole == "AXBrowser" || nodeRole == "AXOutline" || nodeRole == "AXSplitGroup"
      || nodeRole == "AXColumn" || nodeRole == "AXTable" {
      hasFileBrowser = true
    }
    if nodeRole == "AXTextField" || nodeRole == "AXComboBox" {
      if isSaveAsField(node) { hasSaveAsField = true }
    }
    if nodeRole == "AXButton" {
      let title = normalizeMenuSegment(axStringAttr(node, kAXTitleAttribute))
      if title == "cancel" { hasCancelBtn = true }
      if fileDialogConfirmTitles.contains(title) {
        hasConfirmBtn = true
        if fileDialogSaveTitles.contains(title) { confirmIsSave = true }
      }
    }
  }

  if hasOpenSaveIdent {
    // NSOpenPanel subclasses NSSavePanel, so internal subviews can carry save-panel identifiers.
    return (true, hasSaveAsField || confirmIsSave || (isSaveIdent && !hasOpenIdent))
  }
  if hasCancelBtn && hasConfirmBtn && (hasFileBrowser || hasSaveAsField) {
    return (true, hasSaveAsField || confirmIsSave)
  }
  return (false, false)
}

func findActiveFileDialog(app: AXUIElement, targetPid: pid_t) -> (panel: AXUIElement, isSavePanel: Bool)? {
  AXUIElementSetMessagingTimeout(app, 0.35)
  var candidates: [AXUIElement] = []

  func collectSheetsAndDirect(_ win: AXUIElement) {
    AXUIElementSetMessagingTimeout(win, 0.3)
    if let sheets = axCopy(win, "AXSheets") as? [AXUIElement] {
      for s in sheets { appendUniqueAX(s, to: &candidates) }
    }
    if let children = axCopy(win, kAXChildrenAttribute) as? [AXUIElement] {
      for ch in children {
        let r = axStringAttr(ch, kAXRoleAttribute)
        if r == "AXSheet" { appendUniqueAX(ch, to: &candidates) }
      }
    }
  }

  if let focusedWin = axCopy(app, kAXFocusedWindowAttribute),
     CFGetTypeID(focusedWin) == AXUIElementGetTypeID() {
    let win = focusedWin as! AXUIElement
    collectSheetsAndDirect(win)
    appendUniqueAX(win, to: &candidates)
  }

  if let mainWin = axCopy(app, "AXMainWindow"),
     CFGetTypeID(mainWin) == AXUIElementGetTypeID() {
    let win = mainWin as! AXUIElement
    collectSheetsAndDirect(win)
    appendUniqueAX(win, to: &candidates)
  }

  if let allWindows = axCopy(app, kAXWindowsAttribute) as? [AXUIElement] {
    for win in allWindows {
      collectSheetsAndDirect(win)
      appendUniqueAX(win, to: &candidates)
    }
  }

  if let focusedEl = axFocusedElement(app: app, targetPid: targetPid),
     let ownerWin = axCopy(focusedEl, "AXWindow"),
     CFGetTypeID(ownerWin) == AXUIElementGetTypeID() {
    let win = ownerWin as! AXUIElement
    collectSheetsAndDirect(win)
    appendUniqueAX(win, to: &candidates)
  }

  for candidate in candidates {
    let check = isFileDialogElement(candidate)
    if check.matched {
      return (candidate, check.isSavePanel)
    }
  }
  return nil
}

func isLikelyGoToFolderField(_ el: AXUIElement) -> Bool {
  let role = axStringAttr(el, kAXRoleAttribute)
  guard role == "AXTextField" || role == "AXComboBox" else { return false }
  let subrole = axStringAttr(el, kAXSubroleAttribute)
  if subrole == "AXSearchField" { return false }
  if isSaveAsField(el) { return false }
  if !axValueEditable(el) { return false }
  let combined = [
    axStringAttr(el, "AXIdentifier"),
    axStringAttr(el, kAXTitleAttribute),
    axStringAttr(el, kAXDescriptionAttribute),
    axStringAttr(el, "AXPlaceholderValue"),
  ].joined(separator: " ").lowercased()
  if combined.contains("go to") || combined.contains("goto") || combined.contains("folder")
    || combined.contains("path") || combined.contains("location") {
    return true
  }
  return false
}

func findEditablePathField(in container: AXUIElement) -> AXUIElement? {
  let nodes = collectShallowAXNodes(
    root: container,
    maxNodes: 80,
    maxDepth: 6,
    includeSheets: false,
    skipListContents: true
  )
  for node in nodes {
    let role = axStringAttr(node, kAXRoleAttribute)
    guard role == "AXTextField" || role == "AXComboBox" else { continue }
    let subrole = axStringAttr(node, kAXSubroleAttribute)
    if subrole == "AXSearchField" { continue }
    if isSaveAsField(node) { continue }
    if axValueEditable(node) {
      return node
    }
  }
  return nil
}

func findGoToFolderInput(
  panel: AXUIElement,
  app: AXUIElement,
  targetPid: pid_t,
  allowHeuristicFallback: Bool
) -> (field: AXUIElement, container: AXUIElement?)? {
  // 1. Nested AXSheets or AXPopovers attached directly to the Open/Save panel.
  var nestedContainers: [AXUIElement] = []
  AXUIElementSetMessagingTimeout(panel, 0.3)
  if let sheets = axCopy(panel, "AXSheets") as? [AXUIElement] {
    for s in sheets { appendUniqueAX(s, to: &nestedContainers) }
  }
  if let children = axCopy(panel, kAXChildrenAttribute) as? [AXUIElement] {
    for ch in children {
      let r = axStringAttr(ch, kAXRoleAttribute)
      if r == "AXSheet" || r == "AXPopover" || r == "AXWindow" {
        appendUniqueAX(ch, to: &nestedContainers)
      }
    }
  }
  for container in nestedContainers {
    if let field = findEditablePathField(in: container) {
      return (field, container)
    }
  }

  // 2. Separate popup/floating/dialog window of the app (macOS 12–15 Go to Folder floating panel).
  var otherWindows: [AXUIElement] = []
  var focusedWinEl: AXUIElement? = nil
  if let focusedWin = axCopy(app, kAXFocusedWindowAttribute),
     CFGetTypeID(focusedWin) == AXUIElementGetTypeID() {
    let fw = focusedWin as! AXUIElement
    focusedWinEl = fw
    appendUniqueAX(fw, to: &otherWindows)
  }
  if let allWindows = axCopy(app, kAXWindowsAttribute) as? [AXUIElement] {
    for w in allWindows { appendUniqueAX(w, to: &otherWindows) }
  }
  for win in otherWindows {
    if CFEqual(win, panel) { continue }
    let role = axStringAttr(win, kAXRoleAttribute)
    let subrole = axStringAttr(win, kAXSubroleAttribute)
    let isGoNamed = isGoToFolderContainer(win)
    let isGoCandidate = isGoNamed
      || role == "AXSheet" || role == "AXPopover"
      || subrole == "AXSheet" || subrole == "AXDialog" || subrole == "AXSystemDialog"
      || subrole == "AXFloatingWindow" || subrole == "AXPopover" || subrole == "AXUnknown"
    if !isGoCandidate { continue }
    if let field = findEditablePathField(in: win) {
      if isGoNamed || isLikelyGoToFolderField(field) {
        return (field, win)
      }
      // Only allow size-only fallback AFTER Cmd+Shift+G was sent and focus is on this popup.
      if allowHeuristicFallback,
         let fw = focusedWinEl, CFEqual(fw, win),
         let size = axSize(axCopy(win, kAXSizeAttribute)),
         size.height > 20, size.height < 460 {
        return (field, win)
      }
    }
  }

  // 3. Focused UI element matching Go to Folder heuristics.
  if let focused = axFocusedElement(app: app, targetPid: targetPid), isLikelyGoToFolderField(focused) {
    var ownerContainer: AXUIElement? = nil
    if let winObj = axCopy(focused, "AXWindow"),
       CFGetTypeID(winObj) == AXUIElementGetTypeID() {
      let w = winObj as! AXUIElement
      if !CFEqual(w, panel) { ownerContainer = w }
    }
    return (focused, ownerContainer)
  }

  return nil
}

func axAppContainsWindow(_ ownerApp: AXUIElement, target: AXUIElement) -> Bool {
  AXUIElementSetMessagingTimeout(ownerApp, 0.3)

  func windowOrSheetsMatch(_ win: AXUIElement) -> Bool {
    if CFEqual(win, target) { return true }
    AXUIElementSetMessagingTimeout(win, 0.25)
    if let sheets = axCopy(win, "AXSheets") as? [AXUIElement],
       sheets.contains(where: { CFEqual($0, target) }) {
      return true
    }
    if let children = axCopy(win, kAXChildrenAttribute) as? [AXUIElement] {
      for ch in children {
        if CFEqual(ch, target) { return true }
      }
    }
    return false
  }

  if let focusedWin = axCopy(ownerApp, kAXFocusedWindowAttribute),
     CFGetTypeID(focusedWin) == AXUIElementGetTypeID(),
     windowOrSheetsMatch(focusedWin as! AXUIElement) {
    return true
  }
  if let mainWin = axCopy(ownerApp, "AXMainWindow"),
     CFGetTypeID(mainWin) == AXUIElementGetTypeID(),
     windowOrSheetsMatch(mainWin as! AXUIElement) {
    return true
  }
  if let allWindows = axCopy(ownerApp, kAXWindowsAttribute) as? [AXUIElement] {
    for win in allWindows {
      if windowOrSheetsMatch(win) { return true }
    }
  }
  return false
}

func isGoToFolderStillOpen(
  goField: AXUIElement,
  goContainer: AXUIElement?,
  panel: AXUIElement,
  app: AXUIElement,
  targetPid: pid_t
) -> Bool {
  if let container = goContainer {
    if !axElementAlive(container) { return false }
    if let sheets = axCopy(panel, "AXSheets") as? [AXUIElement],
       sheets.contains(where: { CFEqual($0, container) }) {
      return true
    }
    if let children = axCopy(panel, kAXChildrenAttribute) as? [AXUIElement],
       children.contains(where: { CFEqual($0, container) }) {
      return true
    }
    if axAppContainsWindow(app, target: container) {
      return true
    }
    // Out-of-process XPC openAndSavePanelService containers belong to a different PID than `app`.
    var containerPid: pid_t = 0
    if AXUIElementGetPid(container, &containerPid) == .success && containerPid > 0 && containerPid != targetPid {
      if axAppContainsWindow(AXUIElementCreateApplication(containerPid), target: container) {
        return true
      }
    }
    if let focused = axFocusedElement(app: app, targetPid: targetPid),
       let ownerWin = axCopy(focused, "AXWindow"),
       CFGetTypeID(ownerWin) == AXUIElementGetTypeID(),
       CFEqual(ownerWin as! AXUIElement, container) {
      return true
    }
    return false
  }
  if findGoToFolderInput(panel: panel, app: app, targetPid: targetPid, allowHeuristicFallback: false) != nil {
    return true
  }
  if axElementAlive(goField), (axCopy(goField, kAXFocusedAttribute) as? Bool) == true {
    return true
  }
  return false
}

func findGoButton(in container: AXUIElement?) -> AXUIElement? {
  guard let container else { return nil }
  if let defObj = axCopy(container, "AXDefaultButton"),
     CFGetTypeID(defObj) == AXUIElementGetTypeID() {
    let btn = defObj as! AXUIElement
    if (axCopy(btn, kAXEnabledAttribute) as? Bool) != false {
      return btn
    }
  }
  let nodes = collectShallowAXNodes(
    root: container,
    maxNodes: 60,
    maxDepth: 5,
    includeSheets: false,
    skipListContents: true
  )
  for node in nodes {
    guard axStringAttr(node, kAXRoleAttribute) == "AXButton" else { continue }
    let title = normalizeMenuSegment(axStringAttr(node, kAXTitleAttribute))
    if title == "go", (axCopy(node, kAXEnabledAttribute) as? Bool) != false {
      return node
    }
  }
  return nil
}

func findSaveAsTextField(in panel: AXUIElement) -> AXUIElement? {
  let nodes = collectShallowAXNodes(
    root: panel,
    maxNodes: 140,
    maxDepth: 8,
    includeSheets: false,
    skipListContents: true
  )
  for node in nodes {
    if isSaveAsField(node) && axValueEditable(node) {
      return node
    }
  }
  return nil
}

func findConfirmButton(in panel: AXUIElement) -> (button: AXUIElement, title: String, enabled: Bool)? {
  AXUIElementSetMessagingTimeout(panel, 0.3)
  if let defObj = axCopy(panel, "AXDefaultButton"),
     CFGetTypeID(defObj) == AXUIElementGetTypeID() {
    let btn = defObj as! AXUIElement
    let title = axStringAttr(btn, kAXTitleAttribute)
    let enabled = (axCopy(btn, kAXEnabledAttribute) as? Bool) != false
    return (btn, title.isEmpty ? "Open" : title, enabled)
  }
  let nodes = collectShallowAXNodes(
    root: panel,
    maxNodes: 140,
    maxDepth: 8,
    includeSheets: false,
    skipListContents: true
  )
  for node in nodes {
    guard axStringAttr(node, kAXRoleAttribute) == "AXButton" else { continue }
    let rawTitle = axStringAttr(node, kAXTitleAttribute)
    let norm = normalizeMenuSegment(rawTitle)
    if fileDialogConfirmTitles.contains(norm) {
      let enabled = (axCopy(node, kAXEnabledAttribute) as? Bool) != false
      return (node, rawTitle, enabled)
    }
  }
  return nil
}

func findNestedAlertSheet(on panel: AXUIElement) -> String? {
  AXUIElementSetMessagingTimeout(panel, 0.3)
  guard let sheets = axCopy(panel, "AXSheets") as? [AXUIElement], !sheets.isEmpty else { return nil }
  for sheet in sheets {
    if findEditablePathField(in: sheet) != nil { continue }
    let nodes = collectShallowAXNodes(root: sheet, maxNodes: 40, maxDepth: 4, includeSheets: false)
    var texts: [String] = []
    for node in nodes {
      let role = axStringAttr(node, kAXRoleAttribute)
      if role == "AXStaticText" {
        let t = axStringAttr(node, kAXValueAttribute)
        if !t.isEmpty { texts.append(t) }
      }
    }
    return texts.isEmpty ? "confirmation sheet" : texts.prefix(2).joined(separator: " — ")
  }
  return nil
}

// O(1) check that `panel` is still alive and attached/present in `app` (or its XPC panel host) without re-running BFS.
func isFileDialogStillOpen(panel: AXUIElement, app: AXUIElement, targetPid: pid_t) -> Bool {
  if !axElementAlive(panel) { return false }
  if axAppContainsWindow(app, target: panel) {
    return true
  }
  var panelPid: pid_t = 0
  if AXUIElementGetPid(panel, &panelPid) == .success && panelPid > 0 && panelPid != targetPid {
    if axAppContainsWindow(AXUIElementCreateApplication(panelPid), target: panel) {
      return true
    }
  }
  if let focused = axFocusedElement(app: app, targetPid: targetPid),
     let ownerWin = axCopy(focused, "AXWindow"),
     CFGetTypeID(ownerWin) == AXUIElementGetTypeID(),
     CFEqual(ownerWin as! AXUIElement, panel) {
    return true
  }
  return false
}

func normalizeComparablePath(_ raw: String) -> String {
  var s = (raw.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).expandingTildeInPath
  while s.count > 1 && s.hasSuffix("/") {
    s.removeLast()
  }
  return s
}

func pathFieldMatches(actual: String, target: String) -> Bool {
  let trimmed = actual.trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.isEmpty { return false }
  return normalizeComparablePath(trimmed) == normalizeComparablePath(target)
}

func probePathStat(_ path: String) -> (exists: Bool, isDir: Bool, definiteNotFound: Bool) {
  var st = Darwin.stat()
  let rc: Int32 = stat(path, &st)
  if rc == 0 {
    let isDirectory = (st.st_mode & mode_t(S_IFMT)) == mode_t(S_IFDIR)
    return (true, isDirectory, false)
  }
  let err = errno
  if err == ENOENT || err == ENOTDIR {
    return (false, false, true)
  }
  // EACCES / EPERM (e.g., TCC-restricted folder that target app's powerbox can still open)
  return (false, false, false)
}

func checkSelectFileTakeover(_ watcher: DaemonTakeoverWatcher?, since seq: UInt64) throws {
  if let watcher, watcher.hasTriggered(since: seq) {
    throw HelperError("user-takeover: select-file aborted", extra: ["takeover": true])
  }
}

func assertSelectFileTargetFrontmost(targetPid: pid_t, allowedApps: [String]?, context: String) throws {
  try enforceAllowedAppsFrontmost(allowedApps: allowedApps, context: context)
  guard let front = liveFrontmostApp(), front.processIdentifier == targetPid else {
    let actualName = liveFrontmostApp()?.localizedName ?? "unknown"
    throw HelperError(
      "select-file aborted: focus changed away from target application during \(context) (frontmost: \"\(actualName)\")",
      extra: ["stage": "focus-lost"]
    )
  }
}

func enterTextIntoFieldVerified(
  _ field: AXUIElement,
  text: String,
  matchPath: Bool,
  targetPid: pid_t,
  allowedApps: [String]?,
  source: CGEventSource?,
  watcher: DaemonTakeoverWatcher?,
  startSeq: UInt64
) throws -> String {
  try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "field entry")
  AXUIElementSetMessagingTimeout(field, 0.35)
  _ = AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  usleep(25_000)

  func clearField() throws {
    try checkSelectFileTakeover(watcher, since: startSeq)
    try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "field clear")
    postKeyPress(source: source, keyCode: 0, flags: .maskCommand) // Cmd+A
    usleep(20_000)
    postKeyPress(source: source, keyCode: 51, flags: []) // Backspace
    usleep(25_000)
  }

  func matchesFieldValue(_ actual: String) -> Bool {
    if matchPath {
      return pathFieldMatches(actual: actual, target: text)
    }
    return actual.trimmingCharacters(in: .whitespacesAndNewlines) == text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  try clearField()

  var prevText: String? = nil
  var hadPrev = false
  var expectedChangeCount = 0
  var canUseClipboard = false

  pasteboardLock.lock()
  do {
    defer { pasteboardLock.unlock() }
    let pb = NSPasteboard.general
    if !pasteboardHasNonText(pb) {
      prevText = pb.string(forType: .string)
      hadPrev = (prevText != nil)
      pb.clearContents()
      if pb.setString(text, forType: .string) {
        expectedChangeCount = pb.changeCount
        canUseClipboard = true
      }
    }
  }

  var method = "clipboard"
  if canUseClipboard {
    defer {
      pasteboardLock.lock()
      defer { pasteboardLock.unlock() }
      let pb = NSPasteboard.general
      if pb.changeCount == expectedChangeCount {
        pb.clearContents()
        if hadPrev, let prev = prevText {
          _ = pb.setString(prev, forType: .string)
        }
      }
    }
    try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "paste")
    postKeyPress(source: source, keyCode: 9, flags: .maskCommand) // Cmd+V
    var landed = false
    let pasteDeadline = Date().addingTimeInterval(0.45)
    while Date() < pasteDeadline {
      try checkSelectFileTakeover(watcher, since: startSeq)
      usleep(40_000)
      if let val = axRawStringValue(field), matchesFieldValue(val) {
        landed = true
        break
      }
    }
    if !landed {
      usleep(80_000)
    }
  } else if matchPath {
    // For Go to Folder with non-text clipboard, direct typing fires AppKit's controlTextDidChange
    // path resolver reliably (unlike AXSetValue alone).
    method = "type-fallback"
    try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "type")
    executeTypePlan(buildTypePlan(text), delayMs: 2, source: source)
    usleep(80_000)
  } else {
    method = "ax-set-value"
    let setStatus = AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFString)
    usleep(40_000)
    if setStatus != .success || (axRawStringValue(field).map { !matchesFieldValue($0) } ?? false) {
      try clearField()
      method = "type-fallback"
      try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "type")
      executeTypePlan(buildTypePlan(text), delayMs: 2, source: source)
      usleep(60_000)
    }
  }

  // Verify raw AX value (preserving empty string ""); if mismatched or empty, re-focus, clear, and retry.
  if let currentStr = axRawStringValue(field), !matchesFieldValue(currentStr) {
    _ = AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(20_000)
    try clearField()
    if !matchPath && method != "ax-set-value" {
      if AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFString) == .success {
        method = "ax-set-value"
        usleep(40_000)
      }
    } else if method != "type-fallback" {
      method = "type-fallback"
      try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "type retry")
      executeTypePlan(buildTypePlan(text), delayMs: 2, source: source)
      usleep(80_000)
    } else if AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, text as CFString) == .success {
      method = "ax-set-value"
      usleep(40_000)
    }
    if let afterRetry = axRawStringValue(field), !matchesFieldValue(afterRetry) {
      throw HelperError(
        "select-file: failed to enter text into dialog field (got \"\(afterRetry)\")",
        extra: ["stage": "path-entry-failed", "dialogStillOpen": true]
      )
    }
  }

  return method
}

func dismissGoToFolder(
  goContainer: AXUIElement?,
  goField: AXUIElement,
  panel: AXUIElement,
  app: AXUIElement,
  targetPid: pid_t,
  allowedApps: [String]?,
  source: CGEventSource?,
  watcher: DaemonTakeoverWatcher?,
  startSeq: UInt64
) {
  // Never post synthetic dismissal events after user takeover or if Go to Folder already closed.
  if let watcher, watcher.hasTriggered(since: startSeq) {
    return
  }
  guard isGoToFolderStillOpen(goField: goField, goContainer: goContainer, panel: panel, app: app, targetPid: targetPid) else {
    return
  }
  // Prefer background AXCancel on the Go to Folder sheet/popover so we avoid pressing
  // global Escape (which could trigger a standalone non-daemon takeover watcher).
  if let container = goContainer {
    AXUIElementSetMessagingTimeout(container, 0.3)
    if AXUIElementPerformAction(container, kAXCancelAction as CFString) == .success {
      usleep(120_000)
      if !isGoToFolderStillOpen(goField: goField, goContainer: goContainer, panel: panel, app: app, targetPid: targetPid) {
        return
      }
    }
  }
  if let watcher, watcher.hasTriggered(since: startSeq) {
    return
  }
  if (try? assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "dismiss Go to Folder")) != nil {
    watcher?.suppressEsc(untilMs: Date().timeIntervalSince1970 * 1000 + 600)
    postKeyPress(source: source, keyCode: 53, flags: []) // Escape
    usleep(140_000)
  }
}

func navigateGoToFolderVerified(
  panel: AXUIElement,
  app: AXUIElement,
  targetPid: pid_t,
  allowedApps: [String]?,
  targetPath: String,
  appName: String,
  source: CGEventSource?,
  watcher: DaemonTakeoverWatcher?,
  startSeq: UInt64
) throws -> String {
  // 1. Reuse Go to Folder ONLY if strict Go-to-Folder heuristics match; otherwise open with Cmd+Shift+G.
  var goTarget = findGoToFolderInput(panel: panel, app: app, targetPid: targetPid, allowHeuristicFallback: false)
  if goTarget == nil {
    let prevFocused = axFocusedElement(app: app, targetPid: targetPid)
    let openDeadline = Date().addingTimeInterval(2.4)
    for openAttempt in 0..<2 {
      if Date() >= openDeadline { break }
      try checkSelectFileTakeover(watcher, since: startSeq)
      try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "open Go to Folder")
      postKeyPress(source: source, keyCode: 5, flags: [.maskCommand, .maskShift]) // Cmd+Shift+G
      let attemptDeadline = min(openDeadline, Date().addingTimeInterval(openAttempt == 0 ? 1.3 : 1.0))
      while Date() < attemptDeadline {
        try checkSelectFileTakeover(watcher, since: startSeq)
        usleep(45_000)
        if let found = findGoToFolderInput(panel: panel, app: app, targetPid: targetPid, allowHeuristicFallback: true) {
          goTarget = found
          break
        }
        if let focused = axFocusedElement(app: app, targetPid: targetPid) {
          let changed = prevFocused.map { !CFEqual($0, focused) } ?? true
          let role = axStringAttr(focused, kAXRoleAttribute)
          let subrole = axStringAttr(focused, kAXSubroleAttribute)
          if changed && (role == "AXTextField" || role == "AXComboBox")
            && subrole != "AXSearchField" && !isSaveAsField(focused) && axValueEditable(focused) {
            var ownerContainer: AXUIElement? = nil
            if let winObj = axCopy(focused, "AXWindow"),
               CFGetTypeID(winObj) == AXUIElementGetTypeID() {
              let w = winObj as! AXUIElement
              if !CFEqual(w, panel) { ownerContainer = w }
            }
            goTarget = (focused, ownerContainer)
            break
          }
        }
      }
      if goTarget != nil { break }
    }
  }

  guard let go = goTarget else {
    throw HelperError(
      "select-file: Go to Folder input did not open in \"\(appName)\" file dialog",
      extra: ["stage": "go-to-folder-open-failed", "path": targetPath, "dialogStillOpen": true]
    )
  }

  // 2. Clear and enter the target path, waiting for AX confirmation before restoring clipboard.
  let method: String
  do {
    method = try enterTextIntoFieldVerified(
      go.field,
      text: targetPath,
      matchPath: true,
      targetPid: targetPid,
      allowedApps: allowedApps,
      source: source,
      watcher: watcher,
      startSeq: startSeq
    )
  } catch {
    dismissGoToFolder(
      goContainer: go.container,
      goField: go.field,
      panel: panel,
      app: app,
      targetPid: targetPid,
      allowedApps: allowedApps,
      source: source,
      watcher: watcher,
      startSeq: startSeq
    )
    throw error
  }

  // Allow macOS Go to Folder path resolution/autocomplete to settle before confirming.
  usleep(160_000)
  try checkSelectFileTakeover(watcher, since: startSeq)
  try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "confirm Go to Folder")

  // 3. Press Return to navigate Go to Folder, polling until the Go to Folder sheet/popover closes.
  postKeyPress(source: source, keyCode: 36, flags: []) // Return
  var goClosed = false
  var sentSecondConfirm = false
  let confirmStart = Date()
  let confirmDeadline = confirmStart.addingTimeInterval(1.8)
  while Date() < confirmDeadline {
    try checkSelectFileTakeover(watcher, since: startSeq)
    usleep(50_000)
    if !isGoToFolderStillOpen(goField: go.field, goContainer: go.container, panel: panel, app: app, targetPid: targetPid) {
      goClosed = true
      break
    }
    // If Go to Folder is still open after ~650ms and its field is still alive/active
    // (e.g., first Return only accepted autocomplete), click "Go" or send Return once more.
    if !sentSecondConfirm && Date().timeIntervalSince(confirmStart) >= 0.65 && axElementAlive(go.field) {
      sentSecondConfirm = true
      if let goBtn = findGoButton(in: go.container),
         AXUIElementPerformAction(goBtn, kAXPressAction as CFString) == .success {
        continue
      }
      if isGoToFolderStillOpen(goField: go.field, goContainer: go.container, panel: panel, app: app, targetPid: targetPid) {
        try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "retry Go to Folder")
        postKeyPress(source: source, keyCode: 36, flags: [])
      }
    }
  }

  if !goClosed {
    dismissGoToFolder(
      goContainer: go.container,
      goField: go.field,
      panel: panel,
      app: app,
      targetPid: targetPid,
      allowedApps: allowedApps,
      source: source,
      watcher: watcher,
      startSeq: startSeq
    )
    throw HelperError(
      "select-file: Go to Folder did not accept path \"\(targetPath)\" (dismissed Go to Folder popover; verify the path exists and is accessible)",
      extra: ["stage": "go-to-folder-stuck", "path": targetPath, "dialogStillOpen": true]
    )
  }

  return method
}

func handleSelectFile(
  payload: [String: Any],
  dryRun: Bool = false,
  watcher: DaemonTakeoverWatcher? = nil
) throws -> [String: Any] {
  var paths: [String] = []
  if let arr = payload["paths"] as? [String] {
    paths = arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
  } else if let single = payload["path"] as? String {
    let trimmed = single.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty { paths = [trimmed] }
  }
  guard let firstPath = paths.first else {
    throw HelperError("select-file requires a non-empty `paths` array", exitCode: 2)
  }
  if paths.count > 1 {
    throw HelperError("select-file supports one file path at a time (received \(paths.count)); pass a single path", exitCode: 2)
  }
  let expandedPath = normalizeComparablePath(firstPath)
  guard expandedPath.hasPrefix("/") else {
    throw HelperError("select-file requires an absolute path (or ~/...): got \"\(firstPath)\"", exitCode: 2)
  }

  if dryRun {
    let probed = probePathStat(expandedPath)
    return [
      "ok": true,
      "dryRun": true,
      "paths": paths,
      "selected": expandedPath,
      "exists": probed.exists,
    ]
  }

  guard AXIsProcessTrusted() else { throw HelperError("accessibility-denied") }

  let startTakeoverSeq = watcher?.currentTakeoverSequence() ?? 0
  let allowedApps = payload["allowedApps"] as? [String]
  let windowId = try parseOptionalWindowId(payload["windowId"])
  let pidParam = try parseOptionalPid(payload["pid"]).map { Int($0) }
  let bundleId = payload["bundleId"] as? String
  let name = (payload["name"] as? String) ?? (payload["app"] as? String)

  var expectedPid: pid_t? = nil
  if let windowId {
    var focusPayload: [String: Any] = ["action": "focus-window", "windowId": windowId]
    if let allowedApps { focusPayload["allowedApps"] = allowedApps }
    let focusRes = try handleApp(payload: focusPayload)
    if let p = intValue(focusRes["pid"]), let validPid = safePid(p) {
      expectedPid = validPid
    }
  } else if pidParam != nil || bundleId != nil || name != nil {
    var focusPayload: [String: Any] = ["action": "focus"]
    if let pidParam { focusPayload["pid"] = pidParam }
    if let bundleId { focusPayload["bundleId"] = bundleId }
    if let name { focusPayload["name"] = name }
    if let allowedApps { focusPayload["allowedApps"] = allowedApps }
    let focusRes = try handleApp(payload: focusPayload)
    if let p = intValue(focusRes["pid"]), let validPid = safePid(p) {
      expectedPid = validPid
    }
  }

  if let targetPid = expectedPid {
    var activated = false
    let focusDeadline = Date().addingTimeInterval(0.6)
    while Date() < focusDeadline {
      try checkSelectFileTakeover(watcher, since: startTakeoverSeq)
      if liveFrontmostApp()?.processIdentifier == targetPid {
        activated = true
        break
      }
      usleep(40_000)
    }
    if !activated {
      let actualName = liveFrontmostApp()?.localizedName ?? "unknown"
      throw HelperError("select-file target application (pid \(targetPid)) did not become frontmost (frontmost: \"\(actualName)\")")
    }
    usleep(40_000)
  }

  try enforceAllowedAppsFrontmost(allowedApps: allowedApps, context: "select-file")

  guard let frontApp = liveFrontmostApp() else {
    throw HelperError("select-file: no frontmost application found", extra: ["stage": "no-app"])
  }
  let targetPid = expectedPid ?? frontApp.processIdentifier
  let frontAppName = NSRunningApplication(processIdentifier: targetPid)?.localizedName ?? frontApp.localizedName ?? "application"
  let axApp = AXUIElementCreateApplication(targetPid)
  AXUIElementSetMessagingTimeout(axApp, 0.4)

  // 1. Wait up to 1.4s wall-clock for an active Open/Save file dialog (never blindly send Cmd+Shift+G without one).
  var dialogMatch: (panel: AXUIElement, isSavePanel: Bool)? = nil
  let dialogDeadline = Date().addingTimeInterval(1.4)
  while true {
    try checkSelectFileTakeover(watcher, since: startTakeoverSeq)
    if let found = findActiveFileDialog(app: axApp, targetPid: targetPid) {
      dialogMatch = found
      break
    }
    if Date() >= dialogDeadline { break }
    usleep(50_000)
  }
  guard let dialog = dialogMatch else {
    throw HelperError(
      "select-file: no open or save file dialog is currently visible in \"\(frontAppName)\". Trigger the upload/open/save button before calling select_file.",
      extra: ["stage": "no-dialog", "app": frontAppName]
    )
  }

  let panel = dialog.panel
  let isSavePanel = dialog.isSavePanel

  // 2. Validate path with POSIX stat (only fail early on definite ENOENT/ENOTDIR so TCC EACCES/EPERM
  //    on ~/Desktop or ~/Documents never triggers a blocking consent alert or false failure).
  let probed = probePathStat(expandedPath)
  var goToPath = expandedPath
  var saveFileName: String? = nil

  if isSavePanel {
    if !probed.exists || !probed.isDir {
      let parentDir = (expandedPath as NSString).deletingLastPathComponent
      let fileName = (expandedPath as NSString).lastPathComponent
      let parentProbe = probePathStat(parentDir)
      if parentProbe.definiteNotFound || (parentProbe.exists && !parentProbe.isDir) {
        throw HelperError(
          "select-file: target directory does not exist: \"\(parentDir)\"",
          extra: ["stage": "dir-not-found", "path": expandedPath, "dialogStillOpen": true]
        )
      }
      goToPath = parentDir
      if !fileName.isEmpty { saveFileName = fileName }
    }
  } else if probed.definiteNotFound {
    throw HelperError(
      "select-file: file does not exist at path \"\(expandedPath)\"",
      extra: ["stage": "file-not-found", "path": expandedPath, "dialogStillOpen": true]
    )
  }

  let source = makeEventSource()

  // 3. Navigate Go to Folder and verify it closed cleanly.
  let pasteMethod = try navigateGoToFolderVerified(
    panel: panel,
    app: axApp,
    targetPid: targetPid,
    allowedApps: allowedApps,
    targetPath: goToPath,
    appName: frontAppName,
    source: source,
    watcher: watcher,
    startSeq: startTakeoverSeq
  )

  // If Save panel with a filename, populate the "Save As:" field after navigating to the directory.
  if let fileName = saveFileName {
    usleep(100_000)
    guard let saveField = findSaveAsTextField(in: panel) else {
      throw HelperError(
        "select-file: navigated to \"\(goToPath)\", but could not find the Save As filename field in the Save dialog (refusing to save under a default filename)",
        extra: ["stage": "save-as-field-not-found", "path": expandedPath, "dialogStillOpen": true]
      )
    }
    _ = try enterTextIntoFieldVerified(
      saveField,
      text: fileName,
      matchPath: false,
      targetPid: targetPid,
      allowedApps: allowedApps,
      source: source,
      watcher: watcher,
      startSeq: startTakeoverSeq
    )
  }

  // 4. Wait up to 1.8s wall-clock for the panel's confirm button (Open/Upload/Choose/Save) to become enabled.
  usleep(120_000)
  var confirmInfo: (button: AXUIElement, title: String, enabled: Bool)? = nil
  let enableDeadline = Date().addingTimeInterval(1.8)
  while true {
    try checkSelectFileTakeover(watcher, since: startTakeoverSeq)
    if !isFileDialogStillOpen(panel: panel, app: axApp, targetPid: targetPid) {
      throw HelperError(
        "select-file: file dialog closed unexpectedly before confirming \"\(expandedPath)\"",
        extra: ["stage": "dialog-closed-unexpectedly", "path": expandedPath]
      )
    }
    confirmInfo = findConfirmButton(in: panel)
    if let info = confirmInfo, info.enabled {
      break
    }
    if Date() >= enableDeadline { break }
    usleep(50_000)
  }

  if let info = confirmInfo, !info.enabled {
    throw HelperError(
      "select-file: navigated to \"\(expandedPath)\", but the \"\(info.title)\" button remained disabled (check that the file type is accepted by this dialog)",
      extra: ["stage": "confirm-disabled", "path": expandedPath, "dialogStillOpen": true]
    )
  }

  // 5. Confirm the file dialog via AXPress on the default button (fallback to Return)
  // and poll up to 2.6s wall-clock until the dialog actually closes.
  var pressedConfirm = false
  if let info = confirmInfo {
    AXUIElementSetMessagingTimeout(info.button, 0.5)
    if AXUIElementPerformAction(info.button, kAXPressAction as CFString) == .success {
      pressedConfirm = true
    }
  }
  if !pressedConfirm {
    try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "confirm file dialog")
    postKeyPress(source: source, keyCode: 36, flags: []) // Return
  }

  var dialogClosed = false
  var sentFallbackReturn = false
  let closeStart = Date()
  let closeDeadline = closeStart.addingTimeInterval(2.6)
  while Date() < closeDeadline {
    try checkSelectFileTakeover(watcher, since: startTakeoverSeq)
    usleep(60_000)
    if !isFileDialogStillOpen(panel: panel, app: axApp, targetPid: targetPid) {
      dialogClosed = true
      break
    }
    if let alertMsg = findNestedAlertSheet(on: panel) {
      throw HelperError(
        "select-file: a confirmation alert appeared over the file dialog (\(alertMsg)); handle or confirm it explicitly",
        extra: ["stage": "confirmation-alert", "path": expandedPath, "dialogStillOpen": true]
      )
    }
    if !sentFallbackReturn && Date().timeIntervalSince(closeStart) >= 0.9 {
      sentFallbackReturn = true
      // If a standalone modal/alert dialog (e.g., Replace existing file) took focus over `panel`,
      // never press Return blindly — report the confirmation alert instead.
      if let focusedWinObj = axCopy(axApp, kAXFocusedWindowAttribute),
         CFGetTypeID(focusedWinObj) == AXUIElementGetTypeID() {
        let focusedWin = focusedWinObj as! AXUIElement
        if !CFEqual(focusedWin, panel) {
          let focusedTitle = axStringAttr(focusedWin, kAXTitleAttribute)
          let label = focusedTitle.isEmpty ? "modal alert dialog" : focusedTitle
          throw HelperError(
            "select-file: another dialog took focus over the file dialog (\(label)); handle or confirm it explicitly",
            extra: ["stage": "confirmation-alert", "path": expandedPath, "dialogStillOpen": true]
          )
        }
      }
      if let refreshed = findConfirmButton(in: panel), !refreshed.enabled {
        throw HelperError(
          "select-file: \"\(refreshed.title)\" button is disabled for \"\(expandedPath)\" (file may not match allowed types)",
          extra: ["stage": "confirm-disabled", "path": expandedPath, "dialogStillOpen": true]
        )
      }
      try assertSelectFileTargetFrontmost(targetPid: targetPid, allowedApps: allowedApps, context: "fallback confirm file dialog")
      postKeyPress(source: source, keyCode: 36, flags: []) // Fallback Return
    }
  }

  if !dialogClosed {
    throw HelperError(
      "select-file: file dialog remained open after attempting to confirm \"\(expandedPath)\"",
      extra: ["stage": "dialog-still-open", "path": expandedPath, "dialogStillOpen": true]
    )
  }

  return [
    "ok": true,
    "paths": paths,
    "selected": expandedPath,
    "method": pasteMethod,
    "verified": true,
  ]
}

// MARK: - clipboard

let textOnlyPasteboardTypes: Set<NSPasteboard.PasteboardType> = [
  .string,
  NSPasteboard.PasteboardType("public.utf8-plain-text"),
  NSPasteboard.PasteboardType("public.utf16-plain-text"),
  NSPasteboard.PasteboardType("public.utf16-external-plain-text"),
  NSPasteboard.PasteboardType("NSStringPboardType"),
  NSPasteboard.PasteboardType("com.apple.traditional-mac-plain-text"),
]

func pasteboardHasNonText(_ pb: NSPasteboard) -> Bool {
  guard let items = pb.pasteboardItems, !items.isEmpty else { return false }
  for item in items {
    for type in item.types {
      let raw = type.rawValue
      // Ignore transient/marker types; flag real non-text content (images, files, PDFs).
      if raw.hasPrefix("org.nspasteboard.") || raw.hasPrefix("dyn.") { continue }
      if !textOnlyPasteboardTypes.contains(type) {
        return true
      }
    }
  }
  return false
}

func handleClipboardGet() -> [String: Any] {
  pasteboardLock.lock()
  defer { pasteboardLock.unlock() }
  let pb = NSPasteboard.general
  let text = pb.string(forType: .string) ?? ""
  return [
    "ok": true,
    "text": text,
    "changeCount": pb.changeCount,
    "hasNonText": pasteboardHasNonText(pb),
  ]
}

func handleClipboardSet(payload: [String: Any]) throws -> [String: Any] {
  guard let text = payload["text"] as? String else {
    throw HelperError("clipboard-set requires a string `text`", exitCode: 2)
  }
  pasteboardLock.lock()
  defer { pasteboardLock.unlock() }
  let pb = NSPasteboard.general
  if let expectedChangeCount = intValue(payload["expectedChangeCount"]), pb.changeCount != expectedChangeCount {
    throw HelperError("clipboard-changed", extra: ["changeCount": pb.changeCount])
  }
  pb.clearContents()
  let ok = pb.setString(text, forType: .string)
  if !ok { throw HelperError("could not write to clipboard") }
  return ["ok": true, "length": text.count, "changeCount": pb.changeCount]
}

// MARK: - watch-takeover & DaemonTakeoverWatcher (Escape + physical mouse move)

struct ExpectedCursor {
  let x: Double
  let y: Double
  let untilMs: Double
}

func pointDistance(_ a: CGPoint, _ b: CGPoint) -> Double {
  hypot(Double(a.x - b.x), Double(a.y - b.y))
}

func takeoverCheckStep(
  cursor: CGPoint,
  lastCursor: CGPoint?,
  escDown: Bool,
  wasEscDown: Bool,
  expected: ExpectedCursor?,
  suppressEscUntilMs: Double,
  nowMs: Double,
  threshold: Double
) -> (reason: String?, nextCursor: CGPoint) {
  if escDown && !wasEscDown && nowMs > suppressEscUntilMs {
    return ("escape", cursor)
  }
  if let expected, nowMs <= expected.untilMs {
    let expectedPt = CGPoint(x: expected.x, y: expected.y)
    if pointDistance(cursor, expectedPt) <= max(threshold, 40) {
      return (nil, cursor)
    }
    // Also tolerate points along the move from lastCursor to expectedPt during drags.
    if let last = lastCursor {
      let segLen = pointDistance(last, expectedPt)
      if segLen > 1 {
        let dStart = pointDistance(cursor, last)
        let dEnd = pointDistance(cursor, expectedPt)
        if dStart + dEnd <= segLen + threshold {
          return (nil, cursor)
        }
      }
    }
  }
  if let last = lastCursor, pointDistance(cursor, last) >= threshold {
    return ("mouse", cursor)
  }
  return (nil, lastCursor ?? cursor)
}

final class DaemonTakeoverWatcher: @unchecked Sendable {
  private let lock = NSLock()
  private let queue = DispatchQueue(label: "durango.takeover", qos: .userInitiated)
  private var timer: DispatchSourceTimer?
  private var running = false
  private var shouldResetCursor = false
  private var takeoverSequence: UInt64 = 0
  private var lastTakeoverAtMs: Double = 0
  private var triggeredWhileRunning = false
  private var threshold: Double
  private var intervalMs: Int
  private var expected: ExpectedCursor? = nil
  private var suppressEscUntilMs: Double = 0
  private var lastCursor: CGPoint? = nil
  private var wasEscDown: Bool = false

  init(threshold: Double, intervalMs: Int) {
    self.threshold = threshold
    self.intervalMs = intervalMs
  }

  func start(threshold newThreshold: Double?, intervalMs newIntervalMs: Int?) -> [String: Any] {
    let initialCursor = CGEvent(source: nil)?.location
    let initialEsc = CGEventSource.keyState(.combinedSessionState, key: 53)
    lock.lock()
    defer { lock.unlock() }
    if let t = newThreshold {
      threshold = max(8.0, min(400.0, t))
    }
    if let ms = newIntervalMs {
      intervalMs = max(15, min(250, ms))
    }
    stopTimerLocked()
    lastCursor = initialCursor
    wasEscDown = initialEsc
    shouldResetCursor = false
    triggeredWhileRunning = false
    lastTakeoverAtMs = 0
    running = true
    let src = DispatchSource.makeTimerSource(queue: queue)
    src.schedule(deadline: .now() + .milliseconds(intervalMs), repeating: .milliseconds(intervalMs))
    src.setEventHandler { [weak self] in
      self?.tick()
    }
    timer = src
    src.resume()
    return ["ok": true, "running": true, "threshold": threshold, "intervalMs": intervalMs]
  }

  func stop() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    stopTimerLocked()
    running = false
    expected = nil
    shouldResetCursor = false
    triggeredWhileRunning = false
    return ["ok": true, "running": false]
  }

  func setExpected(x: Double, y: Double, untilMs: Double, anchor: CGPoint? = nil) {
    lock.lock()
    defer { lock.unlock() }
    expected = ExpectedCursor(x: x, y: y, untilMs: untilMs)
    if let anchor {
      lastCursor = anchor
      shouldResetCursor = false
    }
  }

  func suppressEsc(untilMs: Double) {
    lock.lock()
    defer { lock.unlock() }
    suppressEscUntilMs = max(suppressEscUntilMs, untilMs)
  }

  func resetCursor() {
    lock.lock()
    defer { lock.unlock() }
    shouldResetCursor = true
    lastCursor = nil
    triggeredWhileRunning = false
    lastTakeoverAtMs = 0
  }

  func currentTakeoverSequence() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return takeoverSequence
  }

  func hasTriggered(since seq: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return takeoverSequence != seq || (running && triggeredWhileRunning)
  }

  func hasTriggeredRecently(withinMs: Double = 2000) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if running && triggeredWhileRunning { return true }
    guard lastTakeoverAtMs > 0 else { return false }
    let nowMs = Date().timeIntervalSince1970 * 1000
    return (nowMs - lastTakeoverAtMs) <= withinMs
  }

  private func stopTimerLocked() {
    if let t = timer {
      t.setEventHandler {}
      t.cancel()
      timer = nil
    }
  }

  private func tick() {
    guard let cursor = CGEvent(source: nil)?.location else { return }
    let nowMs = Date().timeIntervalSince1970 * 1000
    let escDown = CGEventSource.keyState(.combinedSessionState, key: 53)

    var emitReason: String? = nil
    lock.lock()
    if running {
      if shouldResetCursor {
        lastCursor = cursor
        wasEscDown = escDown
        shouldResetCursor = false
      } else {
        let step = takeoverCheckStep(
          cursor: cursor,
          lastCursor: lastCursor,
          escDown: escDown,
          wasEscDown: wasEscDown,
          expected: expected,
          suppressEscUntilMs: suppressEscUntilMs,
          nowMs: nowMs,
          threshold: threshold
        )
        wasEscDown = escDown
        lastCursor = step.reason != nil ? cursor : step.nextCursor
        if let reason = step.reason {
          takeoverSequence &+= 1
          lastTakeoverAtMs = nowMs
          triggeredWhileRunning = true
          emitReason = reason
        }
      }
    }
    lock.unlock()

    if let reason = emitReason {
      emit(["event": "takeover", "reason": reason, "at": nowMs])
    }
  }
}

final class WatchTakeoverState: @unchecked Sendable {
  let lock = NSLock()
  var expected: ExpectedCursor? = nil
  var suppressEscUntilMs: Double = 0
  var paused = false
  var shouldResetCursor = false
  var stdinClosed = false
}

func watchTakeover(_ args: Arguments) -> Never {
  let parentPid = safePid(args.int("parent-pid", Int(getppid()))) ?? getppid()
  let threshold = max(8.0, min(400.0, args.double("mouse-threshold", 28.0)))
  let interval = max(15, min(250, args.int("interval-ms", 40)))

  signal(SIGPIPE, SIG_IGN)
  let shared = WatchTakeoverState()

  // Read control JSON lines from stdin on a background thread.
  DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine() {
      guard let data = line.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { continue }
      shared.lock.lock()
      if let exp = obj["expect"] as? [String: Any],
         let x = number(exp["x"]), let y = number(exp["y"]) {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let untilMs = number(exp["untilMs"]) ?? (nowMs + 1200)
        shared.expected = ExpectedCursor(x: x, y: y, untilMs: untilMs)
      }
      if let until = number(obj["suppressEscUntilMs"]) {
        shared.suppressEscUntilMs = max(shared.suppressEscUntilMs, until)
      }
      if let p = boolValue(obj["pause"]) {
        shared.paused = p
        if !p { shared.shouldResetCursor = true }
      }
      if boolValue(obj["reset"]) == true {
        shared.shouldResetCursor = true
      }
      shared.lock.unlock()
    }
    shared.lock.lock()
    shared.stdinClosed = true
    shared.lock.unlock()
  }

  emit(["event": "ready", "version": helperVersion, "threshold": threshold])
  var lastCursor: CGPoint? = CGEvent(source: nil)?.location
  var wasEscDown = CGEventSource.keyState(.combinedSessionState, key: 53)
  var tick = 0

  while true {
    shared.lock.lock()
    let isPaused = shared.paused
    let closed = shared.stdinClosed
    let currentExpected = shared.expected
    let currentSuppressEsc = shared.suppressEscUntilMs
    if shared.shouldResetCursor {
      lastCursor = CGEvent(source: nil)?.location
      shared.shouldResetCursor = false
    }
    shared.lock.unlock()

    if closed { exit(0) }

    if !isPaused, let cursor = CGEvent(source: nil)?.location {
      let nowMs = Date().timeIntervalSince1970 * 1000
      let escDown = CGEventSource.keyState(.combinedSessionState, key: 53)
      let step = takeoverCheckStep(
        cursor: cursor,
        lastCursor: lastCursor,
        escDown: escDown,
        wasEscDown: wasEscDown,
        expected: currentExpected,
        suppressEscUntilMs: currentSuppressEsc,
        nowMs: nowMs,
        threshold: threshold
      )
      wasEscDown = escDown
      lastCursor = step.nextCursor
      if let reason = step.reason {
        emit(["event": "takeover", "reason": reason, "at": nowMs])
        // Update baseline so a single move doesn't spam events before host pauses us.
        lastCursor = cursor
      }
    }

    tick += 1
    if tick % 15 == 0 && !parentAlive(parentPid) { exit(0) }
    usleep(useconds_t(interval * 1000))
  }
}

func handleTakeoverSteps(payload: [String: Any]) -> [String: Any] {
  let threshold = number(payload["threshold"]) ?? 28.0
  let steps = (payload["steps"] as? [[String: Any]]) ?? []
  var lastCursor: CGPoint? = nil
  var wasEscDown = false
  var events: [[String: Any]] = []
  for (index, item) in steps.enumerated() {
    let cursor = CGPoint(x: number(item["x"]) ?? 0, y: number(item["y"]) ?? 0)
    let escDown = boolValue(item["esc"]) ?? false
    let nowMs = number(item["nowMs"]) ?? Double(index * 50)
    let suppressEscUntilMs = number(item["suppressEscUntilMs"]) ?? 0
    var expected: ExpectedCursor? = nil
    if let exp = item["expect"] as? [String: Any],
       let ex = number(exp["x"]), let ey = number(exp["y"]) {
      expected = ExpectedCursor(x: ex, y: ey, untilMs: number(exp["untilMs"]) ?? (nowMs + 500))
    }
    let res = takeoverCheckStep(
      cursor: cursor,
      lastCursor: lastCursor,
      escDown: escDown,
      wasEscDown: wasEscDown,
      expected: expected,
      suppressEscUntilMs: suppressEscUntilMs,
      nowMs: nowMs,
      threshold: threshold
    )
    wasEscDown = escDown
    lastCursor = res.nextCursor
    if let reason = res.reason {
      events.append(["index": index, "reason": reason])
      lastCursor = cursor
    }
  }
  return ["ok": true, "events": events]
}

// MARK: - Resident Daemon (`serve`)

func dispatchDaemonCommand(
  cmd: String,
  payload: [String: Any],
  watcher: DaemonTakeoverWatcher
) throws -> [String: Any] {
  switch cmd {
  case "ping":
    return ["ok": true, "pong": true, "version": helperVersion]
  case "version":
    return handleVersion()
  case "displays":
    return handleDisplays()
  case "windows":
    return try handleWindows(payload: payload)
  case "capture":
    return try handleCapture(payload: payload, useCache: true)
  case "ocr":
    return try handleOCR(payload: payload, useCache: true)
  case "ax":
    return try handleAX(payload: payload, daemonMode: true)
  case "ax-action":
    defer { captureFrameCache.invalidateAll() }
    return try handleAXAction(payload: payload)
  case "ax-set-value":
    defer { captureFrameCache.invalidateAll() }
    return try handleAXSetValue(payload: payload)
  case "ax-get-value":
    return try handleAXGetValue(payload: payload)
  case "ax-scroll-into-view":
    defer { captureFrameCache.invalidateAll() }
    return try handleAXScrollIntoView(payload: payload)
  case "input":
    let dryRun = boolValue(payload["dryRun"]) ?? false
    if !dryRun { autoExpectTakeoverForInput(payload, watcher: watcher) }
    defer { if !dryRun { captureFrameCache.invalidateAll() } }
    return try handleInput(payload: payload, dryRun: dryRun, isDaemon: true, takeoverWatcher: watcher)
  case "input-batch":
    let dryRun = boolValue(payload["dryRun"]) ?? false
    defer { if !dryRun { captureFrameCache.invalidateAll() } }
    return try handleInputBatch(payload: payload, dryRun: dryRun, isDaemon: true, watcher: watcher)
  case "app":
    defer { captureFrameCache.invalidateAll() }
    return try handleApp(payload: payload)
  case "menu":
    defer { captureFrameCache.invalidateAll() }
    return try handleMenu(payload: payload)
  case "select-file":
    let dryRun = boolValue(payload["dryRun"]) ?? false
    defer { if !dryRun { captureFrameCache.invalidateAll() } }
    return try handleSelectFile(payload: payload, dryRun: dryRun, watcher: watcher)
  case "clipboard-get":
    return handleClipboardGet()
  case "clipboard-set":
    return try handleClipboardSet(payload: payload)
  case "takeover-start":
    return watcher.start(
      threshold: number(payload["mouseThreshold"]),
      intervalMs: intValue(payload["intervalMs"])
    )
  case "takeover-stop":
    return watcher.stop()
  case "takeover-expect":
    guard let x = number(payload["x"]), let y = number(payload["y"]) else {
      throw HelperError("takeover-expect requires numeric x and y", exitCode: 2)
    }
    let nowMs = Date().timeIntervalSince1970 * 1000
    let untilMs = number(payload["untilMs"]) ?? (nowMs + 1200)
    watcher.setExpected(x: x, y: y, untilMs: untilMs)
    return ["ok": true]
  case "takeover-suppress-esc":
    let nowMs = Date().timeIntervalSince1970 * 1000
    let untilMs = number(payload["untilMs"]) ?? (nowMs + 800)
    watcher.suppressEsc(untilMs: untilMs)
    return ["ok": true]
  case "takeover-reset":
    watcher.resetCursor()
    return ["ok": true]
  case "takeover-steps":
    return handleTakeoverSteps(payload: payload)
  default:
    throw HelperError("unknown command: \(cmd)", exitCode: 2)
  }
}

let immediateDaemonCommands: Set<String> = [
  "ping",
  "version",
  "takeover-start",
  "takeover-stop",
  "takeover-expect",
  "takeover-suppress-esc",
  "takeover-reset",
]

let readOnlyDaemonCommands: Set<String> = [
  "displays",
  "windows",
  "capture",
  "ocr",
  "ax",
  "ax-get-value",
  "takeover-steps",
]

let mutatingDaemonCommands: Set<String> = [
  "input",
  "input-batch",
  "ax-action",
  "ax-set-value",
  "ax-scroll-into-view",
  "app",
  "menu",
  "select-file",
  "clipboard-get",
  "clipboard-set",
]

func runDaemonRequest(
  cmd: String,
  payload: [String: Any],
  reqId: Any?,
  watcher: DaemonTakeoverWatcher
) {
  var response: [String: Any]
  do {
    response = try dispatchDaemonCommand(cmd: cmd, payload: payload, watcher: watcher)
  } catch let err as HelperError {
    response = err.toDict()
  } catch {
    response = ["ok": false, "error": error.localizedDescription]
  }
  if let reqId { response["id"] = reqId }
  emit(response)
}

func serveCommand(_ args: Arguments) -> Never {
  let parentPid = safePid(args.int("parent-pid", Int(getppid()))) ?? getppid()
  let defaultThreshold = max(8.0, min(400.0, args.double("mouse-threshold", 28.0)))
  let defaultInterval = max(15, min(250, args.int("interval-ms", 40)))

  signal(SIGPIPE, SIG_IGN)
  signal(SIGTERM, SIG_IGN)

  let watcher = DaemonTakeoverWatcher(threshold: defaultThreshold, intervalMs: defaultInterval)

  let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global(qos: .userInteractive))
  termSource.setEventHandler {
    activeDragGuard.releaseNow()
    _ = watcher.stop()
    CFRunLoopStop(CFRunLoopGetMain())
    exit(0)
  }
  termSource.resume()

  // Periodically check parent liveness so the daemon exits cleanly if parent dies.
  let parentWatch = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
  parentWatch.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(500))
  parentWatch.setEventHandler {
    if !parentAlive(parentPid) {
      activeDragGuard.releaseNow()
      _ = watcher.stop()
      CFRunLoopStop(CFRunLoopGetMain())
      exit(0)
    }
  }
  parentWatch.resume()

  // Prime NSWorkspace on the main thread and attach a keepalive port so
  // CFRunLoopRun() continuously pumps AppKit/NSWorkspace notifications.
  _ = NSWorkspace.shared
  let keepAlivePort = NSMachPort()
  RunLoop.main.add(keepAlivePort, forMode: .common)

  let stdinQueue = DispatchQueue(label: "durango.daemon.stdin", qos: .userInitiated)
  let readQueue = DispatchQueue(label: "durango.daemon.read", qos: .userInitiated, attributes: .concurrent)
  let mutateQueue = DispatchQueue(label: "durango.daemon.mutate", qos: .userInitiated)

  emit([
    "event": "ready",
    "version": helperVersion,
    "capabilities": helperCapabilities,
  ])

  stdinQueue.async {
    while let line = readLine(strippingNewline: true) {
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      guard let data = trimmed.data(using: .utf8),
            let parsed = try? JSONSerialization.jsonObject(with: data, options: []),
            let req = parsed as? [String: Any]
      else {
        emit(["ok": false, "error": "invalid JSON request"])
        continue
      }

      let reqId = req["id"]
      guard let cmd = req["cmd"] as? String, !cmd.isEmpty else {
        var errRes: [String: Any] = ["ok": false, "error": "request missing `cmd` field"]
        if let reqId { errRes["id"] = reqId }
        emit(errRes)
        continue
      }

      if cmd == "shutdown" {
        activeDragGuard.releaseNow()
        _ = watcher.stop()
        axHandleCache.clear()
        captureFrameCache.invalidateAll()
        var res: [String: Any] = ["ok": true, "shutdown": true]
        if let reqId { res["id"] = reqId }
        emit(res)
        parentWatch.cancel()
        termSource.cancel()
        CFRunLoopStop(CFRunLoopGetMain())
        exit(0)
      }

      let payload = (req["payload"] as? [String: Any]) ?? [:]
      if immediateDaemonCommands.contains(cmd) {
        runDaemonRequest(cmd: cmd, payload: payload, reqId: reqId, watcher: watcher)
      } else if readOnlyDaemonCommands.contains(cmd) {
        let boxedPayload = UncheckedSendable(payload)
        let boxedReqId = UncheckedSendable(reqId)
        readQueue.async {
          runDaemonRequest(cmd: cmd, payload: boxedPayload.value, reqId: boxedReqId.value, watcher: watcher)
        }
      } else if mutatingDaemonCommands.contains(cmd) {
        let boxedPayload = UncheckedSendable(payload)
        let boxedReqId = UncheckedSendable(reqId)
        mutateQueue.async {
          runDaemonRequest(cmd: cmd, payload: boxedPayload.value, reqId: boxedReqId.value, watcher: watcher)
        }
      } else {
        var errRes: [String: Any] = ["ok": false, "error": "unknown command: \(cmd)"]
        if let reqId { errRes["id"] = reqId }
        emit(errRes)
      }
    }

    activeDragGuard.releaseNow()
    _ = watcher.stop()
    parentWatch.cancel()
    termSource.cancel()
    CFRunLoopStop(CFRunLoopGetMain())
    exit(0)
  }

  withExtendedLifetime(keepAlivePort) {
    CFRunLoopRun()
  }
  exit(0)
}

// MARK: - CLI payload adapters

func windowsPayloadFromArgs(_ args: Arguments) -> [String: Any] {
  var payload: [String: Any] = args.has("stdin-json") ? readStdinJson() : [:]
  if let limit = args.string("limit").flatMap({ Int($0) }) { payload["limit"] = limit }
  if let app = args.string("app") { payload["app"] = app }
  return payload
}

func capturePayloadFromArgs(_ args: Arguments) -> [String: Any] {
  var payload: [String: Any] = args.has("stdin-json") ? readStdinJson() : [:]
  if let out = args.string("out") { payload["out"] = out }
  if let wid = args.string("window-id").flatMap({ Int($0) }) { payload["windowId"] = wid }
  if let did = args.string("display-id").flatMap({ Int($0) }) { payload["displayId"] = did }
  if let reg = args.doubles("region") { payload["region"] = reg }
  if let space = args.string("region-space") { payload["regionSpace"] = space }
  if let maxEdge = args.string("max-edge").flatMap({ Int($0) }) { payload["maxEdge"] = maxEdge }
  if let format = args.string("format") { payload["format"] = format }
  if let quality = args.string("quality").flatMap({ Double($0) }) { payload["quality"] = quality }
  if args.has("inline-base64") { payload["inlineBase64"] = true }
  return payload
}

func ocrPayloadFromArgs(_ args: Arguments) -> [String: Any] {
  var payload: [String: Any] = args.has("stdin-json") ? readStdinJson() : [:]
  if let wid = args.string("window-id").flatMap({ Int($0) }) { payload["windowId"] = wid }
  if let did = args.string("display-id").flatMap({ Int($0) }) { payload["displayId"] = did }
  if let reg = args.doubles("region") { payload["region"] = reg }
  if let space = args.string("region-space") { payload["regionSpace"] = space }
  if args.has("fast") { payload["fast"] = true }
  if let maxAge = args.string("max-age-ms").flatMap({ Int($0) }) { payload["maxAgeMs"] = maxAge }
  return payload
}

func axPayloadFromArgs(_ args: Arguments) -> [String: Any] {
  var payload: [String: Any] = args.has("stdin-json") ? readStdinJson() : [:]
  if let wid = args.string("window-id").flatMap({ Int($0) }) { payload["windowId"] = wid }
  if let pid = args.string("pid").flatMap({ Int($0) }) { payload["pid"] = pid }
  if let bounds = args.doubles("window-bounds") { payload["windowBounds"] = bounds }
  if let title = args.string("title") { payload["title"] = title }
  if let maxNodes = args.string("max-nodes").flatMap({ Int($0) }) { payload["maxNodes"] = maxNodes }
  if let maxDepth = args.string("max-depth").flatMap({ Int($0) }) { payload["maxDepth"] = maxDepth }
  if let deadlineMs = args.string("deadline-ms").flatMap({ Int($0) }) { payload["deadlineMs"] = deadlineMs }
  if args.has("interactive-only") { payload["interactiveOnly"] = true }
  if args.has("visible-only") { payload["visibleOnly"] = true }
  if args.has("no-popups") {
    payload["includePopups"] = false
  } else if args.has("include-popups") {
    payload["includePopups"] = true
  }
  return payload
}

// MARK: - main

let argv = CommandLine.arguments
guard argv.count >= 2 else {
  fail(
    "usage: durango-snapshot <version|displays|windows|capture|ocr|ax|ax-action|ax-set-value|ax-get-value|ax-scroll-into-view|input|input-batch|app|menu|select-file|clipboard-get|clipboard-set|watch-modifiers|watch-takeover|trigger-steps|takeover-steps|serve> [options]",
    code: 2
  )
}
let args = Arguments(argv.dropFirst(2))
switch argv[1] {
case "version":
  runCLI { handleVersion() }
case "displays":
  runCLI { handleDisplays() }
case "windows":
  runCLI { try handleWindows(payload: windowsPayloadFromArgs(args)) }
case "capture":
  runCLI { try handleCapture(payload: capturePayloadFromArgs(args), useCache: false) }
case "ocr":
  runCLI { try handleOCR(payload: ocrPayloadFromArgs(args), useCache: false) }
case "ax":
  runCLI { try handleAX(payload: axPayloadFromArgs(args), daemonMode: false) }
case "ax-action":
  runCLI { try handleAXAction(payload: readStdinJson()) }
case "ax-set-value":
  runCLI { try handleAXSetValue(payload: readStdinJson()) }
case "ax-get-value":
  runCLI { try handleAXGetValue(payload: readStdinJson()) }
case "ax-scroll-into-view":
  runCLI { try handleAXScrollIntoView(payload: readStdinJson()) }
case "input":
  runCLI { try handleInput(payload: readStdinJson(), dryRun: args.has("dry-run"), isDaemon: false) }
case "input-batch":
  runCLI { try handleInputBatch(payload: readStdinJson(), dryRun: args.has("dry-run"), isDaemon: false, watcher: nil) }
case "app":
  runCLI { try handleApp(payload: readStdinJson()) }
case "menu":
  runCLI { try handleMenu(payload: readStdinJson()) }
case "select-file":
  runCLI { try handleSelectFile(payload: readStdinJson(), dryRun: args.has("dry-run"), watcher: nil) }
case "clipboard-get":
  runCLI { handleClipboardGet() }
case "clipboard-set":
  runCLI { try handleClipboardSet(payload: readStdinJson()) }
case "watch-modifiers":
  watchModifiers(args)
case "dictation-support":
  checkDictationSupport()
case "companion":
  runCompanion(args)
case "watch-takeover":
  watchTakeover(args)
case "trigger-steps":
  triggerSteps(args)
case "takeover-steps":
  runCLI { handleTakeoverSteps(payload: readStdinJson()) }
case "serve":
  serveCommand(args)
default:
  fail("unknown command: \(argv[1])", code: 2)
}
