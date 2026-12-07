import { contextBridge, ipcRenderer } from 'electron'

export interface StudentStatus {
  state: string
  connected: boolean
  teacherIp: string
  name: string
  studentNo: string
  seat: string
  group: string
  hostname: string
  ip: string
  version: string
  broadcastActive: boolean
  locked: boolean
  /** 锁定来源：考试锁定 / 断联保护锁；未锁定为 null */
  lockMode: 'exam' | 'guard' | null
  /** 正在自动搜索教师机 */
  searching: boolean
  /** 自动搜索进度 */
  searchScanned: number
  searchTotal: number
  /** 正在扫的网段，例如 192.168.1.30/24 */
  searchSubnet: string
  /** 上一轮搜索没找到教师机 */
  searchFailed: boolean
  /** 上次自动搜索/发现拿到的教师机地址 */
  autoTeacherIp: string
  /** 教师端正在收集作业 */
  homework: { sessionId: string; title: string } | null
  /** 最近一次接收完成的分发 */
  received: { title: string; dir: string; count: number; receivedAt: number } | null
  /** 当前传输进度 */
  transfer: {
    direction: 'down' | 'up'
    label: string
    received: number
    total: number
  } | null
}

export interface BroadcastFrame {
  jpeg: Uint8Array
  width: number
  height: number
}

/** 锁定遮罩来源：考试锁定 / 断联保护锁 */
export type LockMode = 'exam' | 'guard'

/** 主进程下发给采集工作页的参数 */
export interface CaptureCommandPayload {
  width: number
  height: number
  fps: number
  quality: number
  /** `never` = 不把本机鼠标指针画进画面（远程接管时用） */
  cursor?: 'always' | 'never'
}

/**
 * 主进程可能在页面脚本挂载之前就下发过锁定文案，
 * 这里在 preload 阶段先收着，`onLockMode` 订阅时立刻回放一次。
 */
let lastLockMode: LockMode = 'exam'
ipcRenderer.on('lock:mode', (_event, mode: LockMode) => {
  lastLockMode = mode
})

const api = {
  getStatus: (): Promise<StudentStatus> => ipcRenderer.invoke('status:get'),

  setTeacher: (ip: string): Promise<StudentStatus> => ipcRenderer.invoke('teacher:set', ip),

  /** 主动搜索教师机（扫本机所在网段） */
  searchTeacher: (): Promise<StudentStatus> => ipcRenderer.invoke('teacher:search'),

  setConfig: (patch: {
    name?: string
    studentNo?: string
    seat?: string
    group?: string
  }): Promise<StudentStatus> => ipcRenderer.invoke('config:set', patch),

  /** 打开教师分发文件的接收目录 */
  openReceiveFolder: (): Promise<{ ok: boolean; dir: string }> =>
    ipcRenderer.invoke('files:open-receive'),

  /** 选择并提交作业文件（对话框在主进程弹出） */
  pickHomework: (): Promise<{ ok: boolean; uploaded: number; reason?: string }> =>
    ipcRenderer.invoke('homework:pick'),

  /** 打开本机日志目录（排查问题用） */
  openLogs: (): Promise<{ ok: boolean; dir: string }> => ipcRenderer.invoke('logs:open'),

  onStatus: (callback: (status: StudentStatus) => void): (() => void) => {
    const listener = (_event: unknown, status: StudentStatus): void => callback(status)
    ipcRenderer.on('status:changed', listener)
    return () => ipcRenderer.off('status:changed', listener)
  },

  onBroadcastFrame: (callback: (frame: BroadcastFrame) => void): (() => void) => {
    const listener = (_event: unknown, frame: BroadcastFrame): void => callback(frame)
    ipcRenderer.on('broadcast:frame', listener)
    return () => ipcRenderer.off('broadcast:frame', listener)
  },

  /** 遮罩窗口画出第一帧后回报主进程，日志里据此判断「到底显示了没有」 */
  reportBroadcastPainted: (): void => {
    ipcRenderer.send('broadcast:painted')
  },

  /* --- 以下只给隐藏的采集工作页（capture.html）用 --- */

  onCaptureStart: (callback: (command: CaptureCommandPayload) => void): (() => void) => {
    const listener = (_event: unknown, command: CaptureCommandPayload): void => callback(command)
    ipcRenderer.on('capture:start', listener)
    return () => ipcRenderer.off('capture:start', listener)
  },

  onCaptureStop: (callback: () => void): (() => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('capture:stop', listener)
    return () => ipcRenderer.off('capture:stop', listener)
  },

  captureReady: (): void => {
    ipcRenderer.send('capture:ready')
  },

  captureFailed: (message: string): void => {
    ipcRenderer.send('capture:error', message)
  },

  captureFrame: (frame: { jpeg: ArrayBuffer; width: number; height: number }): void => {
    ipcRenderer.send('capture:frame', frame)
  },

  /** 锁定遮罩切换文案（考试锁定 / 断联保护锁） */
  onLockMode: (callback: (mode: LockMode) => void): (() => void) => {
    callback(lastLockMode)
    const listener = (_event: unknown, mode: LockMode): void => callback(mode)
    ipcRenderer.on('lock:mode', listener)
    return () => ipcRenderer.off('lock:mode', listener)
  },

  /** 应急解锁（`--unlock` 窗口） */
  submitUnlockPassword: (password: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('unlock:submit', password),

  /** 关闭解锁窗口（不解除锁定） */
  closeUnlock: (): void => {
    ipcRenderer.send('unlock:close')
  },
}

export type LanClassStudentApi = typeof api

contextBridge.exposeInMainWorld('lanclass', api)
