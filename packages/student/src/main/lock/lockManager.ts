import { app } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { currentDir } from '../runtime.js'
import { resolvePreloadPath } from '../preloadPath.js'
import { MultiDisplayOverlay } from '../overlay/multiDisplay.js'

const DISABLE_TASKMGR_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System'
const DISABLE_TASKMGR_VALUE = 'DisableTaskMgr'

/** 锁定遮罩的两种来源，文案不一样 */
export type LockMode = 'exam' | 'guard'

/** 崩溃恢复用的标记文件内容 */
interface LockMarker {
  /** 锁定之前 DisableTaskMgr 的值；null 表示原本没有这个值 */
  previous: number | null
  since: number
}

/**
 * 锁定遮罩 + 任务管理器限制。
 *
 * 遮罩覆盖每一块屏幕（见 `MultiDisplayOverlay`），挡住鼠标点击；
 * 同时用 `HKCU\...\Policies\System\DisableTaskMgr = 1` 禁用任务管理器。
 *
 * **崩溃恢复**：开启限制前先把原值写进 `userData/exam-lock.json`。
 * 若进程被强杀导致没走到 `setSystemLock(false)`，下次启动时
 * `recoverIfNeeded()` 会按标记恢复原值，否则学生机会一直打不开任务管理器。
 *
 * 局限：Ctrl+Alt+Del 安全序列、注销、切换用户仍需管理员/组策略才能完全封死。
 */
export class LockManager {
  private readonly overlay: MultiDisplayOverlay
  private mode: LockMode | null = null
  private systemLocked = false
  private previousTaskMgr: number | null = null
  private taskMgrQueue: Promise<void> = Promise.resolve()
  private verifyTimer: NodeJS.Timeout | null = null

  constructor() {
    this.overlay = new MultiDisplayOverlay({
      backgroundColor: '#0b1020',
      title: '本机已锁定',
      webPreferences: {
        preload: resolvePreloadPath(),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
      load: (window) => {
        window.webContents.on('did-finish-load', () => {
          if (this.mode) window.webContents.send('lock:mode', this.mode)
        })
        void window.loadFile(join(currentDir, '../renderer/lock.html'))
      },
      onDisplayChange: () => this.pushMode(),
    })
  }

  get isEnabled(): boolean {
    return this.mode !== null
  }

  get currentMode(): LockMode | null {
    return this.mode
  }

  get isVisible(): boolean {
    return this.overlay.isVisible
  }

  /** 显示锁定遮罩；mode 为空时隐藏 */
  setMode(mode: LockMode | null): void {
    if (this.mode === mode) {
      if (mode) {
        this.overlay.show()
        this.overlay.focusPrimary()
      }
      return
    }
    this.mode = mode
    if (mode) {
      this.overlay.show()
      this.overlay.focusPrimary()
      this.pushMode()
    } else {
      this.overlay.hide()
    }
  }

  private pushMode(): void {
    if (!this.mode) return
    this.overlay.each((window) => {
      if (!window.isDestroyed()) window.webContents.send('lock:mode', this.mode)
    })
  }

  /** 保护期间周期性调用：重新置顶并抢回焦点 */
  reassert(): void {
    if (!this.mode) return
    this.overlay.reassert()
    this.overlay.focusPrimary()
  }

  /* ---------------------------------------------------------------- */
  /* 任务管理器限制                                                    */
  /* ---------------------------------------------------------------- */

  /** 启动时调用：上次若是「限制中异常退出」，把注册表恢复原状 */
  recoverIfNeeded(): void {
    if (!existsSync(this.markerPath)) return
    let previous: number | null
    try {
      const marker = JSON.parse(readFileSync(this.markerPath, 'utf8')) as LockMarker
      previous = typeof marker.previous === 'number' ? marker.previous : null
    } catch {
      // 标记文件损坏时按「原本没有该值」处理，至少不要留下禁用状态
      previous = null
    }
    // 必须排队：恢复和「启动即锁定」都会动同一个注册表值，
    // 并发执行时可能把崩溃前的 1 当成"原值"保存，解锁后任务管理器就永久失效了。
    this.taskMgrQueue = this.taskMgrQueue.then(
      () =>
        new Promise<void>((resolve) => {
          this.restoreTaskManager(previous, () => {
            rmSync(this.markerPath, { force: true })
            console.warn('[lock] 检测到上次限制未正常解除，已恢复任务管理器设置')
            resolve()
          })
        }),
    )
  }

  /**
   * 开关任务管理器限制。
   *
   * 广播和锁定都属于「受控状态」，都该禁用任务管理器——否则学生只要在
   * 广播时打开任务管理器结束进程就能脱离。
   */
  setSystemLock(locked: boolean): void {
    if (locked === this.systemLocked) return
    this.systemLocked = locked
    this.taskMgrQueue = this.taskMgrQueue
      .then(() => this.applySystemLock(locked))
      .catch((err) => console.warn('[lock] 任务管理器设置失败:', err))

    if (locked) {
      this.startVerifyTimer()
    } else {
      this.stopVerifyTimer()
    }
  }

  private get markerPath(): string {
    return join(app.getPath('userData'), 'exam-lock.json')
  }

  private applySystemLock(locked: boolean): Promise<void> {
    return new Promise((resolve) => {
      if (locked) {
        this.readTaskMgrValue((previous) => {
          this.previousTaskMgr = previous
          try {
            const marker: LockMarker = { previous, since: Date.now() }
            writeFileSync(this.markerPath, JSON.stringify(marker), 'utf8')
          } catch (err) {
            console.warn('[lock] 无法写入限制标记，崩溃后将无法自动恢复:', err)
          }
          this.writeTaskMgrValue(1, () => {
            console.log('[lock] 已禁用任务管理器与 Ctrl+Alt+Del')
            resolve()
          })
        })
      } else {
        this.restoreTaskManager(this.previousTaskMgr, () => {
          this.previousTaskMgr = null
          rmSync(this.markerPath, { force: true })
          resolve()
        })
      }
    })
  }

  /** 学生若把注册表改回去，这里每 5 秒补写一次 */
  private startVerifyTimer(): void {
    if (this.verifyTimer) return
    this.verifyTimer = setInterval(() => this.verifyTaskManager(), 5000)
    this.verifyTimer.unref?.()
  }

  private stopVerifyTimer(): void {
    if (!this.verifyTimer) return
    clearInterval(this.verifyTimer)
    this.verifyTimer = null
  }

  private verifyTaskManager(): void {
    if (!this.systemLocked) return
    this.readTaskMgrValue((value) => {
      if (value !== 1) {
        console.warn('[lock] 任务管理器限制被改动，已重新写入')
        this.writeTaskMgrValue(1)
      }
    })
  }

  /* ---------------------------------------------------------------- */
  /* 注册表操作                                                        */
  /* ---------------------------------------------------------------- */

  /** 读当前值；不存在返回 null */
  private readTaskMgrValue(cb: (value: number | null) => void): void {
    execFile(
      'reg',
      ['query', DISABLE_TASKMGR_KEY, '/v', DISABLE_TASKMGR_VALUE],
      { windowsHide: true },
      (error, stdout) => {
        if (error) {
          cb(null)
          return
        }
        const match = /REG_\w+\s+(0x[0-9a-f]+|\d+)/i.exec(stdout)
        cb(match ? Number.parseInt(match[1], match[1].startsWith('0x') ? 16 : 10) : null)
      },
    )
  }

  private writeTaskMgrValue(value: number, cb?: () => void): void {
    execFile(
      'reg',
      [
        'add',
        DISABLE_TASKMGR_KEY,
        '/v',
        DISABLE_TASKMGR_VALUE,
        '/t',
        'REG_DWORD',
        '/f',
        '/d',
        String(value),
      ],
      { windowsHide: true },
      () => cb?.(),
    )
  }

  private deleteTaskMgrValue(cb?: () => void): void {
    execFile(
      'reg',
      ['delete', DISABLE_TASKMGR_KEY, '/v', DISABLE_TASKMGR_VALUE, '/f'],
      { windowsHide: true },
      () => cb?.(),
    )
  }

  /** 把值恢复成 `previous`：原本没有就删掉，原本有就写回原值 */
  private restoreTaskManager(previous: number | null, cb?: () => void): void {
    if (previous === null) {
      this.deleteTaskMgrValue(() => {
        console.log('[lock] 已删除 DisableTaskMgr，任务管理器恢复可用')
        cb?.()
      })
    } else {
      this.writeTaskMgrValue(previous, () => {
        console.log(`[lock] 已把 DisableTaskMgr 恢复为 ${previous}`)
        cb?.()
      })
    }
  }

  destroy(): void {
    this.stopVerifyTimer()
    this.overlay.destroy()
    // 应用退出时尽量恢复，避免留下禁用的任务管理器
    this.setSystemLock(false)
    this.mode = null
  }
}