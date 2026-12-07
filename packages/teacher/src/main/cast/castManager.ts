import { FRAME_TYPE, type CastStartData, type QualityProfile } from '@lanclass/shared'
import { ScreenCapture, type ScreenSourceInfo } from '../capture/screenCapture.js'
import type { ControlServer } from '../net/controlServer.js'
import type { StreamServer } from '../net/streamServer.js'

export interface BroadcastOptions {
  sourceId: string | null
  profile: QualityProfile
  /** 目标学生机设备 ID；为空表示广播给所有在线学生机 */
  targets: string[]
}

export interface BroadcastPreviewFrame {
  jpeg: Uint8Array
  width: number
  height: number
  timestamp: number
}

/** 两个目标集合是否等价（用于判断「广播进行中改了目标」） */
function sameTargets(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) if (!b.has(id)) return false
  return true
}

/**
 * 屏幕广播管理器（教师端）。
 *
 * 采集教师屏幕 -> MJPEG 编码 -> 通过流通道推送给目标学生机，
 * 同时把同一帧送到教师端界面做预览。
 *
 * 目标可以只选部分学生机（`targets` 非空），也可以为空表示全部在线。
 * 广播进行中改目标时，会先给全体发一条 `cast.stop`，否则被移出目标的
 * 学生机会一直停在最后一张广播画面上，直到整场广播结束。
 */
export class CastManager {
  private capture: ScreenCapture | null = null
  private readonly targets = new Set<string>()
  private active = false
  /** 本次广播的开始参数，用于给断线重连的学生机补发 `cast.start` */
  private startData: CastStartData | null = null
  /** 采集统计窗口，用来在日志里给出真实帧率（排查「卡顿」时最有用的一行） */
  private statsStart = 0
  private statsFrames = 0
  private statsBytes = 0

  constructor(
    private readonly stream: StreamServer,
    private readonly control: ControlServer,
    private readonly onPreview?: (frame: BroadcastPreviewFrame) => void,
  ) {}

  async listSources(): Promise<ScreenSourceInfo[]> {
    if (!this.capture) {
      this.capture = new ScreenCapture((frame) => this.pushFrame(frame.jpeg, frame.width, frame.height))
    }
    return this.capture.listSources()
  }

  get isActive(): boolean {
    return this.active
  }

  get targetCount(): number {
    return this.targets.size
  }

  getTargetIds(): string[] {
    return [...this.targets]
  }

  start(options: BroadcastOptions): void {
    if (!this.capture) {
      this.capture = new ScreenCapture(
        (frame) => this.pushFrame(frame.jpeg, frame.width, frame.height),
        (err) => console.error('[broadcast] 采集失败:', err.message),
      )
    }
    const nextTargets = new Set(options.targets)
    const previous = new Set(this.targets)
    const restarting = this.active
    const retargeting = restarting && !sameTargets(previous, nextTargets)
    if (retargeting) {
      /**
       * 广播进行中换了目标。
       *
       * 只给新目标发 `cast.start` 是不够的——被移出目标的学生机收不到任何
       * 消息，会一直卡在最后一张广播画面上，只能等整场广播结束才恢复。
       * 所以要把「不再属于目标」的机器单独收掉：
       *   - 之前是全部在线（空集）：没法精确枚举，只能给全体发一次 stop，
       *     随后立刻给新目标发 start，最多闪一下；
       *   - 之前是指定名单：只通知被移出的那几台，留下来的机器画面不中断。
       */
      if (previous.size === 0) {
        this.control.broadcast('cast.stop', { reason: 'broadcast targets changed' })
      } else {
        for (const deviceId of previous) {
          if (nextTargets.has(deviceId)) continue
          this.control.send(deviceId, 'cast.stop', { reason: 'broadcast target removed' })
        }
      }
    }
    this.targets.clear()
    for (const id of nextTargets) this.targets.add(id)
    this.active = true
    // 0 表示「等第一帧到了才开始计时」，否则会把采集启动耗时算进帧率里。
    // 广播进行中被再次 start（换画质/改目标/重复下发）时保留统计窗口，
    // 否则频繁重启会让 5 秒窗口永远凑不满，日志里一条帧率都看不到。
    if (!restarting) {
      this.statsStart = 0
      this.statsFrames = 0
      this.statsBytes = 0
    }
    this.capture.start(options.sourceId, options.profile)

    /**
     * 通知学生机进入接收状态。
     *
     * 这条消息是学生端「显示全屏遮罩」的唯一触发条件——只推画面不发消息，
     * 学生机会收到帧但根本不弹遮罩，看起来就是「广播没反应」。
     */
    this.startData = {
      sourceId: options.sourceId ?? '',
      width: options.profile.width,
      height: options.profile.height,
      fps: options.profile.fps,
      quality: options.profile.quality,
    }
    if (this.targets.size === 0) {
      this.control.broadcast('cast.start', this.startData)
    } else {
      for (const deviceId of this.targets) {
        this.control.send(deviceId, 'cast.start', this.startData)
      }
    }
  }

  /**
   * 广播进行中又连上来的学生机需要补一条 `cast.start`。
   *
   * 学生机断线重连（教师端重启、网络抖动）后会重新握手，但它错过了当初那条
   * 广播开始消息，不补发的话这台机器就一直看不到画面。
   */
  notifyLateJoiner(deviceId: string): void {
    if (!this.active || !this.startData) return
    if (this.targets.size > 0 && !this.targets.has(deviceId)) return
    this.control.send(deviceId, 'cast.start', this.startData)
  }

  stop(): void {
    this.active = false
    this.startData = null
    this.targets.clear()
    this.capture?.stop()
    this.control.broadcast('cast.stop', { reason: 'teacher stopped broadcast' })
  }

  /** 应用退出：连采集用的隐藏窗口一起销毁 */
  dispose(): void {
    this.stop()
    this.capture?.dispose()
    this.capture = null
  }

  private pushFrame(jpeg: Uint8Array, width: number, height: number): void {
    if (!this.active) return
    const header = {
      type: FRAME_TYPE.JPEG,
      flags: 0,
      width,
      height,
      payloadLength: jpeg.length,
    }
    if (this.targets.size === 0) {
      // 未指定目标时广播给全部在线学生机
      this.stream.broadcastFrame(header, jpeg)
    } else {
      for (const deviceId of this.targets) {
        this.stream.sendFrame(deviceId, header, jpeg)
      }
    }
    this.onPreview?.({ jpeg, width, height, timestamp: Date.now() })
    this.trackStats(jpeg.length)
  }

  /** 每 5 秒打一行真实采集帧率，帧率异常时这是第一手证据 */
  private trackStats(bytes: number): void {
    this.statsFrames += 1
    this.statsBytes += bytes
    const now = Date.now()
    if (this.statsStart === 0) this.statsStart = now
    const elapsed = now - this.statsStart
    if (elapsed < 5000) return
    const fps = (this.statsFrames / elapsed) * 1000
    const average = Math.round(this.statsBytes / this.statsFrames / 1024)
    console.log(
      `[broadcast] 实际采集 ${fps.toFixed(1)} fps，平均 ${average} KB/帧（${this.statsFrames} 帧 / ${(elapsed / 1000).toFixed(1)} s）`,
    )
    this.statsStart = now
    this.statsFrames = 0
    this.statsBytes = 0
  }
}
