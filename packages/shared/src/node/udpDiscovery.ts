import { EventEmitter } from 'node:events'
import { createSocket, type Socket } from 'node:dgram'
import { DISCOVERY_INTERVAL_MS, PORTS } from '../constants'
import { decodeDiscovery, encodeDiscovery, type DiscoveryPacket } from '../protocol/discovery'
import { listIPv4Interfaces } from './netInterfaces'

/**
 * UDP 广播发现服务：监听同网段的发现包。
 *
 * 事件：
 *   - `packet` (packet: DiscoveryPacket)
 *   - `error`  (err: Error)
 */
export class DiscoveryServer extends EventEmitter {
  private socket: Socket | null = null

  constructor(private readonly port: number = PORTS.DISCOVERY) {
    super()
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = createSocket({ type: 'udp4', reuseAddr: true })
      let settled = false

      socket.on('message', (msg, rinfo) => {
        const packet = decodeDiscovery(msg)
        if (!packet) return
        // 以 UDP 实际来源地址为准，避免回环或代理导致 ip 字段失真
        packet.ip = rinfo.address
        this.emit('packet', packet)
      })

      socket.on('error', (err: Error) => {
        // 必须先 reject 再广播事件：EventEmitter 在没有 'error' 监听器时
        // 会直接抛异常，那样 Promise 会永远挂起，调用方的 await 永远不返回。
        if (!settled) {
          settled = true
          reject(err)
        }
        if (this.listenerCount('error') > 0) {
          this.emit('error', err)
        }
      })

      socket.bind(this.port, () => {
        try {
          socket.setBroadcast(true)
        } catch {
          // 某些系统不支持广播，不影响已绑定监听
        }
        this.socket = socket
        if (!settled) {
          settled = true
          resolve()
        }
      })
    })
  }

  close(): void {
    this.socket?.close()
    this.socket = null
  }
}

/**
 * UDP 广播发送器：周期性广播自身信息，供对端发现。
 */
export class DiscoveryBroadcaster {
  private socket: Socket | null = null
  private timer: NodeJS.Timeout | null = null
  private payload: Uint8Array | null = null
  private current: DiscoveryPacket
  private readonly intervalMs: number
  private readonly port: number

  constructor(packet: DiscoveryPacket, intervalMs: number = DISCOVERY_INTERVAL_MS, port: number = PORTS.DISCOVERY) {
    this.current = packet
    this.intervalMs = intervalMs
    this.port = port
  }

  start(): void {
    if (this.timer) return
    this.socket = createSocket({ type: 'udp4', reuseAddr: true })
    this.socket.unref()
    this.socket.on('error', () => {
      // 广播失败不致命，下个周期重试
    })
    this.broadcast()
    this.timer = setInterval(() => this.broadcast(), this.intervalMs)
    this.timer.unref()
  }

  /** 更新广播内容（如学号/座位变化）并立即发送一次 */
  update(packet: DiscoveryPacket): void {
    this.current = packet
    this.broadcast()
  }

  broadcast(): void {
    const socket = this.socket
    if (!socket) return
    this.payload = encodeDiscovery(this.current)

    // 广播目标集合：
    //   - 255.255.255.255  全局广播（多数系统只从默认网卡发出）
    //   - 各网卡的定向广播  …… 教师机有多块网卡（有线 + 无线 + 虚拟网卡）时，
    //                        只发全局广播会漏掉非默认网卡所在的网段
    //   - 127.0.0.1        方便单机联调
    const targets = new Set<string>(['255.255.255.255', '127.0.0.1'])
    for (const iface of listIPv4Interfaces()) {
      if (iface.broadcast) targets.add(iface.broadcast)
    }

    for (const target of targets) {
      try {
        socket.send(this.payload, this.port, target)
      } catch {
        // 某些网卡不允许定向广播，忽略即可
      }
    }
  }

  close(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.socket?.close()
    this.socket = null
  }
}
