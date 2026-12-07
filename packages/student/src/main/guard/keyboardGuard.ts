import koffi from 'koffi'

/**
 * 键盘防护（Windows 低级键盘钩子）。
 *
 * 遮罩只能挡住窗口内的输入，Win / Alt+Tab 这类系统快捷键必须用
 * `WH_KEYBOARD_LL` 全局钩子才能拦。只在「受控状态」（广播 / 锁定）期间安装，
 * 解除后立即卸载，平时不影响学生正常使用。
 *
 * 两个关键点：
 *   - **教师远程注入的按键要放行**，否则接管功能会连字都打不进去。注入事件带
 *     `LLKHF_INJECTED` 标志；这里只在接管模式下放行注入，同时也能顺手挡掉
 *     向日葵/ToDesk 这类用 SendInput 注入输入的远程控制软件。
 *   - 钩子回调全局生效且在主线程执行，必须极简、绝不抛异常，否则会拖慢整台机器。
 */

const WH_KEYBOARD_LL = 13

const WM_KEYDOWN = 0x0100
const WM_KEYUP = 0x0101
const WM_SYSKEYDOWN = 0x0104
const WM_SYSKEYUP = 0x0105

const LLKHF_INJECTED = 0x10

const VK_TAB = 0x09
const VK_CONTROL = 0x11
const VK_MENU = 0x12
const VK_ESCAPE = 0x1b
const VK_SPACE = 0x20
const VK_LWIN = 0x5b
const VK_RWIN = 0x5c
const VK_LCONTROL = 0xa2
const VK_RCONTROL = 0xa3
const VK_LMENU = 0xa4
const VK_RMENU = 0xa5
const VK_F4 = 0x73

interface KbdLlHookStruct {
  vkCode: number
  scanCode: number
  flags: number
  time: number
  dwExtraInfo: number
}

type NativeFn = (...args: unknown[]) => unknown

let available = false
let active = false
/** 接管模式下放行注入事件（教师远程键鼠） */
let allowInjected = false
let hookHandle = 0
let callbackRef: bigint | null = null

let callNextHookEx: NativeFn | null = null
let unhook: NativeFn | null = null

let altDown = false
let ctrlDown = false

export function isKeyboardGuardAvailable(): boolean {
  return available
}

export function isKeyboardGuardActive(): boolean {
  return active
}

/** 接管模式开关：只有接管时才让注入事件通过 */
export function setAllowInjected(value: boolean): void {
  allowInjected = value
}

export function setKeyboardGuardEnabled(enabled: boolean): void {
  if (enabled) {
    install()
  } else {
    uninstall()
  }
}

function keyBlocked(vk: number): boolean {
  // Win 单键与所有 Win+* 组合
  if (vk === VK_LWIN || vk === VK_RWIN) return true
  // Alt+Tab / Alt+Shift+Tab / Ctrl+Alt+Tab
  if (vk === VK_TAB && altDown) return true
  // Alt+Esc、Ctrl+Esc、Ctrl+Shift+Esc
  if (vk === VK_ESCAPE && (altDown || ctrlDown)) return true
  // Alt+F4
  if (vk === VK_F4 && altDown) return true
  // Alt+Space（窗口系统菜单）
  if (vk === VK_SPACE && altDown) return true
  return false
}

function handleKey(wParam: number, info: KbdLlHookStruct): boolean {
  const vk = info.vkCode >>> 0
  const flags = info.flags >>> 0
  const injected = (flags & LLKHF_INJECTED) !== 0

  if (injected) {
    // 教师接管时放行；其余时间连注入一起拦（挡远程控制软件）
    return !allowInjected
  }

  const isDown = wParam === WM_KEYDOWN || wParam === WM_SYSKEYDOWN
  const isUp = wParam === WM_KEYUP || wParam === WM_SYSKEYUP

  const blocked = keyBlocked(vk)

  // 组合键判断完再更新修饰键状态，避免把「刚按下的 Alt」当成已按住
  if (isDown) {
    if (vk === VK_LMENU || vk === VK_RMENU || vk === VK_MENU) altDown = true
    if (vk === VK_LCONTROL || vk === VK_RCONTROL || vk === VK_CONTROL) ctrlDown = true
  } else if (isUp) {
    if (vk === VK_LMENU || vk === VK_RMENU || vk === VK_MENU) altDown = false
    if (vk === VK_LCONTROL || vk === VK_RCONTROL || vk === VK_CONTROL) ctrlDown = false
  }

  return blocked
}

function install(): void {
  if (active) return
  if (process.env['LANCLASS_NO_GUARD'] === '1') {
    console.log('[guard] 已通过 LANCLASS_NO_GUARD 关闭键盘防护')
    return
  }
  if (process.platform !== 'win32') {
    console.warn('[guard] 非 Windows 平台，跳过键盘防护')
    return
  }
  if (available) {
    active = true
    return
  }

  try {
    const user32 = koffi.load('user32.dll')
    const HookProc = koffi.proto('intptr_t __stdcall HookProc(int32_t, uintptr_t, void *)')
    const KbdHookStruct = koffi.struct('KBDLLHOOKSTRUCT', {
      vkCode: 'uint32_t',
      scanCode: 'uint32_t',
      flags: 'uint32_t',
      time: 'uint32_t',
      dwExtraInfo: 'uintptr_t',
    })
    const setHook = user32.func('__stdcall', 'SetWindowsHookExW', 'intptr_t', [
      'int32_t',
      koffi.pointer(HookProc),
      'intptr_t',
      'uint32_t',
    ])
    callNextHookEx = user32.func('__stdcall', 'CallNextHookEx', 'intptr_t', [
      'intptr_t',
      'int32_t',
      'uintptr_t',
      'intptr_t',
    ])
    unhook = user32.func('__stdcall', 'UnhookWindowsHookEx', 'bool', ['intptr_t'])

    const callback = (nCode: number, wParam: number, lParam: number): number => {
      try {
        if (nCode < 0) return Number(callNextHookEx?.(0, nCode, wParam, lParam) ?? 0)
        // 只处理键盘按下/抬起，其它消息直接放行
        if (
          wParam !== WM_KEYDOWN &&
          wParam !== WM_KEYUP &&
          wParam !== WM_SYSKEYDOWN &&
          wParam !== WM_SYSKEYUP
        ) {
          return Number(callNextHookEx?.(0, nCode, wParam, lParam) ?? 0)
        }
        const info = koffi.decode(lParam, KbdHookStruct) as unknown as KbdLlHookStruct
        if (handleKey(wParam, info)) return 1
        return Number(callNextHookEx?.(0, nCode, wParam, lParam) ?? 0)
      } catch {
        // 回调里绝不能让异常冒到原生层
        try {
          return Number(callNextHookEx?.(0, nCode, wParam, lParam) ?? 0)
        } catch {
          return 0
        }
      }
    }

    callbackRef = koffi.register(callback, koffi.pointer(HookProc))
    const handle = setHook(WH_KEYBOARD_LL, callbackRef, 0, 0)
    hookHandle = Number(handle)
    if (!hookHandle) {
      console.warn('[guard] 键盘钩子安装失败（可能被安全软件拦截）')
      if (callbackRef) koffi.unregister(callbackRef)
      callbackRef = null
      return
    }
    available = true
    active = true
    console.log('[guard] 键盘防护已启用')
  } catch (err) {
    console.warn('[guard] 键盘防护不可用（已降级为仅遮罩/看门狗）:', err)
    available = false
  }
}

function uninstall(): void {
  if (!active) return
  active = false
  altDown = false
  ctrlDown = false
  if (hookHandle && unhook) {
    try {
      unhook(hookHandle)
    } catch (err) {
      console.warn('[guard] 卸载键盘钩子失败:', err)
    }
    hookHandle = 0
    console.log('[guard] 键盘防护已停用')
  }
  if (callbackRef) {
    try {
      koffi.unregister(callbackRef)
    } catch {
      /* ignore */
    }
    callbackRef = null
  }
}