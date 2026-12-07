import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { app, shell, type BrowserWindow } from 'electron'
import {
  DISCOVERY_MAGIC,
  FRAME_TYPE,
  PORTS,
  QUALITY_PRESETS,
  type DeviceIdentity,
  type Envelope,
  type FileHubSnapshot,
  type FileStateData,
  type CmdExecData,
  type CmdResultData,
  type LockModeData,
  type MessageMap,
  type MessageType,
  type ScreenInfo,
  type StudentDevice,
} from '@lanclass/shared'
import { DiscoveryBroadcaster, DiscoveryServer, listIPv4Interfaces } from '@lanclass/shared/node'
import { ControlServer, type ControlPeer } from './net/controlServer.js'
import { StreamServer } from './net/streamServer.js'
import { DeviceRegistry } from './devices/deviceRegistry.js'
import { CastManager, type BroadcastOptions } from './cast/castManager.js'
import { MonitorManager } from './monitor/monitorManager.js'
import { getPrimaryScreen, getTeacherIdentity, getTeacherName } from './identity.js'
import { rendererPath, resolvePreloadPath } from './paths.js'
import {
  CastRecorder,
  RECORDING_DIR_NAME,
  type RecordingStatus,
} from './recording/recorder.js'
import {
  ensureRecordingDir,
  listRecordings as listRecordingFiles,
  localTimestamp,
  type RecordingEntry,
} from './recording/library.js'
import { ReplayWindow } from './recording/replayWindow.js'
import { FileHub } from './files/fileHub.js'
import {
  hasUnlockPassword,
  readLockEnabled,
  readUnlockCredential,
  saveUnlockPassword,
  writeLockEnabled,
} from './lock/lockState.js'

export interface MonitorFramePayload {
  deviceId: string
  jpeg: Uint8Array
  width: number
  height: number
  timestamp: number
}

export interface TeacherState {
  teacher: DeviceIdentity
  screen: ScreenInfo
  devices: StudentDevice[]
  broadcastActive: boolean
  broadcastTargets: string[]
  monitoring: string[]
  /** 当前正在被接管的设备（null 表示没有） */
  takeover: string | null
  recording: RecordingStatus
  /** 教师端考试锁定状态（持久化，重启后保持） */
  lockEnabled: boolean
  /** 是否已设置应急解锁密码 */
  unlockPasswordSet: boolean
  /** 文件分发 / 作业收集的当前状态 */
  files: FileHubSnapshot
}

/**
 * WebSocket 底层的 TCP 对端地址（`127.0.0.1` / `192.168.x.x`）。
 *
 * `device-joined` 事件带上它，冒烟测试才能只认本机拉起的学生端；
 * 拿不到时返回空串，调用方按「未知」处理。
 */
function peerRemoteAddress(peer: ControlPeer): string {
  const socket = (peer.socket as unknown as { _socket?: { remoteAddress?: string } })._socket
  return socket?.remoteAddress ?? ''
}

/**
 * 教师端应用编排器。
 *
 * 把控制通道、流通道、设备发现、广播、监考串起来，
 * 并把状态变化统一推送给渲染层。
 */
export class TeacherApp extends EventEmitter {
  private readonly control = new ControlServer()
  private readonly stream = new StreamServer()
  private readonly discovery = new DiscoveryServer()
  private readonly registry = new DeviceRegistry()
  private broadcaster: DiscoveryBroadcaster | null = null
  private cast: CastManager | null = null
  private monitor: MonitorManager | null = null
  private window: BrowserWindow | null = null
  /** 已收到过监考画面的设备，用于只打印一次日志 */
  private readonly monitorLogged = new Set<string>()
  /** 每台设备最近一帧监考画面，供「截图」立刻落盘 */
  private readonly latestFrames = new Map<string, MonitorFramePayload>()
  /**
   * 待推送到渲染层的监考帧（每台只保留最新一帧）。
   *
   * 全班监看时 60 台 × 2~3fps = 120~180 帧/秒，逐帧 `webContents.send`
   * 光是结构化克隆就很贵；这里攒 50ms 合并发一次，渲染层拿到的是数组。
   */
  private readonly pendingMonitorFrames = new Map<string, MonitorFramePayload>()
  private monitorFlushTimer: NodeJS.Timeout | null = null
  /** 10 秒统计窗口：监考帧率与平均帧体积，现场调档位就看这一行 */
  private monitorStatsStart = 0
  private monitorStatsFrames = 0
  private monitorStatsBytes = 0
  private monitorStatsDevices = new Set<string>()
  private recorder: CastRecorder | null = null
  private replay: ReplayWindow | null = null
  private monitorFrames = 0
  /** 考试锁定状态：与 lock.json 同步，重启后保持 */
  private lockEnabled = false
  /** 当前被接管的设备（同一时刻只允许一台），重连时补发 control.takeover */
  private takeoverDeviceId: string | null = null
  /** 文件分发与作业收集：走 7001 上的普通 HTTP，控制通道只传元数据 */
  private readonly files = new FileHub(() => this.push('files:changed', this.files.getSnapshot()))

  /** 录像与截图都放在本机，属于教师机的临时资料 */
  private get recordingsDir(): string {
    return join(app.getPath('temp'), RECORDING_DIR_NAME)
  }

  async start(): Promise<void> {
    // 恢复上次的考试锁定状态：否则教师端重启后学生机 hello 会把正在考试的机器解锁
    this.lockEnabled = readLockEnabled()
    if (this.lockEnabled) console.log('[lock] 已恢复上次的考试锁定状态')

    // 学生端扫描网段时会读到这里的名字与版本
    this.control.setBeacon({ name: getTeacherName(), version: app.getVersion() })
    // 文件下载 / 作业上传复用 7001：与 whoami 同端口，学生端不用额外配置
    this.control.setHttpHandler((req, res) => this.files.handleHttp(req, res))
    await this.control.start(PORTS.CONTROL)
    await this.stream.start(PORTS.STREAM)

    const ifaces = listIPv4Interfaces()
    console.log(
      `[teacher] 控制通道监听 0.0.0.0:${PORTS.CONTROL}，本机地址: ${
        ifaces.map((i) => `${i.address}(${i.name})`).join(', ') || '无可用网卡'
      }`,
    )

    try {
      await this.discovery.start()
    } catch (err) {
      // UDP 发现失败不影响主流程，教师仍可用手动方式连接学生机
      console.warn('[discovery] UDP 发现端口占用或不可用:', err)
    }

    this.cast = new CastManager(this.stream, this.control, (frame) => {
      this.recorder?.push(frame.jpeg, frame.width, frame.height)
      this.push('broadcast:frame', frame)
    })
    this.monitor = new MonitorManager(this.control)

    this.control.on('hello', (peer: ControlPeer, env: Envelope) => this.handleHello(peer, env))
    this.control.on('message', (peer: ControlPeer, env: Envelope) => this.handleMessage(peer, env))
    this.control.on('close', (peer: ControlPeer) => this.handleClose(peer))
    this.control.on('server-error', (err: Error) => console.error('[control] 服务错误:', err))

    this.stream.on('frame', (deviceId: string, frame: { header: { type: number; width: number; height: number }; payload: Uint8Array }) => {
      this.handleStreamFrame(deviceId, frame)
    })
    this.stream.on('peer-lost', (deviceId: string) => {
      this.registry.markOffline(deviceId)
      this.latestFrames.delete(deviceId)
    })

    this.registry.on('change', (devices: StudentDevice[]) => {
      this.push('devices:changed', devices)
    })
    this.registry.startSweeper()

    this.broadcaster = new DiscoveryBroadcaster({
      magic: DISCOVERY_MAGIC,
      ...getTeacherIdentity(),
      port: PORTS.CONTROL,
      screen: getPrimaryScreen(),
      ts: Date.now(),
    })
    this.broadcaster.start()
  }

  attachWindow(window: BrowserWindow | null): void {
    this.window = window
  }

  private push(channel: string, payload: unknown): void {
    if (!this.window || this.window.isDestroyed()) return
    this.window.webContents.send(channel, payload)
  }

  /* ---------------------------------------------------------------- */
  /* 控制通道消息处理                                                  */
  /* ---------------------------------------------------------------- */

  private handleHello(peer: ControlPeer, env: Envelope): void {
    const data = env.data as {
      identity?: DeviceIdentity
      screen?: ScreenInfo
      studentNo?: string
      seat?: string
      group?: string
    }
    const identity = data.identity
    if (!identity?.id) return

    const device: StudentDevice = {
      id: identity.id,
      name: identity.name || identity.hostname || identity.id,
      hostname: identity.hostname ?? '',
      role: 'student',
      ip: identity.ip ?? '',
      os: identity.os ?? '',
      version: identity.version ?? '',
      status: 'online',
      screen: data.screen ?? { width: 1280, height: 720, scaleFactor: 1 },
      studentNo: data.studentNo,
      seat: data.seat,
      group: data.group,
      locked: false,
      lastSeen: Date.now(),
    }
    this.registry.upsert(device)
    console.log(`[device] 学生机接入: ${device.name} (${device.ip}) id=${device.id}`)
    // 第二个参数是 TCP 对端地址。冒烟测试靠它把「本机拉起的学生端」和机房里
    // 正在自动重连的真实学生机分开——后者一上线就会把测试节奏打乱。
    this.emit('device-joined', device, peerRemoteAddress(peer))

    this.control.sendToPeer(peer, 'welcome', {
      identity: getTeacherIdentity(),
      screen: getPrimaryScreen(),
      serverTime: Date.now(),
    })

    // 锁定状态必须由教师端主动同步：学生机重启、从保护锁恢复、或教师端重启后
    // 重连，都靠这一条确定「现在到底锁没锁」。收到它之前学生端保持 fail-closed。
    this.control.sendToPeer(peer, 'lock.mode', this.lockModeData())

    // 广播进行中又连上来的机器（重连、晚开机）需要补一条 cast.start，
    // 否则它会收到画面数据却没有遮罩窗口，看起来就是「广播没反应」。
    this.cast?.notifyLateJoiner(device.id)

    // 正在被「查看 / 接管」的机器掉线重连：沿用原采集参数继续回传
    this.monitor?.resend(device.id)

    // 接管中的机器重启/重连：补发接管状态，否则遮罩会重新盖上来挡住注入的键鼠
    if (this.takeoverDeviceId === device.id) {
      this.control.sendToPeer(peer, 'control.takeover', { enabled: true })
    }

    // 文件分发 / 作业收集进行中：重连的机器补发同一条元数据
    const share = this.files.getSnapshot().share
    const pendingOffer = this.files.activeBatch?.offer
    if (share && pendingOffer && share.targets.includes(device.id) && !share.done.includes(device.id)) {
      this.control.sendToPeer(peer, 'file.offer', pendingOffer)
    }
    const homework = this.files.activeHomework
    if (homework && homework.session.targets.includes(device.id)) {
      this.control.sendToPeer(peer, 'homework.collect', homework.offer)
    }
  }

  /** 当前要下发给学生端的锁定状态（带解锁凭据） */
  private lockModeData(): LockModeData {
    // 凭据与锁定状态解耦下发：断联保护锁可能在教师从未开过考试模式时触发，
    // 学生机必须提前拿到密码凭据，否则那台机器只能重装。
    const unlock = readUnlockCredential()
    return unlock ? { enabled: this.lockEnabled, unlock } : { enabled: this.lockEnabled }
  }

  private handleMessage(peer: ControlPeer, env: Envelope): void {
    if (peer.deviceId) this.registry.touch(peer.deviceId)

    switch (env.t) {
      case 'ping':
        this.control.sendToPeer(peer, 'pong', null)
        break
      case 'pong':
        break
      case 'lock.state': {
        const data = env.data as { enabled: boolean; guard?: boolean }
        if (peer.deviceId) {
          // 断联保护锁也算锁定：设备列表里要能看出这台机器现在不能操作
          const locked = data.enabled === true || data.guard === true
          this.registry.patch(peer.deviceId, {
            locked,
            status: locked ? 'locked' : 'online',
          })
        }
        break
      }
      case 'bye':
        if (peer.deviceId) this.registry.markOffline(peer.deviceId)
        break
      case 'cmd.result': {
        const data = env.data as CmdResultData
        const snippet = (data.output ?? data.error ?? '').replace(/\s+/g, ' ').slice(0, 160)
        console.log(
          `[cmd] 命令结果: device=${peer.deviceId ?? '?'} ok=${data.ok} exit=${data.exitCode ?? 'null'} ${data.durationMs}ms ${snippet}`,
        )
        this.push('cmd:result', { deviceId: peer.deviceId, ...data })
        break
      }
      case 'file.state':
        if (peer.deviceId) this.files.markShareState(peer.deviceId, env.data as FileStateData)
        break
      default:
        break
    }
  }

  private handleClose(peer: ControlPeer): void {
    if (peer.deviceId) {
      console.log(`[device] 学生机断开: ${peer.deviceId}`)
      this.registry.markOffline(peer.deviceId)
      // 不删监看记录：掉线的机器重新上线后 handleHello 会按原参数补发
      this.latestFrames.delete(peer.deviceId)
    }
  }

  private handleStreamFrame(
    deviceId: string,
    frame: { header: { type: number; width: number; height: number }; payload: Uint8Array },
  ): void {
    if (frame.header.type !== FRAME_TYPE.JPEG) return
    this.monitorFrames += 1
    if (!this.monitorLogged.has(deviceId)) {
      this.monitorLogged.add(deviceId)
      console.log(
        `[stream] 收到学生机监考画面: device=${deviceId} ${frame.header.width}x${frame.header.height} ${frame.payload.length} 字节`,
      )
    }
    const payload: MonitorFramePayload = {
      deviceId,
      jpeg: frame.payload,
      width: frame.header.width,
      height: frame.header.height,
      timestamp: Date.now(),
    }
    this.latestFrames.set(deviceId, payload)
    this.queueMonitorFrame(payload)
  }

  /** 把帧放进 50ms 合并窗口：每台只保留最新一帧，避免积压 */
  private queueMonitorFrame(payload: MonitorFramePayload): void {
    this.pendingMonitorFrames.set(payload.deviceId, payload)
    this.trackMonitorStats(payload)
    if (this.monitorFlushTimer) return
    this.monitorFlushTimer = setTimeout(() => {
      this.monitorFlushTimer = null
      if (this.pendingMonitorFrames.size === 0) return
      const batch = [...this.pendingMonitorFrames.values()]
      this.pendingMonitorFrames.clear()
      this.push('monitor:frame', batch)
    }, 50)
  }

  /**
   * 每 10 秒打一行监考汇总。
   *
   * 现场「全班监看卡不卡」只能靠这行判断：帧率低于设定值说明学生机编码跟不上，
   * 平均帧体积异常大说明画质/分辨率没按档位生效。
   */
  private trackMonitorStats(payload: MonitorFramePayload): void {
    const now = Date.now()
    if (this.monitorStatsStart === 0) this.monitorStatsStart = now
    this.monitorStatsFrames += 1
    this.monitorStatsBytes += payload.jpeg.length
    this.monitorStatsDevices.add(payload.deviceId)
    const elapsed = now - this.monitorStatsStart
    if (elapsed < 10_000) return
    const fps = (this.monitorStatsFrames / elapsed) * 1000
    const average = Math.round(this.monitorStatsBytes / this.monitorStatsFrames / 1024)
    console.log(
      `[monitor] 监考帧 ${fps.toFixed(1)} fps · ${this.monitorStatsDevices.size} 台 · 平均 ${average} KB/帧`,
    )
    this.monitorStatsStart = now
    this.monitorStatsFrames = 0
    this.monitorStatsBytes = 0
    this.monitorStatsDevices.clear()
  }

  /* ---------------------------------------------------------------- */
  /* 对外操作接口                                                      */
  /* ---------------------------------------------------------------- */

  getState(): TeacherState {
    return {
      teacher: getTeacherIdentity(),
      screen: getPrimaryScreen(),
      devices: this.registry.list(),
      broadcastActive: this.cast?.isActive ?? false,
      broadcastTargets: this.cast?.getTargetIds() ?? [],
      monitoring: this.monitor?.activeDeviceIds ?? [],
      takeover: this.takeoverDeviceId,
      recording: this.recordingStatus(),
      lockEnabled: this.lockEnabled,
      unlockPasswordSet: hasUnlockPassword(),
      files: this.files.getSnapshot(),
    }
  }

  async listSources(): Promise<{ id: string; name: string }[]> {
    return (await this.cast?.listSources()) ?? []
  }

  startBroadcast(options: BroadcastOptions): void {
    this.cast?.start(options)
    console.log(
      `[broadcast] 开始广播: 画质=${options.profile.width}x${options.profile.height}@${options.profile.fps} 目标=${options.targets.length || '全部'}`,
    )
    this.push('broadcast:state', this.getState())
  }

  stopBroadcast(): void {
    // 录制挂在广播帧上，广播停了录制必须一起收尾，否则会留下 0 帧的空文件
    this.recorder?.stop('manual')
    this.cast?.stop()
    this.push('broadcast:state', this.getState())
  }

  requestMonitor(
    deviceId: string,
    preset: keyof typeof QUALITY_PRESETS = 'detail',
    cursor: 'always' | 'never' = 'always',
  ): void {
    this.monitor?.request(deviceId, preset, cursor)
    this.push('broadcast:state', this.getState())
  }

  stopMonitor(deviceId: string): void {
    this.monitor?.stop(deviceId)
    // 停止监看等价于交还控制权
    if (this.takeoverDeviceId === deviceId) this.setTakeover(deviceId, false)
    this.push('broadcast:state', this.getState())
  }

  /**
   * 接管 / 交还某台学生机的键鼠。
   *
   * 教师端记住当前接管的是哪台：学生机掉线重连后要补发一次 `control.takeover`，
   * 否则它重启后遮罩会重新盖上来，教师这边的点击全落在遮罩上，看起来就是「接管没反应」。
   */
  setTakeover(deviceId: string, enabled: boolean): void {
    if (enabled) {
      const previous = this.takeoverDeviceId
      if (previous && previous !== deviceId) {
        this.sendToStudent(previous, 'control.takeover', { enabled: false })
      }
      this.takeoverDeviceId = deviceId
      this.sendToStudent(deviceId, 'control.takeover', { enabled: true })
      return
    }
    if (this.takeoverDeviceId === deviceId) this.takeoverDeviceId = null
    this.sendToStudent(deviceId, 'control.takeover', { enabled: false })
  }

  /* ---------------------------------------------------------------- */
  /* 文件分发 / 作业收集（M4）                                          */
  /* ---------------------------------------------------------------- */

  getFilesSnapshot(): FileHubSnapshot {
    return this.files.getSnapshot()
  }

  /** 目标为空表示所有在线学生机 */
  private resolveTargets(targets: string[]): string[] {
    const online = this.registry
      .list()
      .filter((device) => device.status !== 'offline')
      .map((device) => device.id)
    if (targets.length === 0) return online
    return targets.filter((id) => online.includes(id))
  }

  /**
   * 把本机文件分发给学生机。
   *
   * 只负责登记文件并下发元数据；真正的字节走 7001 的 HTTP 下载，
   * 学生机接收完毕后再回一条 `file.state`。
   */
  shareFiles(
    paths: string[],
    title: string,
    targets: string[],
  ): { ok: boolean; reason?: string; sent: number } {
    const dest = this.resolveTargets(targets)
    if (dest.length === 0) return { ok: false, reason: '没有在线学生机', sent: 0 }
    try {
      const offer = this.files.createShare(paths, title, dest)
      for (const deviceId of dest) this.control.send(deviceId, 'file.offer', offer)
      console.log(
        `[files] 分发 ${offer.files.length} 个文件 / ${offer.totalBytes} 字节 -> ${dest.length} 台学生机`,
      )
      this.push('broadcast:state', this.getState())
      return { ok: true, sent: dest.length }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err), sent: 0 }
    }
  }

  /** 开始收集作业，并通知目标学生机 */
  startHomework(
    title: string,
    targets: string[],
  ): { ok: boolean; reason?: string; sent: number } {
    const dest = this.resolveTargets(targets)
    if (dest.length === 0) return { ok: false, reason: '没有在线学生机', sent: 0 }
    try {
      // 换作业时先通知上一轮的目标，避免没被选中的学生端留着过期入口
      const previous = this.files.getSnapshot().collection
      if (previous?.active) {
        for (const deviceId of previous.targets) {
          this.control.send(deviceId, 'homework.stop', { sessionId: previous.sessionId })
        }
      }
      const { session, offer } = this.files.startCollection(title, dest)
      for (const deviceId of dest) this.control.send(deviceId, 'homework.collect', offer)
      console.log(`[files] 开始收集作业「${session.title}」-> ${dest.length} 台学生机，保存到 ${session.dir}`)
      this.push('broadcast:state', this.getState())
      return { ok: true, sent: dest.length }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err), sent: 0 }
    }
  }

  /** 结束收集：通知学生端收起提交入口，之后的上传会被拒绝 */
  stopHomework(): FileHubSnapshot {
    const session = this.files.stopCollection()
    if (session?.active === false && session.targets.length > 0) {
      for (const deviceId of session.targets) {
        this.control.send(deviceId, 'homework.stop', { sessionId: session.sessionId })
      }
      console.log(`[files] 结束收集作业「${session.title}」`)
    }
    this.push('broadcast:state', this.getState())
    return this.files.getSnapshot()
  }

  /** 在资源管理器中打开作业保存目录 */
  revealHomework(dir: string): { ok: boolean; reason?: string } {
    if (!dir) return { ok: false, reason: '还没有作业目录' }
    void shell.openPath(dir)
    return { ok: true }
  }

  /* ---------------------------------------------------------------- */
  /* 终端管理（M5）                                                    */
  /* ---------------------------------------------------------------- */

  /**
   * 向目标学生机下发一条 PowerShell 命令。
   *
   * 命令在学生账户权限下执行、不提权；结果通过 `cmd.result` 异步回来，
   * 因此这里只返回「发给了几台」，界面按 requestId 收集每台的结果。
   */
  execCommand(
    targets: string[],
    command: string,
    timeoutMs?: number,
  ): { ok: boolean; reason?: string; sent: number; requestId?: string } {
    const script = command.trim()
    if (!script) return { ok: false, reason: '命令不能为空', sent: 0 }
    if (script.length > 2000) return { ok: false, reason: '命令过长（最多 2000 字符）', sent: 0 }

    const dest = this.resolveTargets(targets)
    if (dest.length === 0) return { ok: false, reason: '没有在线学生机', sent: 0 }

    const ms = Math.min(60_000, Math.max(1_000, Math.round(timeoutMs ?? 15_000)))
    const requestId = randomBytes(6).toString('hex')
    const data: CmdExecData = { requestId, command: script, timeoutMs: ms }
    for (const deviceId of dest) this.control.send(deviceId, 'cmd.exec', data)
    console.log(
      `[cmd] 下发命令到 ${dest.length} 台学生机（超时 ${ms}ms）: ${script.replace(/\s+/g, ' ').slice(0, 120)}`,
    )
    return { ok: true, sent: dest.length, requestId }
  }

  /* ---------------------------------------------------------------- */
  /* 考试锁定 / 应急解锁                                               */
  /* ---------------------------------------------------------------- */

  get isLockEnabled(): boolean {
    return this.lockEnabled
  }

  /**
   * 开启/解除考试锁定。
   *
   * 状态写盘并广播给所有在线学生机；离线学生机下次 hello 时会拿到同一份状态，
   * 因此不会出现「教师端显示没锁、学生机还锁着」。
   */
  setLockEnabled(enabled: boolean): void {
    if (this.lockEnabled === enabled) {
      this.push('broadcast:state', this.getState())
      return
    }
    this.lockEnabled = enabled
    writeLockEnabled(enabled)
    this.control.broadcast('lock.mode', this.lockModeData())
    console.log(`[lock] 教师端${enabled ? '开启' : '解除'}考试锁定`)
    this.push('broadcast:state', this.getState())
  }

  /** 设置应急解锁密码：只派生并保存 PBKDF2 凭据，不存明文 */
  setUnlockPassword(password: string): { ok: boolean; reason?: string } {
    const trimmed = password.trim()
    if (trimmed.length < 4) return { ok: false, reason: '解锁密码至少 4 位' }
    if (trimmed.length > 64) return { ok: false, reason: '解锁密码最长 64 位' }
    saveUnlockPassword(trimmed)
    console.log('[lock] 已更新应急解锁密码')
    // 立刻把新凭据下发一次（无论是否正在锁定），学生机才能拿它做 --unlock
    this.control.broadcast('lock.mode', this.lockModeData())
    this.push('broadcast:state', this.getState())
    return { ok: true }
  }

  /* ---------------------------------------------------------------- */
  /* 录制 / 回放 / 截图                                                */
  /* ---------------------------------------------------------------- */

  recordingStatus(): RecordingStatus {
    return (
      this.recorder?.status ?? {
        active: false,
        file: null,
        frames: 0,
        bytes: 0,
        durationMs: 0,
      }
    )
  }

  /**
   * 开始录制屏幕广播。
   *
   * 录制复用的是广播已经编码好的 JPEG 帧，所以必须先有广播，
   * 否则永远等不到帧、只会生成一个空文件。
   */
  startRecording(): RecordingStatus {
    if (!this.cast?.isActive) return this.recordingStatus()
    if (!this.recorder) {
      this.recorder = new CastRecorder(this.recordingsDir, (result) => {
        // 触顶自动停止时也要把结果和状态推回界面
        this.push('recording:result', result)
        this.push('broadcast:state', this.getState())
      })
    }
    const screen = getPrimaryScreen()
    this.recorder.start(screen.width, screen.height)
    this.push('broadcast:state', this.getState())
    return this.recorder.status
  }

  stopRecording(): RecordingStatus {
    this.recorder?.stop('manual')
    this.push('broadcast:state', this.getState())
    return this.recordingStatus()
  }

  /** 列出本机录像（按时间倒序） */
  listRecordings(): RecordingEntry[] {
    ensureRecordingDir(this.recordingsDir)
    return listRecordingFiles(this.recordingsDir)
  }

  /** 打开录像回放窗口，返回是否成功 */
  openRecording(file: string): { ok: boolean; reason?: string } {
    if (!this.replay) {
      this.replay = new ReplayWindow(resolvePreloadPath(), rendererPath('replay.html'))
    }
    const title = file.split(/[\\/]/).pop() ?? '录像'
    return this.replay.open(file, title)
      ? { ok: true }
      : { ok: false, reason: '录像文件无法读取或其中没有画面' }
  }

  /**
   * 在资源管理器中定位某个录像文件（录像库里的「定位文件」）。
   *
   * 录像默认在系统临时目录里，用户很可能从没打开过那个文件夹；
   * 直接 `showItemInFolder` 在文件已被清理/移动时什么都不发生，
   * 点按钮像没反应一样，所以这里先校验再给出明确原因。
   */
  revealRecording(file: string): { ok: boolean; reason?: string } {
    if (!file) return { ok: false, reason: '无效的录像路径' }
    const dir = this.recordingsDir
    const target = resolve(file)
    // 只允许定位录像目录里的文件：渲染层传什么路径都不会把资源管理器带到别处
    const inside = relative(dir, target)
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
      return { ok: false, reason: '不是录像目录里的文件' }
    }
    if (!existsSync(target)) {
      return { ok: false, reason: '文件已不存在（可能已被清理），刷新录像库看看' }
    }
    shell.showItemInFolder(target)
    return { ok: true }
  }

  /** 回放窗口：播放 / 暂停 */
  toggleReplay(): void {
    this.replay?.toggle()
  }

  /** 回放窗口：跳转到指定毫秒 */
  seekReplay(ms: number): void {
    this.replay?.seek(ms)
  }

  /** 回放窗口渲染层就绪 */
  replayReady(): void {
    this.replay?.handleReady()
  }

  /**
   * 把某台学生机的当前画面存成 JPG。
   *
   * 存到「图片\局域网电子教室\截图」，文件名带学号与时间，
   * 批量截图后直接在资源管理器里能按学号排序。
   */
  saveScreenshot(deviceId: string): { ok: boolean; path?: string; reason?: string } {
    const frame = this.latestFrames.get(deviceId)
    if (!frame) return { ok: false, reason: '还没有该机画面，请先点「查看」' }
    const device = this.registry.list().find((item) => item.id === deviceId)
    const label = device?.studentNo || device?.name || deviceId
    const safeLabel = label.replace(/[\\/:*?"<>|]/g, '_')
    const dir = join(app.getPath('pictures'), '局域网电子教室', '截图')
    try {
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `${safeLabel}-${localTimestamp()}.jpg`)
      writeFileSync(file, frame.jpeg)
      console.log(`[screenshot] 已保存学生机截图: ${file}`)
      return { ok: true, path: file }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[screenshot] 保存失败:', message)
      return { ok: false, reason: message }
    }
  }

  /** 向指定学生机下发控制消息 */
  sendToStudent<T extends MessageType>(
    deviceId: string,
    type: T,
    data: unknown,
  ): boolean {
    return this.control.send(deviceId, type, data as MessageMap[T])
  }

  /** 广播给所有学生机 */
  broadcastToStudents<T extends MessageType>(type: T, data: unknown): void {
    this.control.broadcast(type, data as MessageMap[T])
  }

  /**
   * 正常退出前的收尾。
   *
   * 老师下课关掉教师端时，如果学生机还锁着，会一直锁到下次开机。这里先把
   * 锁定状态改成关闭并广播出去，再停服务；`done` 在消息有机会发出去后回调。
   */
  shutdown(done: () => void): void {
    if (!this.lockEnabled) {
      this.stop()
      done()
      return
    }
    this.lockEnabled = false
    writeLockEnabled(false)
    this.control.broadcast('lock.mode', { enabled: false })
    console.log('[lock] 教师端正常退出，已通知学生机解除锁定')
    // 等消息真正发出去再关服务：立刻 close 有可能把这一帧丢掉
    setTimeout(() => {
      this.stop()
      done()
    }, 250)
  }

  stop(): void {
    if (this.monitorFlushTimer) {
      clearTimeout(this.monitorFlushTimer)
      this.monitorFlushTimer = null
    }
    this.pendingMonitorFrames.clear()
    this.recorder?.stop('manual')
    this.replay?.close()
    this.monitor?.stopAll()
    this.cast?.dispose()
    this.broadcaster?.close()
    this.discovery.close()
    this.registry.stop()
    this.control.stop()
    this.stream.stop()
  }
}
