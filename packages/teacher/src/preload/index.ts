import { contextBridge, ipcRenderer } from 'electron'
import type { FileHubSnapshot, QualityProfile, StudentDevice } from '@lanclass/shared'

export interface TeacherStateSnapshot {
  teacher: {
    id: string
    name: string
    hostname: string
    ip: string
    os: string
    version: string
  }
  screen: { width: number; height: number; scaleFactor: number }
  devices: StudentDevice[]
  broadcastActive: boolean
  broadcastTargets: string[]
  monitoring: string[]
  /** 当前正在被接管的设备（null 表示没有） */
  takeover: string | null
  recording: RecordingStatusPayload
  /** 教师端考试锁定状态（持久化） */
  lockEnabled: boolean
  /** 是否已设置应急解锁密码 */
  unlockPasswordSet: boolean
  /** 文件分发 / 作业收集的当前状态 */
  files: FileHubSnapshot
}

/** 本机网卡信息，供「学生机连不上时手动填 IP」参考 */
export interface NetworkAddressPayload {
  name: string
  address: string
  prefix: number
  virtual: boolean
}

/** 防火墙自检结果 */
export interface FirewallStatusPayload {
  /** 检测是否成功（非 Windows 或读取失败时为 false） */
  checked: boolean
  /** Windows 防火墙是否在启用状态 */
  firewallEnabled: boolean
  /** 7001/7002 是否已有生效的入站放行规则 */
  portsAllowed: boolean
  /** 7003/UDP 是否放行，只影响广播发现，不影响连接 */
  discoveryAllowed: boolean
  /** 是否已存在针对本程序 exe 的放行规则 */
  appRuleFound: boolean
  reason?: string
}

/** 录制状态；`active` 为 false 时其余字段可能是上一段的残留值 */
export interface RecordingStatusPayload {
  active: boolean
  file: string | null
  frames: number
  bytes: number
  durationMs: number
}

/** 录像列表条目 */
export interface RecordingEntryPayload {
  path: string
  name: string
  sizeBytes: number
  modifiedAt: number
  durationMs: number
  frames: number
  width: number
  height: number
}

export interface ReplayFramePayload {
  jpeg: Uint8Array
  ts: number
  index: number
}

export interface ReplayMetaPayload {
  durationMs: number
  totalFrames: number
  width: number
  height: number
}

export interface ReplayStatePayload {
  playing: boolean
  ts: number
  index: number
  totalFrames: number
}

export interface MonitorFramePayload {
  deviceId: string
  jpeg: Uint8Array
  width: number
  height: number
  timestamp: number
}

/** 学生端回传的一条终端命令结果（M5） */
export interface CommandResultPayload {
  deviceId: string | null
  requestId: string
  ok: boolean
  exitCode: number | null
  durationMs: number
  output?: string
  error?: string
  truncated?: boolean
}

/** 主进程下发给采集工作页的参数 */
export interface CaptureCommandPayload {
  sourceId: string | null
  width: number
  height: number
  fps: number
  quality: number
}

const api = {
  getState: (): Promise<TeacherStateSnapshot> => ipcRenderer.invoke('state:get'),

  /** 本机网卡地址，界面用来提示学生机该填哪个 IP */
  getNetworkInfo: (): Promise<{ port: number; addresses: NetworkAddressPayload[] }> =>
    ipcRenderer.invoke('network:info'),

  /** 检查防火墙是否放行了 7001/7002 */
  getFirewallStatus: (): Promise<FirewallStatusPayload> => ipcRenderer.invoke('firewall:status'),

  /** 一键放行（会弹 UAC） */
  openFirewallPorts: (): Promise<{
    ok: boolean
    status: FirewallStatusPayload
    reason?: string
  }> => ipcRenderer.invoke('firewall:open'),

  listSources: (): Promise<{ id: string; name: string }[]> => ipcRenderer.invoke('cast:sources'),

  startBroadcast: (options: {
    sourceId: string | null
    preset: 'grid' | 'detail' | 'high'
    targets: string[]
  }): Promise<TeacherStateSnapshot> => ipcRenderer.invoke('cast:start', options),

  stopBroadcast: (): Promise<TeacherStateSnapshot> => ipcRenderer.invoke('cast:stop'),

  requestMonitor: (
    deviceId: string,
    preset:
      | 'grid'
      | 'detail'
      | 'monitor'
      | 'monitorGrid'
      | 'high'
      | 'control'
      | 'wall'
      | 'wallLite'
      | 'wallIdle',
    options?: { cursor?: 'always' | 'never' },
  ): Promise<TeacherStateSnapshot> =>
    ipcRenderer.invoke('monitor:request', { deviceId, preset, cursor: options?.cursor }),

  stopMonitor: (deviceId: string): Promise<TeacherStateSnapshot> =>
    ipcRenderer.invoke('monitor:stop', { deviceId }),

  sendMouse: (data: unknown): void => {
    ipcRenderer.send('input:mouse', data)
  },
  sendKey: (data: unknown): void => {
    ipcRenderer.send('input:key', data)
  },
  sendText: (data: unknown): void => {
    ipcRenderer.send('input:text', data)
  },
  execCommand: (options: {
    deviceIds: string[]
    command: string
    timeoutMs?: number
  }): Promise<{ ok: boolean; reason?: string; sent: number; requestId?: string }> =>
    ipcRenderer.invoke('cmd:exec', options),
  setLockMode: (enabled: boolean): Promise<TeacherStateSnapshot> =>
    ipcRenderer.invoke('lock:set', enabled),

  /** 设置/更新学生机的应急解锁密码 */
  setUnlockPassword: (password: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('lock:set-password', password),

  setTakeover: (deviceId: string, enabled: boolean): void => {
    ipcRenderer.send('control:takeover', { deviceId, enabled })
  },

  /* ---------------- 录制 / 回放 / 截图（M3） ---------------- */

  startRecording: (): Promise<TeacherStateSnapshot> => ipcRenderer.invoke('recording:start'),

  stopRecording: (): Promise<TeacherStateSnapshot> => ipcRenderer.invoke('recording:stop'),

  listRecordings: (): Promise<RecordingEntryPayload[]> => ipcRenderer.invoke('recording:list'),

  playRecording: (file: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('recording:play', file),

  revealRecording: (file: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('recording:reveal', file),

  saveScreenshot: (
    deviceId: string,
  ): Promise<{ ok: boolean; path?: string; reason?: string }> =>
    ipcRenderer.invoke('screenshot:save', { deviceId }),

  /** 录制因达上限自动停止时通知界面 */
  onRecordingResult: (
    callback: (result: { reason: 'manual' | 'limit'; frames: number; durationMs: number }) => void,
  ): (() => void) => {
    const listener = (_event: unknown, result: { reason: 'manual' | 'limit'; frames: number; durationMs: number }): void =>
      callback(result)
    ipcRenderer.on('recording:result', listener)
    return () => ipcRenderer.off('recording:result', listener)
  },

  /* --- 以下三个只在回放窗口里用 --- */

  onReplayFrame: (callback: (frame: ReplayFramePayload) => void): (() => void) => {
    const listener = (_event: unknown, frame: ReplayFramePayload): void => callback(frame)
    ipcRenderer.on('replay:frame', listener)
    return () => ipcRenderer.off('replay:frame', listener)
  },

  onReplayMeta: (callback: (meta: ReplayMetaPayload) => void): (() => void) => {
    const listener = (_event: unknown, meta: ReplayMetaPayload): void => callback(meta)
    ipcRenderer.on('replay:meta', listener)
    return () => ipcRenderer.off('replay:meta', listener)
  },

  onReplayState: (callback: (state: ReplayStatePayload) => void): (() => void) => {
    const listener = (_event: unknown, state: ReplayStatePayload): void => callback(state)
    ipcRenderer.on('replay:state', listener)
    return () => ipcRenderer.off('replay:state', listener)
  },

  replayToggle: (): void => {
    ipcRenderer.send('replay:toggle')
  },

  /** 回放窗口渲染层就绪，通知主进程开始推帧 */
  replayReady: (): void => {
    ipcRenderer.send('replay:ready')
  },

  replaySeek: (ms: number): void => {
    ipcRenderer.send('replay:seek', ms)
  },

  /* --- 以下四个只在采集工作页（隐藏窗口）里用 --- */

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

  /* ---------------- 文件分发 / 作业收集（M4） ---------------- */

  getFilesSnapshot: (): Promise<FileHubSnapshot> => ipcRenderer.invoke('files:snapshot'),

  /** 弹出文件选择框，返回绝对路径 */
  pickFiles: (): Promise<string[]> => ipcRenderer.invoke('files:pick'),

  shareFiles: (
    paths: string[],
    title: string,
    targets: string[],
  ): Promise<{ ok: boolean; reason?: string; sent: number }> =>
    ipcRenderer.invoke('files:share', { paths, title, targets }),

  startHomework: (
    title: string,
    targets: string[],
  ): Promise<{ ok: boolean; reason?: string; sent: number }> =>
    ipcRenderer.invoke('homework:start', { title, targets }),

  stopHomework: (): Promise<FileHubSnapshot> => ipcRenderer.invoke('homework:stop'),

  revealHomework: (dir: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('homework:reveal', dir),

  /** 打开本机日志目录（M6） */
  openLogs: (): Promise<{ ok: boolean; dir: string; file: string }> =>
    ipcRenderer.invoke('logs:open'),

  getLogInfo: (): Promise<{ dir: string; file: string }> => ipcRenderer.invoke('logs:info'),

  onFilesChanged: (callback: (snapshot: FileHubSnapshot) => void): (() => void) => {
    const listener = (_event: unknown, snapshot: FileHubSnapshot): void => callback(snapshot)
    ipcRenderer.on('files:changed', listener)
    return () => ipcRenderer.off('files:changed', listener)
  },

  /** 终端命令结果（每台学生机一条） */
  onCommandResult: (callback: (result: CommandResultPayload) => void): (() => void) => {
    const listener = (_event: unknown, result: CommandResultPayload): void => callback(result)
    ipcRenderer.on('cmd:result', listener)
    return () => ipcRenderer.off('cmd:result', listener)
  },

  onDevicesChanged: (callback: (devices: StudentDevice[]) => void): (() => void) => {
    const listener = (_event: unknown, devices: StudentDevice[]): void => callback(devices)
    ipcRenderer.on('devices:changed', listener)
    return () => ipcRenderer.off('devices:changed', listener)
  },

  /**
   * 监考帧。
   *
   * 主进程把 50ms 内的帧合并成一个数组推送（全班 60 台时每帧单独 IPC 会到
   * 120 次/秒，光序列化就吃掉不少 CPU），这里拆开逐帧回调，上层无感知。
   */
  onMonitorFrame: (callback: (frame: MonitorFramePayload) => void): (() => void) => {
    const listener = (_event: unknown, frames: MonitorFramePayload[]): void => {
      for (const frame of frames) callback(frame)
    }
    ipcRenderer.on('monitor:frame', listener)
    return () => ipcRenderer.off('monitor:frame', listener)
  },

  onStateChanged: (callback: (state: TeacherStateSnapshot) => void): (() => void) => {
    const listener = (_event: unknown, state: TeacherStateSnapshot): void => callback(state)
    ipcRenderer.on('broadcast:state', listener)
    return () => ipcRenderer.off('broadcast:state', listener)
  },

  onBroadcastFrame: (
    callback: (frame: { jpeg: Uint8Array; width: number; height: number }) => void,
  ): (() => void) => {
    const listener = (
      _event: unknown,
      frame: { jpeg: Uint8Array; width: number; height: number },
    ): void => callback(frame)
    ipcRenderer.on('broadcast:frame', listener)
    return () => ipcRenderer.off('broadcast:frame', listener)
  },
}

export type LanClassTeacherApi = typeof api

contextBridge.exposeInMainWorld('lanclass', api)

export type { QualityProfile }
