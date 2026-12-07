/**
 * 浏览器 KeyboardEvent.code 到 Windows 虚拟键码 / 扫描码的映射。
 *
 * 远程控制时教师端拿到的是浏览器的 `event.code`（物理键位，与布局无关），
 * 而 Windows 注入需要虚拟键码(vk) + 扫描码(sc)。
 *
 * 同时给出两者是为了兼容两种注入方式：
 *   - 扫描码注入（KEYEVENTF_SCANCODE）：中文输入法下也能正确传递
 *   - 虚拟键码注入：在部分远程桌面/虚拟化环境下更可靠
 */

export interface WindowsKey {
  /** 虚拟键码 */
  vk: number
  /** 扫描码（US 布局 set 1） */
  sc: number
}

/** 字母键：vk 为大写 ASCII，sc 为 US 布局扫描码 */
const LETTERS: Record<string, number> = {
  KeyA: 0x1e,
  KeyB: 0x30,
  KeyC: 0x2e,
  KeyD: 0x20,
  KeyE: 0x12,
  KeyF: 0x21,
  KeyG: 0x22,
  KeyH: 0x23,
  KeyI: 0x17,
  KeyJ: 0x24,
  KeyK: 0x25,
  KeyL: 0x26,
  KeyM: 0x32,
  KeyN: 0x31,
  KeyO: 0x18,
  KeyP: 0x19,
  KeyQ: 0x10,
  KeyR: 0x13,
  KeyS: 0x1f,
  KeyT: 0x14,
  KeyU: 0x16,
  KeyV: 0x2f,
  KeyW: 0x11,
  KeyX: 0x2d,
  KeyY: 0x15,
  KeyZ: 0x2c,
}

/** 数字键：vk 为 ASCII 数字，sc 为 US 布局扫描码 */
const DIGITS: Record<string, number> = {
  Digit0: 0x0b,
  Digit1: 0x02,
  Digit2: 0x03,
  Digit3: 0x04,
  Digit4: 0x05,
  Digit5: 0x06,
  Digit6: 0x07,
  Digit7: 0x08,
  Digit8: 0x09,
  Digit9: 0x0a,
}

/** 特殊键 */
const SPECIAL: Record<string, WindowsKey> = {
  Escape: { vk: 0x1b, sc: 0x01 },
  Backspace: { vk: 0x08, sc: 0x0e },
  Tab: { vk: 0x09, sc: 0x0f },
  Enter: { vk: 0x0d, sc: 0x1c },
  Space: { vk: 0x20, sc: 0x39 },
  CapsLock: { vk: 0x14, sc: 0x3a },
  ShiftLeft: { vk: 0x10, sc: 0x2a },
  ShiftRight: { vk: 0x10, sc: 0x36 },
  ControlLeft: { vk: 0x11, sc: 0x1d },
  ControlRight: { vk: 0x11, sc: 0x1d },
  AltLeft: { vk: 0x12, sc: 0x38 },
  AltRight: { vk: 0x12, sc: 0x38 },
  MetaLeft: { vk: 0x5b, sc: 0x5b },
  MetaRight: { vk: 0x5c, sc: 0x5c },
  ContextMenu: { vk: 0x5d, sc: 0x5d },
  ArrowLeft: { vk: 0x25, sc: 0x4b },
  ArrowUp: { vk: 0x26, sc: 0x48 },
  ArrowRight: { vk: 0x27, sc: 0x4d },
  ArrowDown: { vk: 0x28, sc: 0x50 },
  Insert: { vk: 0x2d, sc: 0x52 },
  Delete: { vk: 0x2e, sc: 0x53 },
  Home: { vk: 0x24, sc: 0x47 },
  End: { vk: 0x23, sc: 0x4f },
  PageUp: { vk: 0x21, sc: 0x49 },
  PageDown: { vk: 0x22, sc: 0x51 },
  NumLock: { vk: 0x90, sc: 0x45 },
  PrintScreen: { vk: 0x2c, sc: 0x37 },
  ScrollLock: { vk: 0x91, sc: 0x46 },
  Pause: { vk: 0x13, sc: 0x45 },
  Minus: { vk: 0xbd, sc: 0x0c },
  Equal: { vk: 0xbb, sc: 0x0d },
  BracketLeft: { vk: 0xdb, sc: 0x1a },
  BracketRight: { vk: 0xdd, sc: 0x1b },
  Backslash: { vk: 0xdc, sc: 0x2b },
  Semicolon: { vk: 0xba, sc: 0x27 },
  Quote: { vk: 0xde, sc: 0x28 },
  Backquote: { vk: 0xc0, sc: 0x29 },
  Comma: { vk: 0xbc, sc: 0x33 },
  Period: { vk: 0xbe, sc: 0x34 },
  Slash: { vk: 0xbf, sc: 0x35 },
}

for (let i = 0; i <= 11; i++) {
  SPECIAL[`F${i + 1}`] = { vk: 0x70 + i, sc: 0x3b + i }
}

const KEY_MAP: Record<string, WindowsKey> = {}

for (const [code, sc] of Object.entries(LETTERS)) {
  const letter = code.slice(3)
  KEY_MAP[code] = { vk: letter.toUpperCase().charCodeAt(0), sc }
}
for (const [code, sc] of Object.entries(DIGITS)) {
  const digit = code.slice(5)
  KEY_MAP[code] = { vk: digit.charCodeAt(0), sc }
}
Object.assign(KEY_MAP, SPECIAL)

/** 按物理键位查找对应的 Windows 键码；未知键位返回 null */
export function lookupKey(code: string): WindowsKey | null {
  return KEY_MAP[code] ?? null
}

/** 是否为可注入的功能键（不拦截浏览器默认行为） */
export function isInjectableKey(code: string): boolean {
  return code in KEY_MAP
}
