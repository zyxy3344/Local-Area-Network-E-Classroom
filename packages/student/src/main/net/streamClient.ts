import { EventEmitter } from 'node:events'
import { connect, type Socket } from 'node:net'
import {
  FrameAssembler,
  FRAME_TYPE,
  STREAM_HANDSHAKE_MAGIC,
  encodeFrame,
  encodeStreamHandshake,
  type DecodedFrame,
} from '@lanclass/shared'

export interface TeacherEndpoint {
  ip: string
  port: number
}

/**
 * 视频流通道客户端（学生端）。
 *
 * 连接教师机 7002 端口后：
 *   - 发送握手行自报 deviceId
 *   - 向上行发送监考画面
 *   - 从下行接收教师广播的画面
 */
export class StreamClient extends EventEmitter {
  private socket: Socket | null = null
  private assembler = new FrameAssembler()
  private endpoint: TeacherEndpoint | null = null
  private connecting = false
  private receivedBytes = 0
  private receivedChunks = 0

  constructor(private readonly deviceId: string) {
    super()
    /**
     * EventEmitter 对 `error` 事件有特殊规则：没有监听器时会**直接抛出**，
     * 在 Electron 主进程里就表现为「A JavaScript error occurred in the main process」弹框。
     * 网络断开（ECONNRESET / EPIPE）属于正常现象，这里先挂一个兜底监听器，
     * 具体处理由 index.ts 里的 `stream.on('error')` 负责。
     */
    this.on('error', () => {})
  }

  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed && this.socket.writable
  }

  /** 当前（或正在尝试）连接的目标地址 */
  get target(): TeacherEndpoint | null {
    return this.endpoint
  }

  connect(endpoint: TeacherEndpoint): void {
    const changed =
      !this.endpoint || this.endpoint.ip !== endpoint.ip || this.endpoint.port !== endpoint.port
    this.endpoint = endpoint
    // 同一地址已经在连了就不重复建连接；换了地址则必须拆掉重连
    if (this.connecting && !changed) return
    this.connecting = true
    // 先拆掉旧连接再建新的：否则教师端会看到同一 deviceId 的两个连接，
    // 它关掉旧的那个时本机会收到 RST，变成一个「莫名其妙」的 ECONNRESET。
    this.destroySocket()
    this.openSocket()
  }

  private destroySocket(): void {
    const socket = this.socket
    this.socket = null
    if (!socket) return
    socket.removeAllListeners()
    socket.on('error', () => {})
    try {
      socket.destroy()
    } catch {
      /* ignore */
    }
  }

  private openSocket(): void {
    if (!this.endpoint) return
    const { ip, port } = this.endpoint
    const socket = connect({ host: ip, port })
    this.socket = socket
    this.assembler.reset()
    socket.setNoDelay(true)

    // 所有回调都先确认「事件来自当前这条连接」，
    // 否则旧连接的迟到事件会把新连接的状态清掉。
    socket.on('connect', () => {
      if (this.socket !== socket) return
      this.connecting = false
      socket.write(
        encodeStreamHandshake({
          magic: STREAM_HANDSHAKE_MAGIC,
          role: 'student',
          deviceId: this.deviceId,
        }),
      )
      console.log(`[stream] 已连接教师机流通道 ${ip}:${port}`)
      this.emit('open')
    })

    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return
      this.receivedBytes += chunk.length
      if (this.receivedChunks === 0) {
        this.receivedChunks += 1
        console.log(`[stream] 收到教师画面数据，${chunk.length} 字节`)
      }
      try {
        const frames = this.assembler.push(new Uint8Array(chunk))
        for (const frame of frames) {
          try {
            this.emit('frame', frame)
          } catch (err) {
            // 上层渲染出错只丢这一帧，别把连接也拆了
            console.warn('[stream] 处理广播帧失败（已丢弃该帧）:', err)
          }
        }
      } catch (err) {
        // 字节流解析出错说明已经错位，只能丢掉这条连接重来
        console.warn('[stream] 帧解析失败，重建连接:', err)
        this.assembler.reset()
        socket.destroy()
      }
    })

    socket.on('error', (err: Error) => {
      if (this.socket !== socket) return
      this.connecting = false
      this.emit('error', err)
    })

    socket.on('close', () => {
      if (this.socket !== socket) return
      this.connecting = false
      this.socket = null
      this.assembler.reset()
      this.emit('close')
    })
  }

  /** 向教师机回传一帧监考画面 */
  sendFrame(jpeg: Uint8Array, width: number, height: number): boolean {
    const socket = this.socket
    if (!socket || socket.destroyed || !socket.writable) return false
    // 教师机读不过来时别无限堆积（监考画面本来就可以丢帧）
    if (socket.writableLength > 4 * 1024 * 1024) return false
    try {
      socket.write(
        encodeFrame(
          {
            type: FRAME_TYPE.JPEG,
            flags: 0,
            width,
            height,
            payloadLength: jpeg.length,
          },
          jpeg,
        ),
      )
      return true
    } catch {
      return false
    }
  }

  disconnect(): void {
    this.destroySocket()
    this.connecting = false
    this.assembler.reset()
  }
}

export type { DecodedFrame }
