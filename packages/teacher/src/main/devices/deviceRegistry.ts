import { EventEmitter } from 'node:events'
import { HEARTBEAT_TIMEOUT_MS, type StudentDevice } from '@lanclass/shared'

/**
 * 学生机设备注册表。
 *
 * 维护在线状态机：学生机握手进入 online，之后靠心跳保活，
 * 超时未收到任何数据判定为 offline。
 *
 * 事件：`change`（注册表内容发生变化）
 */
export class DeviceRegistry extends EventEmitter {
  private readonly devices = new Map<string, StudentDevice>()
  private sweeper: NodeJS.Timeout | null = null

  constructor(private readonly timeoutMs = HEARTBEAT_TIMEOUT_MS) {
    super()
  }

  startSweeper(intervalMs = 3000): void {
    if (this.sweeper) return
    this.sweeper = setInterval(() => this.sweep(), intervalMs)
    this.sweeper.unref()
  }

  private sweep(): void {
    const now = Date.now()
    let changed = false
    for (const device of this.devices.values()) {
      if (device.status !== 'offline' && now - device.lastSeen > this.timeoutMs) {
        device.status = 'offline'
        changed = true
      }
    }
    if (changed) this.emit('change', this.list())
  }

  /** 新增或更新设备；已存在的设备会合并字段 */
  upsert(device: StudentDevice): StudentDevice {
    const existing = this.devices.get(device.id)
    const merged: StudentDevice = existing
      ? { ...existing, ...device, status: device.status }
      : device
    merged.lastSeen = Date.now()
    this.devices.set(device.id, merged)
    this.emit('change', this.list())
    return merged
  }

  /** 标记设备已收到数据 */
  touch(deviceId: string): void {
    const device = this.devices.get(deviceId)
    if (!device) return
    device.lastSeen = Date.now()
    if (device.status === 'offline') {
      device.status = 'online'
      this.emit('change', this.list())
    }
  }

  patch(deviceId: string, patch: Partial<StudentDevice>): StudentDevice | undefined {
    const device = this.devices.get(deviceId)
    if (!device) return undefined
    Object.assign(device, patch)
    this.emit('change', this.list())
    return device
  }

  markOffline(deviceId: string): void {
    const device = this.devices.get(deviceId)
    if (!device || device.status === 'offline') return
    device.status = 'offline'
    this.emit('change', this.list())
  }

  remove(deviceId: string): void {
    if (this.devices.delete(deviceId)) {
      this.emit('change', this.list())
    }
  }

  get(deviceId: string): StudentDevice | undefined {
    return this.devices.get(deviceId)
  }

  list(): StudentDevice[] {
    return [...this.devices.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }

  get onlineCount(): number {
    let count = 0
    for (const device of this.devices.values()) {
      if (device.status !== 'offline') count += 1
    }
    return count
  }

  stop(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = null
    }
    this.devices.clear()
  }
}
