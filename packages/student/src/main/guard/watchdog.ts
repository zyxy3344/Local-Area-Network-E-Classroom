import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { PORTS } from '@lanclass/shared'
import { studentConfigDir } from '../store.js'
import {
  GUARD_BOOT_GRACE_MS,
  GUARD_GRACE_MS,
  GUARD_STATUS_STALE_MS,
  clearGuardLockRequest,
  isGuardLockRequested,
  readControlStateFile,
  readGuardStatus,
  readRawConfig,
  requestGuardLock,
} from './controlState.js'

/**
 * 学生端看门狗。
 *
 * 主进程被结束后，由这个独立进程把它重新拉起来；同时负责「联系不上教师机
 * 就上保护锁」的判定。它故意不申请单实例锁，也不创建托盘/窗口。
 *
 * 只在打包环境启用（开发时 `process.execPath` 是 electron.exe，拉起参数是错的）。
 */

export const WATCHDOG_FLAG = '--lanclass-watchdog'
export const GUARD_LOCK_FLAG = '--guard-lock'

const CHECK_MS = 3_000
/** 两次拉起之间的最小间隔，避免主进程启动即崩时刷进程 */
const RESPAWN_INTERVAL_MS = 3_000

export function isWatchdogMode(): boolean {
  return process.argv.includes(WATCHDOG_FLAG)
}

export function isGuardLockFlag(): boolean {
  return process.argv.includes(GUARD_LOCK_FLAG)
}

export function isWatchdogEnabled(): boolean {
  return process.env['LANCLASS_NO_WATCHDOG'] !== '1'
}

function pidFile(): string {
  return join(studentConfigDir(), 'watchdog.pid')
}

function stopFile(): string {
  return join(studentConfigDir(), 'watchdog.stop')
}

function isAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM 说明进程存在但没权限，也算活着
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readPid(): number {
  try {
    const value = Number.parseInt(readFileSync(pidFile(), 'utf8'), 10)
    return Number.isFinite(value) ? value : 0
  } catch {
    return 0
  }
}

/** 主进程正常退出时调用：让看门狗别再把自己拉起来 */
export function stopWatchdog(): void {
  try {
    writeFileSync(stopFile(), String(Date.now()), 'utf8')
  } catch {
    /* ignore */
  }
  const pid = readPid()
  if (pid && pid !== process.pid && isAlive(pid)) {
    try {
      process.kill(pid)
    } catch {
      /* ignore */
    }
  }
}

/** 主进程启动时调用：清掉上次遗留的停止标记 */
export function clearWatchdogStop(): void {
  rmSync(stopFile(), { force: true })
}

/** 拉起看门狗（幂等） */
export function spawnWatchdog(): void {
  if (!isWatchdogEnabled()) return
  const existing = readPid()
  if (existing && existing !== process.pid && isAlive(existing)) return

  try {
    const child = spawn(
      process.execPath,
      [WATCHDOG_FLAG, `--parent-pid=${process.pid}`],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: process.env,
      },
    )
    child.unref()
    console.log(`[watchdog] 已启动看门狗 pid=${child.pid ?? '?'}`)
  } catch (err) {
    console.warn('[watchdog] 启动失败:', err)
  }
}

/* ---------------------------------------------------------------- */
/* 看门狗进程本体                                                    */
/* ---------------------------------------------------------------- */

function probeTeacher(ip: string, timeoutMs = 1200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: ip, port: PORTS.CONTROL })
    const done = (ok: boolean): void => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })
}

/** 判定当前是否应该上保护锁 */
async function shouldGuardLock(): Promise<boolean> {
  const status = readGuardStatus()
  const now = Date.now()
  const fresh = status !== null && now - status.updatedAt <= GUARD_STATUS_STALE_MS

  if (fresh && status) {
    if (status.connected) return false
    if (!status.paired) return false
    return now - status.lastSeenAt > GUARD_GRACE_MS
  }

  // 主进程状态不可用：退回持久化状态 + 配置文件
  const state = readControlStateFile()
  const cfg = readRawConfig()
  const teacherIp = state.teacherIp || cfg.teacherIp || cfg.lastTeacherIp || ''
  const paired = state.paired || Boolean(cfg.teacherIp) || Boolean(cfg.lastTeacherIp)
  if (!paired) return false

  const lastSeenAt = status?.lastSeenAt ?? 0
  if (teacherIp) {
    const reachable = await probeTeacher(teacherIp)
    if (reachable) return false
  }
  // 从没记录过 lastSeenAt 时按「刚启动」处理，给网络一点时间
  if (lastSeenAt === 0) return false
  return now - lastSeenAt > GUARD_GRACE_MS
}

/**
 * 看门狗主循环。由 `index.ts` 在 `--lanclass-watchdog` 模式下调用。
 */
export function runWatchdog(parentPid: number): void {
  const startedAt = Date.now()
  try {
    writeFileSync(pidFile(), String(process.pid), 'utf8')
  } catch {
    /* ignore */
  }
  console.log(`[watchdog] 已启动，监控主进程 pid=${parentPid}`)

  /** 当前被监控的主进程 pid；重新拉起后要更新，否则会一直以为主进程死了 */
  let trackedPid = parentPid
  let lastSpawnAt = 0
  let busy = false

  const tick = async (): Promise<void> => {
    if (busy) return
    busy = true
    try {
      if (existsSync(stopFile())) {
        console.log('[watchdog] 收到停止标记，退出')
        rmSync(pidFile(), { force: true })
        process.exit(0)
      }

      const parentAlive = isAlive(trackedPid)
      const shouldLock = await shouldGuardLock()
      const inBootGrace = Date.now() - startedAt < GUARD_BOOT_GRACE_MS

      if (shouldLock && !inBootGrace) {
        if (!isGuardLockRequested()) {
          console.log('[watchdog] 超过宽限期仍未联系上教师机，请求进入保护锁')
          requestGuardLock()
        }
      } else if (!shouldLock) {
        clearGuardLockRequest()
      }

      // 主进程没了就拉起来；需要锁定时带上 --guard-lock，启动即锁
      if (!parentAlive && Date.now() - lastSpawnAt > RESPAWN_INTERVAL_MS) {
        lastSpawnAt = Date.now()
        try {
          const args = isGuardLockRequested() ? [GUARD_LOCK_FLAG] : []
          const child = spawn(process.execPath, args, {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: process.env,
          })
          child.unref()
          if (child.pid) trackedPid = child.pid
          console.warn(`[watchdog] 主进程已退出，重新拉起 pid=${child.pid ?? '?'}`)
        } catch (err) {
          console.warn('[watchdog] 重新拉起主进程失败:', err)
        }
      }
    } catch (err) {
      console.warn('[watchdog] 检查循环出错:', err)
    } finally {
      busy = false
    }
  }

  void tick()
  const timer = setInterval(() => void tick(), CHECK_MS)
  timer.unref?.()
}