// Durango Code SnapShot & macOS Computer Use helper (macOS).
//
// A small command-line tool the desktop app runs to inspect windows and
// displays, capture screenshots, read and act on macOS accessibility trees,
// synthesize tagged keyboard/mouse input, and watch for modifier triggers or
// user takeover. Every command prints JSON lines on stdout and exits non-zero
// only on bad usage; failures are reported as {"ok":false,"error":"…"}.
//
// Commands:
//   version
//   displays
//   windows [--limit 200] [--app <nameOrBundleId>]
//   capture --stdin-json
//   ax --pid <pid> [--window-id <id>] [--window-bounds x,y,w,h] [--title <t>]
//      [--max-nodes 2000] [--max-depth 40] [--deadline-ms 2500] [--interactive-only]
//   ax-action --stdin-json
//   ax-set-value --stdin-json
//   input --stdin-json [--dry-run]
//   app --stdin-json
//   clipboard-get
//   clipboard-set --stdin-json
//   watch-modifiers --pair shift [--interval-ms 50] [--parent-pid <pid>]
//   watch-takeover [--parent-pid <pid>] [--mouse-threshold 28] [--interval-ms 40]
//   trigger-steps --pair shift --polls L,LR,-,...
//   takeover-steps --stdin-json
//
// Built by scripts/build-snapshot-helper.mjs. TCC (Screen Recording,
// Accessibility) attributes this process to the app that launched it.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let helperVersion = 2
let helperCapabilities = ["snapshot", "cua", "ax-actions", "screencapture", "takeover-watch"]
// Magic tag stamped onto synthetic CGEventSourceUserData ("DURANGO" in ASCII).
let durangoSyntheticEventTag: Int64 = 0x445552414E474F

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ object: [String: Any]) {
  guard JSONSerialization.isValidJSONObject(object),
        let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
        let line = String(data: data, encoding: .utf8)
  else {
    print("{\"ok\":false,\"error\":\"unserializable output\"}")
    return
  }
  print(line)
  fflush(stdout)
}

func fail(_ message: String, extra: [String: Any] = [:], code: Int32 = 0) -> Never {
  var payload: [String: Any] = ["ok": false, "error": message]
  for (key, value) in extra { payload[key] = value }
  emit(payload)
  exit(code)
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

// MARK: - Arguments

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

func number(_ value: Any?) -> Double? {
  if let n = value as? NSNumber { return n.doubleValue }
  if let d = value as? Double { return d }
  if let i = value as? Int { return Double(i) }
  return nil
}

func intValue(_ value: Any?) -> Int? {
  if let i = value as? Int { return i }
  if let n = value as? NSNumber { return n.intValue }
  return nil
}

func rectDict(_ rect: CGRect) -> [String: Double] {
  [
    "x": Double(rect.origin.x),
    "y": Double(rect.origin.y),
    "width": Double(rect.size.width),
    "height": Double(rect.size.height),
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
  let parentPid = pid_t(args.int("parent-pid", Int(getppid())))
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
  let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
  var screenById: [CGDirectDisplayID: NSScreen] = [:]
  for screen in NSScreen.screens {
    if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
      screenById[CGDirectDisplayID(num.uint32Value)] = screen
    }
  }

  return ids.prefix(Int(count)).map { id in
    let bounds = CGDisplayBounds(id)
    var scale: Double = 1.0
    if let screen = screenById[id] {
      scale = Double(screen.backingScaleFactor)
    } else if let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 {
      scale = Double(mode.pixelWidth) / Double(mode.width)
    }
    var visibleBounds = bounds
    if let screen = screenById[id] {
      let vf = screen.visibleFrame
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

func displaysCommand() -> Never {
  let list = collectDisplays().map { info -> [String: Any] in
    [
      "id": Int(info.id),
      "main": info.main,
      "scale": info.scale,
      "bounds": rectDict(info.bounds),
      "visibleBounds": rectDict(info.visibleBounds),
    ]
  }
  emit(["ok": true, "displays": list])
  exit(0)
}

// MARK: - windows

func cgWindowInfo(windowId: Int) -> (pid: pid_t, title: String, appName: String, bounds: CGRect)? {
  guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]],
        let info = list.first,
        let pidVal = number(info[kCGWindowOwnerPID as String]),
        let boundsDict = info[kCGWindowBounds as String] as? [String: Any]
  else { return nil }
  let rect = CGRect(
    x: number(boundsDict["X"]) ?? 0,
    y: number(boundsDict["Y"]) ?? 0,
    width: number(boundsDict["Width"]) ?? 0,
    height: number(boundsDict["Height"]) ?? 0
  )
  let pid = pid_t(pidVal)
  let app = NSRunningApplication(processIdentifier: pid)
  let appName = app?.localizedName ?? (info[kCGWindowOwnerName as String] as? String ?? "")
  let title = info[kCGWindowName as String] as? String ?? ""
  return (pid, title, appName, rect)
}

func windows(_ args: Arguments) -> Never {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]]
  else { fail("could not read the window list") }
  let limit = max(1, min(500, args.int("limit", 200)))
  let appFilter = args.string("app")?.lowercased()
  let displays = collectDisplays()
  let activePid = NSWorkspace.shared.frontmostApplication?.processIdentifier
  var apps: [pid_t: NSRunningApplication?] = [:]
  var seenFocused = false
  var result: [[String: Any]] = []
  for info in list {
    if result.count >= limit { break }
    guard let windowId = number(info[kCGWindowNumber as String]),
          let pidValue = number(info[kCGWindowOwnerPID as String]),
          let bounds = info[kCGWindowBounds as String] as? [String: Any]
    else { continue }
    let pid = pid_t(pidValue)
    if apps[pid] == nil { apps[pid] = NSRunningApplication(processIdentifier: pid) }
    let app = apps[pid] ?? nil
    let bundleId = app?.bundleIdentifier ?? ""
    let appName = app?.localizedName ?? (info[kCGWindowOwnerName as String] as? String ?? "")
    if let filter = appFilter, !filter.isEmpty {
      if !appName.lowercased().contains(filter) && !bundleId.lowercased().contains(filter) {
        continue
      }
    }
    let layer = Int(number(info[kCGWindowLayer as String]) ?? 0)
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
  emit(output)
  exit(0)
}

// MARK: - capture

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

func captureCommand(_ args: Arguments) -> Never {
  guard CGPreflightScreenCaptureAccess() else { fail("screen-recording-denied") }
  let payload: [String: Any] = args.has("stdin-json") ? readStdinJson() : [:]

  guard let outPath = (payload["out"] as? String) ?? args.string("out"), !outPath.isEmpty else {
    fail("capture requires an `out` file path", code: 2)
  }
  let windowId = intValue(payload["windowId"]) ?? args.string("window-id").flatMap { Int($0) }
  let displayIdParam = intValue(payload["displayId"]) ?? args.string("display-id").flatMap { Int($0) }
  let region = parseRect(payload["region"]) ?? args.doubles("region").map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) }
  let regionSpace = ((payload["regionSpace"] as? String) ?? args.string("region-space") ?? "global").lowercased()
  let maxEdge = max(64, min(4096, intValue(payload["maxEdge"]) ?? args.int("max-edge", 1440)))
  let format = ((payload["format"] as? String) ?? args.string("format") ?? "jpeg").lowercased()
  let quality = number(payload["quality"]) ?? args.double("quality", 0.8)

  let displays = collectDisplays()
  var captured: CGImage?
  var logicalBounds = CGRect.zero
  var resolvedDisplayId: Int? = displayIdParam
  var scale: Double = 1.0

  if let windowId {
    guard let info = cgWindowInfo(windowId: windowId), info.bounds.width > 0, info.bounds.height > 0 else {
      fail("window \(windowId) not found or has empty bounds")
    }
    logicalBounds = info.bounds
    resolvedDisplayId = displayIdContaining(info.bounds, displays: displays)
    if let d = displays.first(where: { Int($0.id) == resolvedDisplayId }) { scale = d.scale }
    captured = CGWindowListCreateImage(
      .null,
      .optionIncludingWindow,
      CGWindowID(windowId),
      [.boundsIgnoreFraming, .bestResolution]
    ) ?? fallbackScreencapture(args: ["-l", String(windowId), "-o", "-x"])
    if let img = captured, let region {
      guard region.width > 0, region.height > 0 else {
        fail("capture region must have positive width and height", code: 2)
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
        fail("capture region lies outside window bounds")
      }
      let sx = Double(img.width) / Double(logicalBounds.width)
      let sy = Double(img.height) / Double(logicalBounds.height)
      let px0 = max(0, min(img.width, Int(((clippedGlobal.minX - logicalBounds.minX) * sx).rounded(.down))))
      let py0 = max(0, min(img.height, Int(((clippedGlobal.minY - logicalBounds.minY) * sy).rounded(.down))))
      let px1 = max(px0, min(img.width, Int(((clippedGlobal.maxX - logicalBounds.minX) * sx).rounded(.up))))
      let py1 = max(py0, min(img.height, Int(((clippedGlobal.maxY - logicalBounds.minY) * sy).rounded(.up))))
      let cropRect = CGRect(x: px0, y: py0, width: px1 - px0, height: py1 - py0)
      guard cropRect.width >= 1, cropRect.height >= 1, let cropped = img.cropping(to: cropRect) else {
        fail("could not crop window capture to requested region")
      }
      let baseOrigin = logicalBounds.origin
      captured = cropped
      logicalBounds = CGRect(
        x: baseOrigin.x + Double(px0) / sx,
        y: baseOrigin.y + Double(py0) / sy,
        width: Double(cropped.width) / sx,
        height: Double(cropped.height) / sy
      )
    }
  } else {
    let targetDisplay: DisplayInfo
    if let did = displayIdParam {
      guard let found = displays.first(where: { Int($0.id) == did }) else {
        fail("display \(did) not found")
      }
      targetDisplay = found
    } else if let main = displays.first(where: { $0.main }) ?? displays.first {
      targetDisplay = main
    } else {
      fail("no active displays found")
    }
    resolvedDisplayId = Int(targetDisplay.id)
    scale = targetDisplay.scale
    if let region {
      guard region.width > 0, region.height > 0 else {
        fail("capture region must have positive width and height", code: 2)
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
        fail("capture region lies outside display bounds")
      }
      logicalBounds = clippedGlobal
      captured = CGWindowListCreateImage(clippedGlobal, .optionOnScreenOnly, kCGNullWindowID, [.bestResolution])
        ?? fallbackScreencapture(args: [
          "-x", "-R",
          "\(Int(clippedGlobal.origin.x)),\(Int(clippedGlobal.origin.y)),\(Int(clippedGlobal.width)),\(Int(clippedGlobal.height))",
        ])
    } else {
      logicalBounds = targetDisplay.bounds
      captured = CGDisplayCreateImage(targetDisplay.id)
        ?? fallbackScreencapture(args: [
          "-x", "-R",
          "\(Int(targetDisplay.bounds.origin.x)),\(Int(targetDisplay.bounds.origin.y)),\(Int(targetDisplay.bounds.width)),\(Int(targetDisplay.bounds.height))",
        ])
    }
  }

  guard let rawImage = captured else {
    fail("could not capture screen or window image (check Screen Recording permission)")
  }
  let finalImage = resizeImageIfNeeded(rawImage, maxEdge: maxEdge)
  guard writeImage(finalImage, to: outPath, format: format, quality: quality) else {
    fail("could not write captured image to \(outPath)")
  }

  var result: [String: Any] = [
    "ok": true,
    "path": outPath,
    "mimeType": format == "png" ? "image/png" : "image/jpeg",
    "imageWidth": finalImage.width,
    "imageHeight": finalImage.height,
    "logicalBounds": rectDict(logicalBounds),
    "scale": scale,
  ]
  if let windowId { result["windowId"] = windowId }
  if let resolvedDisplayId { result["displayId"] = resolvedDisplayId }
  emit(result)
  exit(0)
}

// MARK: - ax

let nodeAttributes = [
  kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
  kAXValueAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute,
  kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute,
]

let interestingAXActions: Set<String> = [
  "AXPress", "AXConfirm", "AXShowMenu", "AXScrollToVisible", "AXRaise",
  "AXIncrement", "AXDecrement", "AXPick", "AXCancel",
]

let interactiveRoles: Set<String> = [
  "Button", "TextField", "TextArea", "CheckBox", "RadioButton", "PopUpButton",
  "MenuButton", "MenuItem", "Tab", "TabButton", "Link", "Slider", "Switch",
  "Toggle", "ComboBox", "SearchField", "DisclosureTriangle", "Incrementor",
  "SegmentedControl", "ColorWell", "DateField", "Cell", "Row", "StaticText",
]

let editableRoles: Set<String> = [
  "TextField", "TextArea", "ComboBox", "SearchField", "Slider", "CheckBox", "Switch", "DateField",
]

let valueLimit = 500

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

final class AXOutput {
  private let lock = NSLock()
  private var nodes: [[String: Any]] = []
  private var meta: [String: Any] = [:]

  func setMeta(_ extra: [String: Any]) {
    lock.lock()
    for (k, v) in extra { meta[k] = v }
    lock.unlock()
  }

  var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return nodes.count
  }

  func append(_ node: [String: Any]) {
    lock.lock()
    nodes.append(node)
    lock.unlock()
  }

  func failOnce(_ message: String) -> Never {
    lock.lock()
    fail(message)
  }

  func finish(truncated: Bool, emptyError: String? = nil) -> Never {
    lock.lock()
    if nodes.isEmpty, let emptyError { fail(emptyError) }
    var payload: [String: Any] = ["ok": true, "nodes": nodes, "truncated": truncated]
    for (k, v) in meta { payload[k] = v }
    emit(payload)
    exit(0)
  }
}

struct AXTimedOut: Error {}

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

func accessibilityTree(_ args: Arguments) -> Never {
  let windowIdArg = args.string("window-id").flatMap { Int($0) }
  var pidValue = args.string("pid").flatMap { Int32($0) }
  var bounds = args.doubles("window-bounds").map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) }
  var titleArg = args.string("title")
  var appName = ""

  if let windowIdArg, let info = cgWindowInfo(windowId: windowIdArg) {
    if pidValue == nil { pidValue = info.pid }
    if bounds == nil { bounds = info.bounds }
    if titleArg == nil && !info.title.isEmpty { titleArg = info.title }
    appName = info.appName
  }

  guard let pid = pidValue else { fail("--pid or --window-id is required", code: 2) }
  guard AXIsProcessTrusted() else { fail("accessibility-denied") }
  if appName.isEmpty {
    appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? ""
  }

  let interactiveOnly = args.has("interactive-only")
  let maxNodes = max(1, min(10000, args.int("max-nodes", 2000)))
  let maxDepth = max(1, min(200, args.int("max-depth", 40)))
  let budget = AXBudget(deadline: Date().addingTimeInterval(Double(max(100, args.int("deadline-ms", 2500))) / 1000))

  let output = AXOutput()
  output.setMeta(["pid": Int(pid), "app": appName])
  DispatchQueue.global(qos: .userInitiated).asyncAfter(wallDeadline: .now() + budget.remaining + axWatchdogGrace) {
    output.finish(truncated: true, emptyError: "ax-timeout")
  }

  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(axCallTimeout))
  let app = AXUIElementCreateApplication(pid)
  if budget.arm(app) {
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  }

  let found: AXUIElement?
  do {
    found = try matchWindow(app: app, bounds: bounds, title: titleArg, budget: budget)
  } catch {
    output.failOnce("ax-timeout")
  }
  guard let window = found else { output.failOnce("no-ax-window") }

  var resolvedTitle = titleArg ?? ""
  if budget.arm(window), let t = axCopy(window, kAXTitleAttribute) as? String, !t.isEmpty {
    resolvedTitle = t
  }
  var resolvedWindowBounds = bounds
  if resolvedWindowBounds == nil, budget.arm(window),
     let origin = axPoint(axCopy(window, kAXPositionAttribute)),
     budget.arm(window),
     let size = axSize(axCopy(window, kAXSizeAttribute)) {
    resolvedWindowBounds = CGRect(origin: origin, size: size)
  }
  var windowMeta: [String: Any] = ["title": resolvedTitle]
  if let wb = resolvedWindowBounds { windowMeta["windowBounds"] = rectDict(wb) }
  output.setMeta(windowMeta)

  var truncated = false
  var stack: [(AXUIElement, Int, [Int])] = [(window, 0, [])]
  while let (element, depth, path) = stack.popLast() {
    if output.count >= maxNodes || !budget.arm(element) {
      truncated = true
      break
    }
    var raw: CFArray?
    let status = AXUIElementCopyMultipleAttributeValues(element, nodeAttributes as CFArray, AXCopyMultipleAttributeOptions(), &raw)
    guard status == .success, let values = raw as? [AnyObject], values.count == nodeAttributes.count else {
      if status == .cannotComplete { truncated = true }
      continue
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

    var actions: [String] = []
    var editable = false
    let likelyInteractive = (roleStr.map { interactiveRoles.contains($0) } ?? false) || (focusedBool == true)
    if likelyInteractive && budget.arm(element) {
      actions = axActionNames(element)
      if let r = roleStr, editableRoles.contains(r), budget.arm(element) {
        editable = axValueEditable(element)
      }
    }

    let keepNode: Bool
    if !interactiveOnly {
      keepNode = true
    } else {
      keepNode = depth == 0
        || !actions.isEmpty
        || editable
        || (focusedBool == true)
        || (roleStr.map { interactiveRoles.contains($0) } ?? false)
        || titleStr != nil || descStr != nil || valueStr != nil
    }

    if keepNode {
      var node: [String: Any] = ["depth": depth, "path": path]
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
      if let origin = frameOrigin, let size = frameSize {
        node["frame"] = [origin.x, origin.y, size.width, size.height].map { Double($0) }
      }
      output.append(node)
    }

    if depth + 1 > maxDepth {
      if !isAXError(values[10]), let children = values[10] as? [AnyObject], !children.isEmpty { truncated = true }
      continue
    }
    if !isAXError(values[10]), let children = values[10] as? [AXUIElement] {
      for idx in stride(from: children.count - 1, through: 0, by: -1) {
        stack.append((children[idx], depth + 1, path + [idx]))
      }
    }
  }
  if !stack.isEmpty { truncated = true }
  output.finish(truncated: truncated)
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
  for info in list {
    let layer = Int(number(info[kCGWindowLayer as String]) ?? 0)
    if layer != 0 { continue }
    let alpha = Double(number(info[kCGWindowAlpha as String]) ?? 1)
    if alpha <= 0.01 { continue }
    guard let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
          let pidVal = number(info[kCGWindowOwnerPID as String]),
          let winNum = number(info[kCGWindowNumber as String])
    else { continue }
    let rect = CGRect(
      x: number(boundsDict["X"]) ?? 0,
      y: number(boundsDict["Y"]) ?? 0,
      width: number(boundsDict["Width"]) ?? 0,
      height: number(boundsDict["Height"]) ?? 0
    )
    if rect.contains(point) {
      let pid = pid_t(pidVal)
      let running = NSRunningApplication(processIdentifier: pid)
      let appName = running?.localizedName ?? (info[kCGWindowOwnerName as String] as? String ?? "")
      let bundleId = running?.bundleIdentifier ?? ""
      return (Int(winNum), pid, appName, bundleId)
    }
  }
  return nil
}

func enforceAllowedAppsForPid(_ pid: pid_t, allowedApps: [String]?, context: String) {
  guard let allowedApps, !allowedApps.isEmpty else { return }
  let running = NSRunningApplication(processIdentifier: pid)
  let appName = running?.localizedName ?? ""
  let bundleId = running?.bundleIdentifier ?? ""
  if !matchesAllowedApps(appName: appName, bundleId: bundleId, allowedApps: allowedApps) {
    fail("scope-violation: \(context) target \"\(appName)\" (\(bundleId)) is outside Allowed Apps")
  }
}

func enforceAllowedAppsAtPoint(_ point: CGPoint, allowedApps: [String]?, context: String) {
  guard let allowedApps, !allowedApps.isEmpty else { return }
  guard let top = topWindowAt(point: point) else {
    fail("scope-violation: no allowed app window is visible at (\(Int(point.x)), \(Int(point.y))) for \(context)")
  }
  if !matchesAllowedApps(appName: top.appName, bundleId: top.bundleId, allowedApps: allowedApps) {
    fail("scope-violation: \(context) at (\(Int(point.x)), \(Int(point.y))) would hit \"\(top.appName)\" (\(top.bundleId)), which is outside Allowed Apps")
  }
}

func enforceAllowedAppsFrontmost(allowedApps: [String]?, context: String) {
  guard let allowedApps, !allowedApps.isEmpty else { return }
  guard let front = NSWorkspace.shared.frontmostApplication else {
    fail("scope-violation: no frontmost application for \(context)")
  }
  let appName = front.localizedName ?? ""
  let bundleId = front.bundleIdentifier ?? ""
  if !matchesAllowedApps(appName: appName, bundleId: bundleId, allowedApps: allowedApps) {
    fail("scope-violation: frontmost app \"\(appName)\" (\(bundleId)) is outside Allowed Apps for \(context)")
  }
}

// MARK: - ax-action, ax-set-value & ax-get-value

func resolveAXTarget(_ payload: [String: Any]) -> (element: AXUIElement, budget: AXBudget) {
  guard AXIsProcessTrusted() else { fail("accessibility-denied") }
  let windowId = intValue(payload["windowId"])
  let allowedApps = payload["allowedApps"] as? [String]
  var pidVal = intValue(payload["pid"]).map { Int32($0) }
  var bounds = parseRect(payload["windowBounds"])
  var title = payload["title"] as? String
  if let windowId {
    guard let info = cgWindowInfo(windowId: windowId) else {
      fail("stale-element: window \(windowId) no longer exists", extra: ["stale": true, "fallbackRecommended": false])
    }
    if pidVal == nil { pidVal = info.pid }
    if bounds == nil { bounds = info.bounds }
    if title == nil && !info.title.isEmpty { title = info.title }
  }
  guard let pid = pidVal else { fail("pid or windowId is required", code: 2) }
  enforceAllowedAppsForPid(pid, allowedApps: allowedApps, context: "AX operation")
  let path = (payload["path"] as? [Any])?.compactMap { intValue($0) } ?? []
  let deadlineMs = max(200, min(10000, intValue(payload["deadlineMs"]) ?? 2500))
  let budget = AXBudget(deadline: Date().addingTimeInterval(Double(deadlineMs) / 1000))

  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(axCallTimeout))
  let app = AXUIElementCreateApplication(pid)
  if budget.arm(app) {
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  }

  let window: AXUIElement?
  do {
    window = try matchWindow(app: app, bounds: bounds, title: title, budget: budget)
  } catch {
    fail("ax-timeout", extra: ["stale": false, "fallbackRecommended": false])
  }
  guard let matchedWindow = window else {
    fail("no-ax-window", extra: ["stale": true, "fallbackRecommended": false])
  }

  if let expectedWinTitle = title, !expectedWinTitle.isEmpty, bounds != nil, budget.arm(matchedWindow) {
    let actualWinTitle = (axCopy(matchedWindow, kAXTitleAttribute) as? String) ?? ""
    if !actualWinTitle.isEmpty && actualWinTitle != expectedWinTitle {
      fail(
        "stale-element: window title changed from \"\(expectedWinTitle)\" to \"\(actualWinTitle)\"",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
  }

  let target: AXUIElement?
  do {
    target = try walkAXPath(root: matchedWindow, path: path, budget: budget)
  } catch {
    fail("ax-timeout", extra: ["stale": false, "fallbackRecommended": false])
  }
  guard let element = target else {
    fail("stale-element: element path no longer exists", extra: ["stale": true, "fallbackRecommended": false])
  }

  if let expectedRole = payload["expectedRole"] as? String, !expectedRole.isEmpty, budget.arm(element) {
    let actual = (axCopy(element, kAXRoleAttribute) as? String).map(stripAX) ?? ""
    if actual != stripAX(expectedRole) {
      fail(
        "stale-element: expected role \(stripAX(expectedRole)), got \(actual)",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
  }
  if let expectedTitle = payload["expectedTitle"] as? String, !expectedTitle.isEmpty, budget.arm(element) {
    let actualTitle = describeValue(axCopy(element, kAXTitleAttribute))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let actualDesc = describeValue(axCopy(element, kAXDescriptionAttribute))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let normExpected = expectedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    if actualTitle != normExpected && actualDesc != normExpected {
      fail(
        "stale-element: expected label \"\(normExpected)\", got \"\(actualTitle.isEmpty ? actualDesc : actualTitle)\"",
        extra: ["stale": true, "fallbackRecommended": false]
      )
    }
  }
  return (element, budget)
}

func isUnsupportedAXError(_ status: AXError) -> Bool {
  status == .actionUnsupported || status == .attributeUnsupported || status == .notImplemented || status == .noValue
}

func axActionCommand() -> Never {
  let payload = readStdinJson()
  guard let action = payload["action"] as? String, !action.isEmpty else {
    fail("ax-action requires an `action` name", code: 2)
  }
  let (element, budget) = resolveAXTarget(payload)
  guard budget.arm(element) else {
    fail("ax-timeout", extra: ["fallbackRecommended": false])
  }
  let status = AXUIElementPerformAction(element, action as CFString)
  if status == .success {
    emit(["ok": true, "performed": action])
    exit(0)
  }
  let unsupported = isUnsupportedAXError(status)
  fail("AXUIElementPerformAction(\(action)) failed with code \(status.rawValue)", extra: [
    "axError": Int(status.rawValue),
    "unsupported": unsupported,
    "fallbackRecommended": unsupported,
  ])
}

func axSetValueCommand() -> Never {
  let payload = readStdinJson()
  guard let value = payload["value"] as? String else {
    fail("ax-set-value requires a string `value`", code: 2)
  }
  let (element, budget) = resolveAXTarget(payload)
  guard budget.arm(element) else {
    fail("ax-timeout", extra: ["fallbackRecommended": false])
  }
  var settable: DarwinBoolean = false
  let check = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
  guard check == .success, settable.boolValue else {
    fail("element value is not settable via AX", extra: ["unsupported": true, "fallbackRecommended": true])
  }
  if budget.arm(element) {
    _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  }
  guard budget.arm(element) else {
    fail("ax-timeout", extra: ["fallbackRecommended": false])
  }
  let status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
  if status == .success {
    emit(["ok": true])
    exit(0)
  }
  let unsupported = isUnsupportedAXError(status)
  fail("AXUIElementSetAttributeValue failed with code \(status.rawValue)", extra: [
    "axError": Int(status.rawValue),
    "unsupported": unsupported,
    "fallbackRecommended": unsupported,
  ])
}

func axGetValueCommand() -> Never {
  let payload = readStdinJson()
  let (element, budget) = resolveAXTarget(payload)
  guard budget.arm(element) else { fail("ax-timeout") }
  let role = (axCopy(element, kAXRoleAttribute) as? String).map(stripAX)
  let subrole = (axCopy(element, kAXSubroleAttribute) as? String).map(stripAX)
  if role == "SecureTextField" || subrole == "SecureTextField" {
    fail("cannot read raw value from a secure text field")
  }
  guard budget.arm(element) else { fail("ax-timeout") }
  let raw = axCopy(element, kAXValueAttribute)
  var str = ""
  if let s = raw as? String {
    str = s
  } else if let attr = raw as? NSAttributedString {
    str = attr.string
  } else if let n = raw as? NSNumber {
    str = n.stringValue
  }
  emit(["ok": true, "value": str])
  exit(0)
}

// MARK: - input (CGEvent, tagged with durangoSyntheticEventTag)

let virtualKeyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
  "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36,
  "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
  "m": 46, ".": 47, "tab": 48, "space": 49, " ": 49, "`": 50, "backspace": 51, "delete": 51,
  "escape": 53, "esc": 53,
  "f17": 64, "f18": 79, "f19": 80, "f20": 90,
  "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f13": 105,
  "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113,
  "help": 114, "home": 115, "pageup": 116, "page_up": 116, "forwarddelete": 117, "del": 117,
  "f4": 118, "end": 119, "f2": 120, "pagedown": 121, "page_down": 121, "f1": 122,
  "arrowleft": 123, "left": 123, "arrowright": 124, "right": 124,
  "arrowdown": 125, "down": 125, "arrowup": 126, "up": 126,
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

func inputCommand(_ args: Arguments) -> Never {
  let dryRun = args.has("dry-run")
  let payload = readStdinJson()
  guard let op = payload["op"] as? String else { fail("input requires an `op` field", code: 2) }
  let allowedApps = payload["allowedApps"] as? [String]
  if !dryRun {
    guard AXIsProcessTrusted() else { fail("accessibility-denied") }
  }

  let source = dryRun ? nil : makeEventSource()

  switch op {
  case "move":
    guard let x = number(payload["x"]), let y = number(payload["y"]) else {
      fail("move requires numeric x and y", code: 2)
    }
    if dryRun {
      emit(["ok": true, "dryRun": true, "op": op, "x": x, "y": y])
      exit(0)
    }
    let pt = CGPoint(x: x, y: y)
    enforceAllowedAppsAtPoint(pt, allowedApps: allowedApps, context: "move")
    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
      postEvent(move)
    }
    emit(["ok": true, "op": op, "x": x, "y": y])
    exit(0)

  case "click":
    guard let x = number(payload["x"]), let y = number(payload["y"]) else {
      fail("click requires numeric x and y", code: 2)
    }
    let button = (payload["button"] as? String) ?? "left"
    let count = max(1, min(3, intValue(payload["count"]) ?? 1))
    let mods = modifierFlags(from: payload["modifiers"] as? [String])
    if dryRun {
      emit(["ok": true, "dryRun": true, "op": op, "x": x, "y": y, "button": button, "count": count, "modifiers": mods.rawValue])
      exit(0)
    }
    let pt = CGPoint(x: x, y: y)
    enforceAllowedAppsAtPoint(pt, allowedApps: allowedApps, context: "click")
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
    emit(["ok": true, "op": op, "x": x, "y": y, "button": button, "count": count])
    exit(0)

  case "drag":
    guard let fromX = number(payload["fromX"]), let fromY = number(payload["fromY"]),
          let toX = number(payload["toX"]), let toY = number(payload["toY"])
    else { fail("drag requires fromX, fromY, toX, toY", code: 2) }
    let durationMs = max(40, min(5000, intValue(payload["durationMs"]) ?? 220))
    let button = (payload["button"] as? String) ?? "left"
    let steps = max(4, min(60, durationMs / 16))
    if dryRun {
      emit(["ok": true, "dryRun": true, "op": op, "steps": steps, "button": button])
      exit(0)
    }
    let types = mouseTypes(button: button)
    let start = CGPoint(x: fromX, y: fromY)
    let end = CGPoint(x: toX, y: toY)
    enforceAllowedAppsAtPoint(start, allowedApps: allowedApps, context: "drag start")
    enforceAllowedAppsAtPoint(end, allowedApps: allowedApps, context: "drag end")

    // Release the held mouse button cleanly if the parent cancels via SIGTERM.
    let dragLock = NSLock()
    var dragDown = false
    var currentPt = start
    signal(SIGTERM, SIG_IGN)
    let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global(qos: .userInteractive))
    termSource.setEventHandler {
      dragLock.lock()
      let held = dragDown
      let pt = currentPt
      dragDown = false
      dragLock.unlock()
      if held, let up = CGEvent(mouseEventSource: source, mouseType: types.up, mouseCursorPosition: pt, mouseButton: types.cgButton) {
        postEvent(up)
      }
      exit(143)
    }
    termSource.resume()

    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: types.cgButton) {
      postEvent(move)
      usleep(15_000)
    }
    if let down = CGEvent(mouseEventSource: source, mouseType: types.down, mouseCursorPosition: start, mouseButton: types.cgButton) {
      dragLock.lock()
      dragDown = true
      currentPt = start
      dragLock.unlock()
      postEvent(down)
      usleep(20_000)
    }
    let stepSleep = useconds_t((durationMs * 1000) / steps)
    for step in 1...steps {
      let t = Double(step) / Double(steps)
      let pt = CGPoint(x: fromX + (toX - fromX) * t, y: fromY + (toY - fromY) * t)
      dragLock.lock()
      currentPt = pt
      dragLock.unlock()
      if let drag = CGEvent(mouseEventSource: source, mouseType: types.drag, mouseCursorPosition: pt, mouseButton: types.cgButton) {
        postEvent(drag)
      }
      usleep(stepSleep)
    }
    dragLock.lock()
    let stillHeld = dragDown
    dragDown = false
    dragLock.unlock()
    if stillHeld, let up = CGEvent(mouseEventSource: source, mouseType: types.up, mouseCursorPosition: end, mouseButton: types.cgButton) {
      postEvent(up)
    }
    termSource.cancel()
    emit(["ok": true, "op": op, "steps": steps])
    exit(0)

  case "scroll":
    let x = number(payload["x"])
    let y = number(payload["y"])
    let dx = Int32(number(payload["dx"]) ?? 0)
    let dy = Int32(number(payload["dy"]) ?? 0)
    if dryRun {
      emit(["ok": true, "dryRun": true, "op": op, "dx": Int(dx), "dy": Int(dy)])
      exit(0)
    }
    if let x, let y {
      let pt = CGPoint(x: x, y: y)
      enforceAllowedAppsAtPoint(pt, allowedApps: allowedApps, context: "scroll")
      if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        postEvent(move)
        usleep(10_000)
      }
    } else if let cursor = CGEvent(source: nil)?.location {
      enforceAllowedAppsAtPoint(cursor, allowedApps: allowedApps, context: "scroll")
    }
    // macOS CGEvent scroll wheel: positive wheel1 scrolls UP, negative scrolls DOWN.
    // Invert standard web/screen dy (positive = down) to macOS wheel convention.
    if let scroll = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0) {
      postEvent(scroll)
    }
    emit(["ok": true, "op": op, "dx": Int(dx), "dy": Int(dy)])
    exit(0)

  case "type":
    guard let text = payload["text"] as? String else { fail("type requires a string `text`", code: 2) }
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
      emit([
        "ok": true,
        "dryRun": true,
        "op": op,
        "length": text.count,
        "chunkSizes": chunkSizes,
        "returns": returns,
        "tabs": tabs,
        "splitSurrogate": splitSurrogate,
      ])
      exit(0)
    }
    enforceAllowedAppsFrontmost(allowedApps: allowedApps, context: "type")
    for step in plan {
      switch step {
      case .text(var slice):
        if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
          down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
          up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
          postEvent(down)
          postEvent(up)
        }
      case .special(let keyCode):
        if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
           let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
          postEvent(down)
          postEvent(up)
        }
      }
      if delayMs > 0 { usleep(useconds_t(delayMs * 1000)) }
    }
    emit(["ok": true, "op": op, "length": text.count])
    exit(0)

  case "press":
    guard let keyRaw = payload["key"] as? String, !keyRaw.isEmpty else {
      fail("press requires a `key` string", code: 2)
    }
    let parts = keyRaw.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
    var modsList = (payload["modifiers"] as? [String]) ?? []
    let keyToken: String
    if parts.count > 1 {
      modsList.append(contentsOf: parts.dropLast())
      keyToken = parts.last!
    } else {
      keyToken = keyRaw
    }
    let normalizedKey = keyToken.lowercased()
    guard let keyCode = virtualKeyCodes[normalizedKey] else {
      fail("unknown key: \(keyToken)", code: 2)
    }
    var mods = modifierFlags(from: modsList)
    if keyToken.count == 1, let first = keyToken.first, first.isUppercase, !mods.contains(.maskShift) {
      mods.insert(.maskShift)
    }
    if dryRun {
      emit(["ok": true, "dryRun": true, "op": op, "key": normalizedKey, "keyCode": Int(keyCode), "modifiers": mods.rawValue])
      exit(0)
    }
    enforceAllowedAppsFrontmost(allowedApps: allowedApps, context: "press")
    if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
       let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
      if !mods.isEmpty {
        down.flags = mods
        up.flags = mods
      }
      postEvent(down)
      usleep(18_000)
      postEvent(up)
    }
    emit(["ok": true, "op": op, "key": normalizedKey, "keyCode": Int(keyCode)])
    exit(0)

  default:
    fail("unknown input op: \(op)", code: 2)
  }
}

// MARK: - app

func findRunningApp(pid: Int?, bundleId: String?, name: String?) -> NSRunningApplication? {
  if let pid, let app = NSRunningApplication(processIdentifier: pid_t(pid)) {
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

func appCommand() -> Never {
  let payload = readStdinJson()
  guard let action = payload["action"] as? String else { fail("app requires an `action` field", code: 2) }
  let name = payload["name"] as? String
  let bundleId = payload["bundleId"] as? String
  let pidParam = intValue(payload["pid"])
  let windowId = intValue(payload["windowId"])
  let allowedApps = payload["allowedApps"] as? [String]

  switch action {
  case "launch":
    if let running = findRunningApp(pid: pidParam, bundleId: bundleId, name: name) {
      enforceAllowedAppsForPid(running.processIdentifier, allowedApps: allowedApps, context: "launch")
      running.activate(options: [.activateIgnoringOtherApps])
      emit([
        "ok": true,
        "pid": Int(running.processIdentifier),
        "app": running.localizedName ?? "",
        "bundleId": running.bundleIdentifier ?? "",
        "alreadyRunning": true,
      ])
      exit(0)
    }
    guard let url = resolveAppUrl(bundleId: bundleId, name: name) else {
      fail("could not find application \(bundleId ?? name ?? "(unspecified)")")
    }
    if let allowedApps, !allowedApps.isEmpty {
      let bundle = Bundle(url: url)
      let resolvedBid = bundle?.bundleIdentifier ?? ""
      let resolvedName = (bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
        ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
        ?? url.deletingPathExtension().lastPathComponent
      if !matchesAllowedApps(appName: resolvedName, bundleId: resolvedBid, allowedApps: allowedApps) {
        fail("scope-violation: cannot launch \"\(resolvedName)\" (\(resolvedBid)), outside Allowed Apps")
      }
    }
    let sem = DispatchSemaphore(value: 0)
    var launchedApp: NSRunningApplication?
    var launchErr: Error?
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = true
    NSWorkspace.shared.openApplication(at: url, configuration: cfg) { app, err in
      launchedApp = app
      launchErr = err
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + 10)
    if let err = launchErr { fail("failed to launch application: \(err.localizedDescription)") }
    emit([
      "ok": true,
      "pid": Int(launchedApp?.processIdentifier ?? 0),
      "app": launchedApp?.localizedName ?? (name ?? ""),
      "bundleId": launchedApp?.bundleIdentifier ?? (bundleId ?? ""),
    ])
    exit(0)

  case "focus":
    if let running = findRunningApp(pid: pidParam, bundleId: bundleId, name: name) {
      enforceAllowedAppsForPid(running.processIdentifier, allowedApps: allowedApps, context: "focus")
      running.activate(options: [.activateIgnoringOtherApps])
      emit([
        "ok": true,
        "pid": Int(running.processIdentifier),
        "app": running.localizedName ?? "",
        "bundleId": running.bundleIdentifier ?? "",
      ])
      exit(0)
    }
    fail("application is not running: \(bundleId ?? name ?? String(pidParam ?? 0))")

  case "hide":
    guard let running = findRunningApp(pid: pidParam, bundleId: bundleId, name: name) else {
      fail("application is not running")
    }
    enforceAllowedAppsForPid(running.processIdentifier, allowedApps: allowedApps, context: "hide")
    running.hide()
    emit(["ok": true, "pid": Int(running.processIdentifier), "app": running.localizedName ?? ""])
    exit(0)

  case "focus-window":
    guard let windowId, let info = cgWindowInfo(windowId: windowId) else {
      fail("window not found")
    }
    enforceAllowedAppsForPid(info.pid, allowedApps: allowedApps, context: "focus-window")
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
    emit([
      "ok": true,
      "windowId": windowId,
      "pid": Int(info.pid),
      "app": info.appName,
      "bundleId": running?.bundleIdentifier ?? "",
    ])
    exit(0)

  default:
    fail("unknown app action: \(action)", code: 2)
  }
}

// MARK: - clipboard

let textOnlyPasteboardTypes: Set<NSPasteboard.PasteboardType> = [
  .string,
  .rtf,
  .rtfd,
  .html,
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

func clipboardGetCommand() -> Never {
  let pb = NSPasteboard.general
  let text = pb.string(forType: .string) ?? ""
  emit([
    "ok": true,
    "text": text,
    "changeCount": pb.changeCount,
    "hasNonText": pasteboardHasNonText(pb),
  ])
  exit(0)
}

func clipboardSetCommand() -> Never {
  let payload = readStdinJson()
  guard let text = payload["text"] as? String else { fail("clipboard-set requires a string `text`", code: 2) }
  let pb = NSPasteboard.general
  if let expectedChangeCount = intValue(payload["expectedChangeCount"]), pb.changeCount != expectedChangeCount {
    fail("clipboard-changed", extra: ["changeCount": pb.changeCount])
  }
  pb.clearContents()
  let ok = pb.setString(text, forType: .string)
  if !ok { fail("could not write to clipboard") }
  emit(["ok": true, "length": text.count, "changeCount": pb.changeCount])
  exit(0)
}

// MARK: - watch-takeover (Escape + physical mouse move)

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

func watchTakeover(_ args: Arguments) -> Never {
  let parentPid = pid_t(args.int("parent-pid", Int(getppid())))
  let threshold = max(8.0, min(400.0, args.double("mouse-threshold", 28.0)))
  let interval = max(15, min(250, args.int("interval-ms", 40)))

  signal(SIGPIPE, SIG_IGN)

  let lock = NSLock()
  var expected: ExpectedCursor? = nil
  var suppressEscUntilMs: Double = 0
  var paused = false
  var shouldResetCursor = false
  var stdinClosed = false

  // Read control JSON lines from stdin on a background thread.
  DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine() {
      guard let data = line.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { continue }
      lock.lock()
      if let exp = obj["expect"] as? [String: Any],
         let x = number(exp["x"]), let y = number(exp["y"]) {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let untilMs = number(exp["untilMs"]) ?? (nowMs + 1200)
        expected = ExpectedCursor(x: x, y: y, untilMs: untilMs)
      }
      if let until = number(obj["suppressEscUntilMs"]) {
        suppressEscUntilMs = max(suppressEscUntilMs, until)
      }
      if let p = obj["pause"] as? Bool {
        paused = p
        if !p { shouldResetCursor = true }
      }
      if obj["reset"] as? Bool == true {
        shouldResetCursor = true
      }
      lock.unlock()
    }
    lock.lock()
    stdinClosed = true
    lock.unlock()
  }

  emit(["event": "ready", "version": helperVersion, "threshold": threshold])
  var lastCursor: CGPoint? = CGEvent(source: nil)?.location
  var wasEscDown = CGEventSource.keyState(.combinedSessionState, key: 53)
  var tick = 0

  while true {
    lock.lock()
    let isPaused = paused
    let closed = stdinClosed
    let currentExpected = expected
    let currentSuppressEsc = suppressEscUntilMs
    if shouldResetCursor {
      lastCursor = CGEvent(source: nil)?.location
      shouldResetCursor = false
    }
    lock.unlock()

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

func takeoverStepsCommand() -> Never {
  let payload = readStdinJson()
  let threshold = number(payload["threshold"]) ?? 28.0
  let steps = (payload["steps"] as? [[String: Any]]) ?? []
  var lastCursor: CGPoint? = nil
  var wasEscDown = false
  var events: [[String: Any]] = []
  for (index, item) in steps.enumerated() {
    let cursor = CGPoint(x: number(item["x"]) ?? 0, y: number(item["y"]) ?? 0)
    let escDown = (item["esc"] as? Bool) ?? false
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
  emit(["ok": true, "events": events])
  exit(0)
}

// MARK: - main

let argv = CommandLine.arguments
guard argv.count >= 2 else {
  fail(
    "usage: durango-snapshot <version|displays|windows|capture|ax|ax-action|ax-set-value|ax-get-value|input|app|clipboard-get|clipboard-set|watch-modifiers|watch-takeover|trigger-steps|takeover-steps> [options]",
    code: 2
  )
}
let args = Arguments(argv.dropFirst(2))
switch argv[1] {
case "version":
  emit(["ok": true, "version": helperVersion, "capabilities": helperCapabilities])
  exit(0)
case "displays": displaysCommand()
case "windows": windows(args)
case "capture": captureCommand(args)
case "ax": accessibilityTree(args)
case "ax-action": axActionCommand()
case "ax-set-value": axSetValueCommand()
case "ax-get-value": axGetValueCommand()
case "input": inputCommand(args)
case "app": appCommand()
case "clipboard-get": clipboardGetCommand()
case "clipboard-set": clipboardSetCommand()
case "watch-modifiers": watchModifiers(args)
case "watch-takeover": watchTakeover(args)
case "trigger-steps": triggerSteps(args)
case "takeover-steps": takeoverStepsCommand()
default:
  fail("unknown command: \(argv[1])", code: 2)
}
