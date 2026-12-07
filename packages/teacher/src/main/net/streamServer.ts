import { EventEmitter } from 'node:events'
import { createServer, type Server, type Socket } from 'node:net'
import {
  FrameAssembler,
  FRAME_TYPE,
  encodeFrame,
  parseStreamHandshake,
  type FrameHeader,
} from '@lanclass/shared'

export interface StreamPeer {
  deviceId: string
  socket: Socket
  assembler: FrameAssembler
  connectedAt: number
}

/**
 * 单条连接允许积压的上限。
 *
 * 超过就说明学生机已经跟不上了，继续写只会让延迟无限增长（而且帧是可丢的）。
 */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024

/**
 * 视频流通道服务端（教师端）。
 *
 * 连接模型：
 *   - 学生机主动连接本端口，先发送一行 JSON 握手自报 deviceId
 *   - 之后该连接即为双向通道：
 *       教师 -> 学生 ：广播帧（所有学生收到的是同一份内容）
 *       学生 -> 教师 ：该学生的监考画面
 *   - 方向本身即可区分两类帧，无需额外的流 ID 字段
 *
 * 事件：
 *   - `frame` (deviceId: string, frame: DecodedFrame)
 *   - `peer`  (peer: StreamPeer)
 *   - `peer-lost` (deviceId: string)
 */
export class StreamServer extends EventEmitter {
  private server: Server | null = null
  private readonly peers = new Map<string, StreamPeer>()
  private readonly pending = new Map<Socket, Buffer>()
  /** socket -> deviceId，避免每次收数据都线性扫描 */
  private readonly socketOwner = new Map<Socket, string>()
  private broadcastLogCount = 0
  /** 本轮统计里因为学生机接收不过来被丢掉的帧数 */
  private droppedFrames = 0
  private lastDropLogAt = 0

  async start(port: number, host = '0.0.0.0'): Promise<void> {
    const server = createServer((socket) => this.handleConnection(socket))
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err)
      server.once('error', onError)
      server.listen(port, host, () => {
        server.off('error', onError)
        resolve()
      })
    })
    server.on('error', (err) => this.emit('server-error', err))
    this.server = server
  }

  private handleConnection(socket: Socket): void {
    socket.setNoDelay(true)
    this.pending.set(socket, Buffer.alloc(0))

    socket.on('data', (chunk: Buffer) => this.handleData(socket, chunk))
    socket.on('error', () => this.handleClose(socket))
    socket.on('close', () => this.handleClose(socket))
  }

  private handleData(socket: Socket, chunk: Buffer): void {
    const owner = this.socketOwner.get(socket)
    if (owner) {
      const peer = this.peers.get(owner)
      if (peer) {
        this.consumeFrames(peer, chunk)
        return
      }
    }

    // 尚未握手：累积到第一个换行符为止
    const buffered = Buffer.concat([this.pending.get(socket) ?? Buffer.alloc(0), chunk])
    const newline = buffered.indexOf(0x0a)
    if (newline < 0) {
      if (buffered.length > 4096) {
        socket.destroy()
        this.pending.delete(socket)
      } else {
        this.pending.set(socket, buffered)
      }
      return
    }

    const handshake = parseStreamHandshake(buffered.subarray(0, newline + 1).toString('utf8'))
    if (!handshake) {
      socket.destroy()
      this.pending.delete(socket)
      return
    }

    const streamPeer: StreamPeer = {
      deviceId: handshake.deviceId,
      socket,
      assembler: new FrameAssembler(),
      connectedAt: Date.now(),
    }

    // 同一设备重连时关闭旧连接
    const previous = this.peers.get(handshake.deviceId)
    if (previous) {
      console.log(`[stream] 同一设备的新连接，关闭旧连接: device=${handshake.deviceId}`)
      try {
        previous.socket.destroy()
      } catch {
        /* ignore */
      }
    }

    this.peers.set(handshake.deviceId, streamPeer)
    this.socketOwner.set(socket, handshake.deviceId)
    this.pending.delete(socket)
    this.emit('peer', streamPeer)

    const rest = buffered.subarray(newline + 1)
    if (rest.length > 0) this.consumeFrames(streamPeer, rest)
  }

  private consumeFrames(peer: StreamPeer, chunk: Buffer): void {
    const frames = peer.assembler.push(new Uint8Array(chunk))
    for (const frame of frames) {
      this.emit('frame', peer.deviceId, frame)
    }
  }

  private handleClose(socket: Socket): void {
    this.pending.delete(socket)
    const deviceId = this.socketOwner.get(socket)
    this.socketOwner.delete(socket)
    if (deviceId) {
      const peer = this.peers.get(deviceId)
      if (peer && peer.socket === socket) {
        this.peers.delete(deviceId)
        this.emit('peer-lost', deviceId)
      }
    }
  }

  /** 向指定学生机推送一帧 */
  sendFrame(deviceId: string, header: FrameHeader, payload: Uint8Array): boolean {
    const peer = this.peers.get(deviceId)
    if (!peer) return false
    return this.writeTo(peer, encodeFrame(header, payload))
  }

  /** 向所有已连接学生机推送同一帧（广播） */
  broadcastFrame(header: FrameHeader, payload: Uint8Array): number {
    const encoded = encodeFrame(header, payload)
    let sent = 0
    for (const peer of this.peers.values()) {
      if (this.writeTo(peer, encoded)) sent += 1
    }
    if (this.broadcastLogCount < 3) {
      this.broadcastLogCount += 1
      console.log(
        `[stream] 广播帧: ${encoded.length} 字节 -> 发送 ${sent}/${this.peers.size} 个连接`,
      )
    }
    return sent
  }

  private writeTo(peer: StreamPeer, data: Uint8Array): boolean {
    if (peer.socket.destroyed || !peer.socket.writable) {
      return false
    }
    /**
     * 背压保护：学生机来不及收时不要继续往内核缓冲里堆。
     *
     * 广播是 10 fps × 50 KB，一个班 40 台就是每秒 20 MB；只要有几台机器
     * 的开机自启软件在抢 CPU，它们的发送缓冲就会一直涨，教师端内存跟着涨、
     * 画面延迟也越来越大。JPEG 丢一帧完全无所谓，直接跳过这一帧。
     */
    if (peer.socket.writableLength > MAX_BUFFERED_BYTES) {
      this.droppedFrames += 1
      this.logDrop(peer.deviceId)
      return false
    }
    try {
      peer.socket.write(data)
      return true
    } catch (err) {
      console.error(`[stream] 写入异常: device=${peer.deviceId}`, err)
      return false
    }
  }

  /** 丢帧日志限速，避免拥塞时每帧刷一行 */
  private logDrop(deviceId: string): void {
    const now = Date.now()
    if (now - this.lastDropLogAt < 5000) return
    this.lastDropLogAt = now
    console.warn(
      `[stream] 学生机接收不过来，已丢弃 ${this.droppedFrames} 帧: device=${deviceId}`,
    )
    this.droppedFrames = 0
  }

  hasPeer(deviceId: string): boolean {
    return this.peers.has(deviceId)
  }

  get peerCount(): number {
    return this.peers.size
  }

  stop(): void {
    for (const peer of this.peers.values()) {
      try {
        peer.socket.destroy()
      } catch {
        /* ignore */
      }
    }
    this.peers.clear()
    this.pending.clear()
    this.socketOwner.clear()
    this.server?.close()
    this.server = null
  }
}

export { FRAME_TYPE }
