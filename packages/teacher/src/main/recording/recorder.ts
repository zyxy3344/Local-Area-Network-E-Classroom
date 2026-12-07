import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { encodeRecordingFrameHeader, encodeRecordingHeader } from '@lanclass/shared'
import { localTimestamp } from './library.js'

/** 录像目录名（放在系统临时目录下，随系统清理） */
export const RECORDING_DIR_NAME = 'lanclass-recordings'

/** 单个录像的体积上限：300 MB */
const MAX_RECORDING_BYTES = 300 * 1024 * 1024
/** 单个录像的时长上限：15 分钟 */
const MAX_RECORDING_MS = 15 * 60 * 1000
/** 抽帧间隔下限：广播最高 15fps，这里再兜一层，避免异常高频写盘 */
const MIN_FRAME_GAP_MS = 60

export type RecordingStopReason = 'manual' | 'limit'

export interface RecordingStatus {
  active: boolean
  file: string | null
  frames: number
  bytes: number
  durationMs: number
}

export interface RecordingResult extends RecordingStatus {
  file: string
  reason: RecordingStopReason
}

/**
 * 屏幕广播录制器。
 *
 * 直接复用广播已经编码好的 JPEG 帧，不重新编码：
 * 既不额外占用 CPU，也不会二次压缩导致文字发糊。
 * 写入自研容器 `.lcrec`（格式见 `@lanclass/shared` 的 `recording/format`）。
 *
 * 体积/时长都有上限，触顶自动停止并把结果回调给上层，
 * 避免一节课录满教师机磁盘。
 */
export class CastRecorder {
  private fd: number | null = null
  private file: string | null = null
  private startedAt = 0
  private lastTs = Number.NEGATIVE_INFINITY
  private frames = 0
  private bytes = 0

  constructor(
    private readonly dir: string,
    private readonly onStop?: (result: RecordingResult) => void,
  ) {}

  get isRecording(): boolean {
    return this.fd !== null
  }

  get status(): RecordingStatus {
    return {
      active: this.fd !== null,
      file: this.file,
      frames: this.frames,
      bytes: this.bytes,
      durationMs: this.startedAt === 0 ? 0 : Date.now() - this.startedAt,
    }
  }

  /** 开始录制；成功返回录像文件路径 */
  start(width: number, height: number): string | null {
    if (this.fd !== null) return this.file
    mkdirSync(this.dir, { recursive: true })
    const file = join(this.dir, `rec-${localTimestamp()}.lcrec`)
    const fd = openSync(file, 'w')
    writeSync(fd, encodeRecordingHeader(width, height))
    this.fd = fd
    this.file = file
    this.startedAt = Date.now()
    this.lastTs = Number.NEGATIVE_INFINITY
    this.frames = 0
    this.bytes = 0
    console.log(`[record] 开始录制: ${file}`)
    return file
  }

  /** 写入一帧；返回 true 表示真的写入了（可能因抽帧被跳过） */
  push(jpeg: Uint8Array, _width: number, _height: number): boolean {
    if (this.fd === null || this.file === null) return false
    const ts = Date.now() - this.startedAt
    if (ts - this.lastTs < MIN_FRAME_GAP_MS) return false

    const header = encodeRecordingFrameHeader(ts, jpeg.length)
    writeSync(this.fd, header)
    writeSync(this.fd, jpeg)
    this.lastTs = ts
    this.frames += 1
    this.bytes += header.length + jpeg.length

    let sizeOnDisk = this.bytes
    try {
      sizeOnDisk = statSync(this.file).size
    } catch {
      // 文件被外部删掉时忽略，用累计值兜底
    }
    if (sizeOnDisk >= MAX_RECORDING_BYTES || ts >= MAX_RECORDING_MS) {
      console.warn(
        `[record] 达到录制上限（${Math.round(sizeOnDisk / 1024 / 1024)} MB / ${Math.round(ts / 1000)} s），自动停止`,
      )
      this.stop('limit')
      return true
    }
    return true
  }

  /** 结束录制；未在录制时返回 null */
  stop(reason: RecordingStopReason = 'manual'): RecordingResult | null {
    if (this.fd === null || this.file === null) return null
    const result: RecordingResult = {
      ...this.status,
      active: false,
      file: this.file,
      reason,
    }
    try {
      closeSync(this.fd)
    } catch {
      // 忽略关闭错误
    }
    this.fd = null
    this.file = null
    this.startedAt = 0
    console.log(
      `[record] 录制结束: ${result.frames} 帧 / ${Math.round(result.durationMs / 1000)} 秒 / ${Math.round(result.bytes / 1024)} KB (${reason})`,
    )
    this.onStop?.(result)
    return result
  }
}