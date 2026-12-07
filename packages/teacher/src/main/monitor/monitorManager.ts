import { QUALITY_PRESETS, type QualityProfile } from '@lanclass/shared'
import type { ControlServer } from '../net/controlServer.js'

export interface MonitorFrameEvent {
  deviceId: string
  jpeg: Uint8Array
  width: number
  height: number
  timestamp: number
}

/**
 * 监考预览管理（教师端）。
 *
 * 教师端并不直接采集学生画面，而是通过控制通道下达采集指令，
 * 由学生机采集后经流通道回传。这样可以按需调节分辨率与帧率，
 * 避免 30 台机器同时全码率回传挤占带宽。
 */
export class MonitorManager {
  /** 当前每台学生机的采集参数（含是否绘制鼠标指针） */
  private readonly profiles = new Map<string, { profile: QualityProfile; cursor: 'always' | 'never' }>()
  /** 错峰下发：下一个可用的发送时刻（毫秒时间戳） */
  private nextSendAt = 0
  /** 已经排队等待下发的设备（同一台后来的参数覆盖前面的） */
  private readonly queued = new Map<string, NodeJS.Timeout>()

  constructor(private readonly control: ControlServer) {}

  /** 请求某台学生机开始回传画面 */
  request(
    deviceId: string,
    preset: keyof typeof QUALITY_PRESETS = 'detail',
    cursor: 'always' | 'never' = 'always',
  ): void {
    this.requestWithProfile(deviceId, { ...QUALITY_PRESETS[preset] }, cursor)
  }

  /**
   * 使用自定义参数请求。
   *
   * 全班监看会在一瞬间对这几十台机器下达采集指令，如果同时发出，
   * 学生机们会在同一刻集体打开 `getDisplayMedia`，教师机的 CPU 和
   * 采集回传会同时抖一下。这里给每条指令排一个 30ms 的坑位，
   * 单台操作（查看/接管）永远是立即生效，不影响手感。
   */
  requestWithProfile(
    deviceId: string,
    profile: QualityProfile,
    cursor: 'always' | 'never' = 'always',
  ): void {
    this.profiles.set(deviceId, { profile, cursor })
    this.scheduleSend(deviceId)
  }

  /** 学生机重连后补发采集参数，否则「查看 / 接管」会一直停在最后一帧上 */
  resend(deviceId: string): void {
    const entry = this.profiles.get(deviceId)
    if (!entry) return
    // 重连补发是单台行为，但同样走错峰：补发一台不必立刻发
    this.scheduleSend(deviceId)
  }

  private scheduleSend(deviceId: string): void {
    const now = Date.now()
    const slot = Math.max(now, this.nextSendAt)
    const wait = slot - now
    if (wait <= 0) {
      this.cancelQueued(deviceId)
      this.nextSendAt = now + 30
      this.send(deviceId)
      return
    }
    // 同一台在排队时参数又变了：只保留最后一次的定时器
    this.cancelQueued(deviceId)
    this.nextSendAt = slot + 30
    const timer = setTimeout(() => {
      this.queued.delete(deviceId)
      this.send(deviceId)
    }, wait)
    timer.unref?.()
    this.queued.set(deviceId, timer)
  }

  private send(deviceId: string): void {
    const entry = this.profiles.get(deviceId)
    if (!entry) return
    this.control.send(deviceId, 'monitor.request', {
      deviceId,
      profile: entry.profile,
      cursor: entry.cursor,
    })
  }

  private cancelQueued(deviceId: string): void {
    const timer = this.queued.get(deviceId)
    if (!timer) return
    clearTimeout(timer)
    this.queued.delete(deviceId)
  }

  stop(deviceId: string): void {
    // 排队中的采集请求要一起取消，否则会出现「刚停又被拉起来」
    this.cancelQueued(deviceId)
    this.profiles.delete(deviceId)
    this.control.send(deviceId, 'monitor.stop', { deviceId })
  }

  stopAll(): void {
    for (const deviceId of [...this.profiles.keys()]) this.stop(deviceId)
  }

  get activeDeviceIds(): string[] {
    return [...this.profiles.keys()]
  }

  isMonitoring(deviceId: string): boolean {
    return this.profiles.has(deviceId)
  }
}
