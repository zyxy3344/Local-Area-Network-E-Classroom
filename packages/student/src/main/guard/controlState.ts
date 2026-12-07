import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { JsonStore, studentConfigDir } from '../store.js'

/**
 * 受控状态持久化 + 看门狗心跳。
 *
 * 这里有两份文件：
 *   - `control-state.json`：需要跨重启保留的状态（是否锁定、是否在广播、是否配对过）
 *   - `guard-status.json`：主进程每 2 秒覆盖写的心跳，看门狗据此判断主进程与网络状态
 *
 * 两份分开是为了不让「每 2 秒一次的心跳」把持久状态反复写盘。
 */

/** 断联后多久还没连上教师机就上保护锁 */
export const GUARD_GRACE_MS = 120_000

/** 心跳写盘间隔 */
export const GUARD_HEARTBEAT_MS = 2_000

/** 看门狗判定心跳过期的阈值 */
export const GUARD_STATUS_STALE_MS = 10_000

/** 设备启动后先给网络和教师端一点时间，别一开机就锁 */
export const GUARD_BOOT_GRACE_MS = 90_000

export interface ControlState extends Record<string, unknown> {
  /** 教师端下发的考试锁定 */
  examLock: boolean
  /** 教师端正在广播 */
  cast: boolean
  /** 本地断联保护锁 */
  guardLock: boolean
  /** 是否曾经配对/连接过教师机（首次配置例外的依据） */
  paired: boolean
  /** 最近一次已知的教师机 IP */
  teacherIp: string
  /** 最近一次与教师机连通的时间，跨重启保留，避免宽限期无限重置 */
  lastSeenAt: number
  since: number
}

export interface GuardStatus {
  updatedAt: number
  pid: number
  connected: boolean
  teacherIp: string
  lastSeenAt: number
  examLock: boolean
  cast: boolean
  guardLock: boolean
  paired: boolean
}

const DEFAULTS: ControlState = {
  examLock: false,
  cast: false,
  guardLock: false,
  paired: false,
  teacherIp: '',
  lastSeenAt: 0,
  since: 0,
}

/** 开发/冒烟环境彻底关掉持久化与保护锁，避免把开发机自己锁住 */
export function isPersistenceEnabled(): boolean {
  if (process.env['LANCLASS_NO_PERSIST'] === '1') return false
  // 开发环境（未打包）不写真实配置目录：它和绿色版共用 %APPDATA%\LanClassStudent，
  // 调试时的状态会污染正式运行的那份。需要本机验证时设 LANCLASS_FORCE_GUARD=1。
  return app.isPackaged || process.env['LANCLASS_FORCE_GUARD'] === '1'
}

export function controlStateFile(): string {
  return join(studentConfigDir(), 'control-state.json')
}

export function guardStatusFile(): string {
  return join(studentConfigDir(), 'guard-status.json')
}

export function guardRequestFile(): string {
  return join(studentConfigDir(), 'guard-lock.request')
}

const store = new JsonStore<ControlState>(controlStateFile(), DEFAULTS)

export function readControlState(): ControlState {
  if (!isPersistenceEnabled()) return { ...DEFAULTS }
  return store.read()
}

/**
 * 绕过内存缓存直接读文件。
 *
 * 看门狗是独立进程，长期运行且只在需要时读一次控制状态；用 `JsonStore`
 * 的缓存会永远停在启动那一刻（比如 `paired` 从 false 变 true 之后读不到）。
 */
export function readControlStateFile(): ControlState {
  const file = controlStateFile()
  if (!existsSync(file)) return { ...DEFAULTS }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<ControlState>
    return { ...DEFAULTS, ...parsed }
  } catch {
    return { ...DEFAULTS }
  }
}

export function patchControlState(patch: Partial<ControlState>): ControlState {
  if (!isPersistenceEnabled()) return { ...DEFAULTS, ...patch }
  return store.write(patch)
}

export function resetControlState(): void {
  if (isPersistenceEnabled()) {
    store.write({
      examLock: false,
      cast: false,
      guardLock: false,
      since: 0,
    })
  }
  clearGuardLockRequest()
}

/** 主进程心跳：临时文件 + rename，避免看门狗读到半个 JSON */
export function writeGuardStatus(status: GuardStatus): void {
  if (!isPersistenceEnabled()) return
  const file = guardStatusFile()
  const temp = `${file}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(status), 'utf8')
    renameSync(temp, file)
  } catch {
    /* 心跳写失败不影响运行 */
  }
}

export function readGuardStatus(): GuardStatus | null {
  const file = guardStatusFile()
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as GuardStatus
    if (typeof parsed.updatedAt !== 'number') return null
    return parsed
  } catch {
    return null
  }
}

/** 原始读取配置（看门狗是独立进程，不能复用 identity 里的缓存单例） */
export function readRawConfig(): { teacherIp?: string; lastTeacherIp?: string } {
  const file = join(studentConfigDir(), 'config.json')
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    return {
      teacherIp: typeof parsed['teacherIp'] === 'string' ? parsed['teacherIp'] : '',
      lastTeacherIp: typeof parsed['lastTeacherIp'] === 'string' ? parsed['lastTeacherIp'] : '',
    }
  } catch {
    return {}
  }
}

/* ---------------------------------------------------------------- */
/* 看门狗 -> 主进程的「请上保护锁」信号                              */
/* ---------------------------------------------------------------- */

export function requestGuardLock(): void {
  if (!isPersistenceEnabled()) return
  try {
    writeFileSync(guardRequestFile(), String(Date.now()), 'utf8')
  } catch {
    /* ignore */
  }
}

export function isGuardLockRequested(): boolean {
  if (!isPersistenceEnabled()) return false
  return existsSync(guardRequestFile())
}

export function clearGuardLockRequest(): void {
  rmSync(guardRequestFile(), { force: true })
}