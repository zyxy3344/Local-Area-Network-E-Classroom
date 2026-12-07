import koffi from 'koffi'

/* ------------------------------------------------------------------ */
/* Win32 常量                                                          */
/* ------------------------------------------------------------------ */

const MOUSEEVENTF_LEFTDOWN = 0x0002
const MOUSEEVENTF_LEFTUP = 0x0004
const MOUSEEVENTF_RIGHTDOWN = 0x0008
const MOUSEEVENTF_RIGHTUP = 0x0010
const MOUSEEVENTF_MIDDLEDOWN = 0x0020
const MOUSEEVENTF_MIDDLEUP = 0x0040
const MOUSEEVENTF_WHEEL = 0x0800

const KEYEVENTF_EXTENDEDKEY = 0x0001
const KEYEVENTF_KEYUP = 0x0002
const KEYEVENTF_SCANCODE = 0x0008

/**
 * 需要 KEYEVENTF_EXTENDEDKEY 标志的虚拟键码。
 *
 * 这些键位于键盘右侧或扩展区，不带该标志时会被解释成主键区按键，
 * 导致 Ctrl(右) 变成 Ctrl(左)、方向键变成数字键等错误行为。
 */
const EXTENDED_KEYS = new Set([
  0x21, // VK_PRIOR
  0x22, // VK_NEXT
  0x23, // VK_END
  0x24, // VK_HOME
  0x25, // VK_LEFT
  0x26, // VK_UP
  0x27, // VK_RIGHT
  0x28, // VK_DOWN
  0x2c, // VK_PRINT
  0x2d, // VK_INSERT
  0x2e, // VK_DELETE
  0x6a, // VK_DIVIDE
  0xa3, // VK_RCONTROL
  0xa5, // VK_RMENU
  0x5c, // VK_RWIN
  0x5d, // VK_APPS
])

export type MouseButton = 'left' | 'right' | 'middle'
export type MouseAction = 'move' | 'down' | 'up' | 'click' | 'doubleclick' | 'wheel'

export interface KeyEvent {
  /** Windows 虚拟键码 */
  vk: number
  /** 键盘扫描码 */
  sc: number
  action: 'down' | 'up'
}

export interface ScreenSize {
  /** 逻辑像素宽度（Electron `display.bounds`，已被系统缩放折算过） */
  width: number
  /** 逻辑像素高度 */
  height: number
  /** 显示缩放系数（125% 缩放时为 1.25）；注入原生 API 需要乘回物理像素 */
  scaleFactor?: number
}

/* ------------------------------------------------------------------ */
/* FFI 绑定                                                            */
/* ------------------------------------------------------------------ */

/** koffi 绑定出来的原生函数 */
type NativeFn = (...args: unknown[]) => unknown

let bound = false
let setCursorPos: NativeFn | null = null
let mouseEvent: NativeFn | null = null
let keybdEvent: NativeFn | null = null

/**
 * 加载 user32.dll 并绑定需要的函数。
 *
 * 这里刻意使用 `SetCursorPos` / `mouse_event` / `keybd_event` 而不是
 * `SendInput`：前三个都是纯标量参数，而 `SendInput` 需要构造带联合体的
 * `INPUT` 结构体数组，用 FFI 描述起来冗长且容易出错。
 * 这三个 API 在 Windows 11 上依然完整可用。
 */
export function initInputInjector(): boolean {
  if (bound) return true
  try {
    const user32 = koffi.load('user32.dll')
    setCursorPos = user32.func('__stdcall', 'SetCursorPos', 'bool', ['int32_t', 'int32_t'])
    mouseEvent = user32.func('__stdcall', 'mouse_event', 'void', [
      'uint32_t',
      'int32_t',
      'int32_t',
      'uint32_t',
      'uintptr_t',
    ])
    keybdEvent = user32.func('__stdcall', 'keybd_event', 'void', [
      'uint8_t',
      'uint8_t',
      'uint32_t',
      'uintptr_t',
    ])
    bound = true
    return true
  } catch (err) {
    console.error('[injector] koffi 初始化失败:', err)
    return false
  }
}

export function isInjectorReady(): boolean {
  return bound
}

/* ------------------------------------------------------------------ */
/* 注入器                                                              */
/* ------------------------------------------------------------------ */

/**
 * 远程键鼠注入器（学生端）。
 *
 * 教师端发送的是**归一化坐标**（0..1），这里按本机屏幕分辨率换算成像素，
 * 这样教师机和学生机分辨率不一致时也不会错位。
 */
export class InputInjector {
  constructor(private readonly getScreen: () => ScreenSize) {}

  /**
   * 移动鼠标到归一化坐标。
   *
   * 教师端传来的是**画面内的比例**（0..1），画面是屏幕的物理像素，
   * 而 `SetCursorPos` 在 DPI 感知进程里也按物理像素解释。
   * `screen.getPrimaryDisplay().bounds` 给的是逻辑像素，所以这里必须乘回
   * `scaleFactor`；否则学生机开了 125%/150% 缩放时，鼠标会往左上角偏。
   */
  moveMouse(normalizedX: number, normalizedY: number): void {
    if (!setCursorPos) return
    const screen = this.getScreen()
    const scale = screen.scaleFactor && screen.scaleFactor > 0 ? screen.scaleFactor : 1
    const width = screen.width * scale
    const height = screen.height * scale
    const x = Math.round(clamp(normalizedX, 0, 1) * Math.max(0, width - 1))
    const y = Math.round(clamp(normalizedY, 0, 1) * Math.max(0, height - 1))
    setCursorPos(x, y)
  }

  /** 鼠标按键 */
  mouseButton(action: MouseAction, button: MouseButton): void {
    if (!mouseEvent) return
    const isPress = action === 'down' || action === 'click' || action === 'doubleclick'
    mouseEvent(isPress ? downFlag(button) : upFlag(button), 0, 0, 0, 0)
    if (action === 'click' || action === 'doubleclick') {
      mouseEvent(upFlag(button), 0, 0, 0, 0)
      if (action === 'doubleclick') {
        mouseEvent(downFlag(button), 0, 0, 0, 0)
        mouseEvent(upFlag(button), 0, 0, 0, 0)
      }
    }
  }

  /** 滚轮滚动，delta 为正表示向上 */
  wheel(delta: number): void {
    if (!mouseEvent) return
    const value = Math.max(-1200, Math.min(1200, Math.round(delta)))
    mouseEvent(MOUSEEVENTF_WHEEL, 0, 0, value, 0)
  }

  /**
   * 键盘按键。
   *
   * 优先使用扫描码（KEYEVENTF_SCANCODE），这样即使学生机正在使用中文
   * 输入法，教师按下的按键也能被正确传递，而不是变成候选词。
   */
  key(event: KeyEvent): void {
    if (!keybdEvent) return
    let flags = KEYEVENTF_SCANCODE
    if (event.action === 'up') flags |= KEYEVENTF_KEYUP
    if (EXTENDED_KEYS.has(event.vk)) flags |= KEYEVENTF_EXTENDEDKEY
    keybdEvent(event.vk, event.sc, flags, 0)
  }
}

function downFlag(button: MouseButton): number {
  switch (button) {
    case 'right':
      return MOUSEEVENTF_RIGHTDOWN
    case 'middle':
      return MOUSEEVENTF_MIDDLEDOWN
    default:
      return MOUSEEVENTF_LEFTDOWN
  }
}

function upFlag(button: MouseButton): number {
  switch (button) {
    case 'right':
      return MOUSEEVENTF_RIGHTUP
    case 'middle':
      return MOUSEEVENTF_MIDDLEUP
    default:
      return MOUSEEVENTF_LEFTUP
  }
}

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min
  return Math.min(max, Math.max(min, value))
}
