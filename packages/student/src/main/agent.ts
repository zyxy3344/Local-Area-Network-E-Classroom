import { EventEmitter } from 'node:events'
import { WebSocket, type RawData } from 'ws'
import {
  createEnvelope,
  encodeEnvelope,
  parseEnvelope,
  RECONNECT_BACKOFF_MS,
  type DeviceIdentity,
  type MessageMap,
  type MessageType,
} from '@lanclass/shared'

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export interface TeacherEndpoint {
  ip: string
  port: number
}

/**
 * 控制通道客户端（学生端）。
 *
 * 负责：连接教师机、心跳保活、指数退避重连、消息收发。
 *
 * 事件：
 *   - `state`   (state: ConnectionState, detail?: string)
 *   - `message` (env: Envelope)
 *   - `open` / `close`
 */
export class ControlClient extends EventEmitter {
  private socket: WebSocket | null = null
  private endpoint: TeacherEndpoint | null = null
  private state: ConnectionState = 'idle'
  private backoffIndex = 0
  private retryTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private manuallyClosed = false

  constructor(private readonly identity: DeviceIdentity) {
    super()
  }

  get currentState(): ConnectionState {
    return this.state
  }

  get teacherEndpoint(): TeacherEndpoint | null {
    return this.endpoint
  }

  setTeacher(endpoint: TeacherEndpoint): void {
    const changed =
      !this.endpoint || this.endpoint.ip !== endpoint.ip || this.endpoint.port !== endpoint.port
    this.endpoint = endpoint
    if (changed && this.state !== 'connected') {
      this.reconnectNow()
    }
  }

  start(): void {
    this.manuallyClosed = false
    if (!this.endpoint) {
      this.setState('idle', '等待发现教师机')
      return
    }
    this.reconnectNow()
  }

  stop(): void {
    this.manuallyClosed = true
    this.clearTimers()
    try {
      this.socket?.close(1000, 'agent stopped')
    } catch {
      /* ignore */
    }
    this.socket = null
    this.setState('idle', '已停止')
  }

  private clearTimers(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private setState(state: ConnectionState, detail?: string): void {
    if (this.state === state) return
    this.state = state
    this.emit('state', state, detail)
  }

  private reconnectNow(): void {
    if (!this.endpoint) return
    this.clearTimers()
    try {
      this.socket?.close()
    } catch {
      /* ignore */
    }
    this.socket = null
    this.backoffIndex = 0
    this.setState('connecting', `正在连接 ${this.endpoint.ip}:${this.endpoint.port}`)
    this.openSocket()
  }

  private openSocket(): void {
    if (!this.endpoint) return
    const { ip, port } = this.endpoint
    const socket = new WebSocket(`ws://${ip}:${port}`)
    this.socket = socket

    socket.on('open', () => {
      this.backoffIndex = 0
      this.setState('connected', `已连接 ${ip}:${port}`)
      this.send('hello', {
        identity: this.identity,
        screen: this.getScreenInfo(),
        studentNo: this.getExtra('studentNo'),
        seat: this.getExtra('seat'),
        group: this.getExtra('group'),
        codec: 'mjpeg',
      })
      this.startHeartbeat()
      this.emit('open')
    })

    socket.on('message', (raw: RawData) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      const env = parseEnvelope(text)
      if (!env) return
      if (env.t === 'ping') {
        this.send('pong', null)
        return
      }
      this.emit('message', env)
    })

    socket.on('close', () => {
      this.stopHeartbeat()
      this.socket = null
      this.emit('close')
      if (this.manuallyClosed) {
        this.setState('idle', '已停止')
        return
      }
      this.scheduleReconnect()
    })

    socket.on('error', (err: Error) => {
      this.setState('error', err.message)
    })
  }

  private scheduleReconnect(): void {
    if (this.manuallyClosed) return
    const delay =
      RECONNECT_BACKOFF_MS[Math.min(this.backoffIndex, RECONNECT_BACKOFF_MS.length - 1)] ??
      5000
    this.backoffIndex += 1
    this.setState('reconnecting', `${Math.round(delay / 1000)} 秒后重连`)
    this.retryTimer = setTimeout(() => this.openSocket(), delay)
    this.retryTimer.unref?.()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => this.send('ping', null), 5000)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  send<T extends MessageType>(type: T, data: MessageMap[T]): boolean {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(encodeEnvelope(createEnvelope(type, data)))
      return true
    } catch {
      return false
    }
  }

  /* 以下两个方法由外部（identity 层）注入，避免循环依赖 */
  private getScreenInfo(): { width: number; height: number; scaleFactor: number } {
    return this.screenProvider?.() ?? { width: 1280, height: 720, scaleFactor: 1 }
  }

  private getExtra(key: 'studentNo' | 'seat' | 'group'): string | undefined {
    return this.extraProvider?.(key)
  }

  screenProvider: (() => { width: number; height: number; scaleFactor: number }) | null = null
  extraProvider: ((key: 'studentNo' | 'seat' | 'group') => string | undefined) | null = null
}
