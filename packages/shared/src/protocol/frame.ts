import { MAX_FRAME_BYTES } from '../constants'

/** 视频帧类型 */
export const FRAME_TYPE = {
  JPEG: 0x01,
  /** 预留：H.264 接入时启用 */
  H264: 0x02,
} as const

/** 帧头标志位 */
export const FRAME_FLAG = {
  /** 关键帧（H.264 IDR） */
  KEYFRAME: 0x01,
} as const

/** 帧头长度：1(type) + 2(flags) + 4(width) + 4(height) + 4(length) */
export const FRAME_HEADER_SIZE = 15

export interface FrameHeader {
  type: number
  flags: number
  width: number
  height: number
  payloadLength: number
}

export interface DecodedFrame {
  header: FrameHeader
  payload: Uint8Array
}

/** 编码一帧为线上格式 */
export function encodeFrame(header: FrameHeader, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(FRAME_HEADER_SIZE + payload.length)
  const view = new DataView(out.buffer)
  view.setUint8(0, header.type)
  view.setUint16(1, header.flags, true)
  view.setUint32(3, header.width, true)
  view.setUint32(7, header.height, true)
  view.setUint32(11, header.payloadLength, true)
  out.set(payload, FRAME_HEADER_SIZE)
  return out
}

/** 解析帧头；数据不足时返回 null */
export function decodeFrameHeader(buf: Uint8Array): FrameHeader | null {
  if (buf.length < FRAME_HEADER_SIZE) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  return {
    type: view.getUint8(0),
    flags: view.getUint16(1, true),
    width: view.getUint32(3, true),
    height: view.getUint32(7, true),
    payloadLength: view.getUint32(11, true),
  }
}

/**
 * TCP 是字节流，一次 read 未必对应一帧。
 * 该类负责把任意切分的字节块还原成完整帧。
 */
export class FrameAssembler {
  private buffer: Uint8Array = new Uint8Array(0)

  push(chunk: Uint8Array): DecodedFrame[] {
    if (chunk.length === 0) return []
    if (this.buffer.length === 0) {
      this.buffer = chunk.slice()
    } else {
      const merged = new Uint8Array(this.buffer.length + chunk.length)
      merged.set(this.buffer, 0)
      merged.set(chunk, this.buffer.length)
      this.buffer = merged
    }

    const frames: DecodedFrame[] = []
    let offset = 0
    while (this.buffer.length - offset >= FRAME_HEADER_SIZE) {
      const header = decodeFrameHeader(this.buffer.subarray(offset))
      if (!header) break
      if (header.payloadLength > MAX_FRAME_BYTES) {
        // 长度明显非法，丢弃整个缓冲避免错位解析
        this.buffer = new Uint8Array(0)
        return frames
      }
      const total = FRAME_HEADER_SIZE + header.payloadLength
      if (this.buffer.length - offset < total) break
      frames.push({
        header,
        payload: this.buffer.subarray(offset + FRAME_HEADER_SIZE, offset + total),
      })
      offset += total
    }
    if (offset > 0) this.buffer = this.buffer.slice(offset)
    return frames
  }

  reset(): void {
    this.buffer = new Uint8Array(0)
  }
}
