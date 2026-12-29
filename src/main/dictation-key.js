import { createRequire } from 'node:module';
import path from 'node:path';

// Electron accelerators report presses only. Sample the physical KeyD during
// this shortcut, without installing a keyboard hook or requesting permissions.
export function openDictationKey(root) {
  try {
    const koffi = createRequire(path.join(root, 'package.json'))('koffi');
    if (process.platform === 'darwin') {
      const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
      const down = cg.func('bool CGEventSourceKeyState(int, uint16_t)');
      return { down: () => down(0, 2) }; // combined session, kVK_ANSI_D
    }
    if (process.platform === 'win32') {
      const user = koffi.load('user32.dll');
      const state = user.func('short __stdcall GetAsyncKeyState(int)');
      const virtual = user.func('unsigned int __stdcall MapVirtualKeyW(unsigned int, unsigned int)')(0x20, 1);
      if (virtual) return { down: () => state(virtual) < 0 };
    }
    if (process.platform === 'linux' && process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      const x = koffi.load('libX11.so.6');
      const query = x.func('int XQueryKeymap(void *, _Out_ char *)');
      const close = x.func('int XCloseDisplay(void *)');
      const display = x.func('void *XOpenDisplay(const char *)')(null);
      if (display) {
        const keys = Buffer.alloc(32);
        // X11 evdev keycode is KEY_D + 8.
        return { down: () => Boolean(query(display, keys) && (keys[5] & 1)), close: () => close(display) };
      }
    }
  } catch {
    // No global state available. Only trust an in-window release.
  }
  return null;
}
