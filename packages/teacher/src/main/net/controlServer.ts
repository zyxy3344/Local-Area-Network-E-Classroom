import { EventEmitter } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { hostname } from 'node:os'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  PROTOCOL_VERSION,
  TEACHER_BEACON_PATH,
  createEnvelope,
  encodeEnvelope,
  parseEnvelope,
  type DeviceIdentity,
  type MessageMap,
  type MessageType,
} from '@lanclass/shared'

export interface ControlPeer {
  /** 连接级临时 ID，握手成功后绑定为设备 ID */
  connId: string
  /** 握手成功后为设备 ID */
  deviceId: string | null
  identity: DeviceIdentity | null
  socket: WebSocket
  alive: boolean
}

export type HttpHandler = (req: IncomingMessage, res: ServerResponse) => boolean

/**
 * 控制通道服务端（教师端）。
 *
 * 职责：
 *   - 接受所有学生机 WebSocket 连接
 *   - 心跳保活与掉线检测
 *   - 把消息派发给上层处理
 *   - 提供按设备 ID 定向发送的能力
 *   - 在同一端口上用普通 HTTP 暴露 `/lanclass/whoami`，
 *     供学生端在 UDP 广播不可用时扫描网段认出教师机
 *   - 把其它 HTTP 路径转给上层（文件分发 / 作业上传）
 *
 * 事件：
 *   - `message` (peer: ControlPeer, env: Envelope)
 *   - `hello`   (peer: ControlPeer, env: Envelope)
 *   - `close`   (peer: ControlPeer)
 */
export class ControlServer extends EventEmitter {
  private wss: WebSocketServer | null = null
  private httpServer: Server | null = null
  private port = 0
  private beacon = { name: '', version: '' }
  private httpHandler: HttpHandler | null = null
  private readonly peers = new Map<string, ControlPeer>()
  private readonly byDeviceId = new Map<string, ControlPeer>()
  private heartbeatTimer: NodeJS.Timeout | null = null
  private connSeq = 0

  constructor(private readonly heartbeatMs = 5000) {
    super()
  }

  /** 身份信息：学生端扫描到本机时能看到的展示名与版本 */
  setBeacon(beacon: { name: string; version: string }): void {
    this.beacon = beacon
  }

  /**
   * 挂载额外的 HTTP 路由（文件下载 / 作业上传）。
   *
   * 返回 true 表示已经处理完这次请求；false 则继续走 whoami / 404。
   */
  setHttpHandler(handler: HttpHandler): void {
    this.httpHandler = handler
  }

  async start(port: number, host = '0.0.0.0'): Promise<void> {
    this.port = port

    // 普通 HTTP 与 WebSocket 共用一个端口：
    // 学生端扫描网段时只需发一个 GET 就能确认是不是教师机。
    const httpServer = createServer((req, res) => this.handleHttp(req, res))
    const wss = new WebSocketServer({ server: httpServer })

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err)
      httpServer.once('error', onError)
      httpServer.listen(port, host, () => {
        httpServer.off('error', onError)
        resolve()
      })
    })

    wss.on('connection', (socket) => this.handleConnection(socket))
    wss.on('error', (err) => this.emit('server-error', err))
    this.wss = wss
    this.httpServer = httpServer

    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.heartbeatMs)
    this.heartbeatTimer.unref()
  }

  /** 学生端扫描探针的应答；其它路径先交给上层（文件/作业），再 404 */
  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    if (this.httpHandler?.(req, res)) return

    const url = req.url ?? '/'
    if (url === TEACHER_BEACON_PATH || url.startsWith(`${TEACHER_BEACON_PATH}?`)) {
      const body = JSON.stringify({
        app: 'lanclass',
        role: 'teacher',
        proto: PROTOCOL_VERSION,
        name: this.beacon.name || hostname(),
        hostname: hostname(),
        version: this.beacon.version,
        port: this.port,
      })
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(body)
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('lanclass teacher control channel\n')
  }

  private handleConnection(socket: WebSocket): void {
    const connId = `c${++this.connSeq}`
    const peer: ControlPeer = {
      connId,
      deviceId: null,
      identity: null,
      socket,
      alive: true,
    }
    this.peers.set(connId, peer)

    socket.on('pong', () => {
      peer.alive = true
    })

    socket.on('message', (raw: RawData) => this.handleMessage(peer, raw))

    socket.on('close', () => {
      this.peers.delete(connId)
      if (peer.deviceId) {
        this.byDeviceId.delete(peer.deviceId)
        this.emit('close', peer)
      }
    })

    socket.on('error', () => {
      /* 连接错误由 close 事件统一处理 */
    })
  }

  private handleMessage(peer: ControlPeer, raw: RawData): void {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8')
    const env = parseEnvelope(text)
    if (!env) return
    peer.alive = true

    if (env.t === 'hello') {
      const data = env.data as { identity?: DeviceIdentity }
      const identity = data?.identity
      if (identity && typeof identity.id === 'string') {
        // 同一设备重连时，踢掉旧连接
        const previous = this.byDeviceId.get(identity.id)
        if (previous && previous.connId !== peer.connId) {
          try {
            previous.socket.close(4000, 'replaced by new connection')
          } catch {
            /* ignore */
          }
          this.peers.delete(previous.connId)
        }
        peer.deviceId = identity.id
        peer.identity = identity
        this.byDeviceId.set(identity.id, peer)
        this.emit('hello', peer, env)
      }
    }

    this.emit('message', peer, env)
  }

  private heartbeat(): void {
    for (const peer of this.peers.values()) {
      if (!peer.alive) {
        try {
          peer.socket.terminate()
        } catch {
          /* ignore */
        }
        continue
      }
      peer.alive = false
      try {
        peer.socket.ping()
      } catch {
        /* ignore */
      }
    }
  }

  /** 定向发送 */
  send<T extends MessageType>(deviceId: string, type: T, data: MessageMap[T]): boolean {
    const peer = this.byDeviceId.get(deviceId)
    if (!peer) return false
    return this.sendToPeer(peer, type, data)
  }

  sendToPeer<T extends MessageType>(
    peer: ControlPeer,
    type: T,
    data: MessageMap[T],
  ): boolean {
    if (peer.socket.readyState !== WebSocket.OPEN) return false
    try {
      peer.socket.send(encodeEnvelope(createEnvelope(type, data)))
      return true
    } catch {
      return false
    }
  }

  /** 广播给所有已握手的学生机 */
  broadcast<T extends MessageType>(type: T, data: MessageMap[T]): void {
    for (const peer of this.byDeviceId.values()) {
      this.sendToPeer(peer, type, data)
    }
  }

  getPeer(deviceId: string): ControlPeer | undefined {
    return this.byDeviceId.get(deviceId)
  }

  get connectedCount(): number {
    return this.byDeviceId.size
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const peer of this.peers.values()) {
      try {
        peer.socket.close(1001, 'server shutting down')
      } catch {
        /* ignore */
      }
    }
    this.peers.clear()
    this.byDeviceId.clear()
    this.wss?.close()
    this.wss = null
    this.httpServer?.close()
    this.httpServer = null
  }
}
