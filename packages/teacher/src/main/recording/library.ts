import { closeSync, mkdirSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  RECORDING_FRAME_HEADER_BYTES,
  RECORDING_HEADER_BYTES,
  decodeRecordingFrameHeader,
  decodeRecordingHeader,
} from '@lanclass/shared'

export interface FrameIndex {
  /** 相对录制开始的毫秒数 */
  ts: number
  /** 帧数据在文件里的起始偏移 */
  offset: number
  /** JPEG 字节数 */
  length: number
}

export interface RecordingEntry {
  path: string
  name: string
  sizeBytes: number
  modifiedAt: number
  durationMs: number
  frames: number
  width: number
  height: number
}

export interface RecordingScan {
  width: number
  height: number
  durationMs: number
  frames: FrameIndex[]
}

export function ensureRecordingDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}

/**
 * 扫描录像文件，建立帧索引。
 *
 * 只读每帧的 8 字节记录头，跳过 JPEG 数据本身，
 * 因此 300 MB 的录像也只需要几千次小读。
 */
export function scanRecording(file: string): RecordingScan | null {
  const fd = openSync(file, 'r')
  try {
    const headerBytes = Buffer.alloc(RECORDING_HEADER_BYTES)
    if (readSync(fd, headerBytes, 0, RECORDING_HEADER_BYTES, 0) < RECORDING_HEADER_BYTES) return null
    const header = decodeRecordingHeader(headerBytes)
    if (!header) return null

    const size = statSync(file).size
    const frameHeader = Buffer.alloc(RECORDING_FRAME_HEADER_BYTES)
    const frames: FrameIndex[] = []
    let offset = RECORDING_HEADER_BYTES
    while (offset + RECORDING_FRAME_HEADER_BYTES <= size) {
      const read = readSync(fd, frameHeader, 0, RECORDING_FRAME_HEADER_BYTES, offset)
      if (read < RECORDING_FRAME_HEADER_BYTES) break
      const { ts, length } = decodeRecordingFrameHeader(frameHeader)
      const dataOffset = offset + RECORDING_FRAME_HEADER_BYTES
      if (length === 0 || dataOffset + length > size) break
      frames.push({ ts, offset: dataOffset, length })
      offset = dataOffset + length
    }

    return {
      width: header.width,
      height: header.height,
      durationMs: frames.length > 0 ? frames[frames.length - 1].ts : 0,
      frames,
    }
  } finally {
    closeSync(fd)
  }
}

/** 列出录像目录里的所有录像，按修改时间倒序 */
export function listRecordings(dir: string): RecordingEntry[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const entries: RecordingEntry[] = []
  for (const name of names) {
    if (!name.endsWith('.lcrec')) continue
    const path = join(dir, name)
    try {
      const stat = statSync(path)
      if (!stat.isFile()) continue
      const scan = scanRecording(path)
      entries.push({
        path,
        name: basename(path),
        sizeBytes: stat.size,
        modifiedAt: stat.mtimeMs,
        durationMs: scan?.durationMs ?? 0,
        frames: scan?.frames.length ?? 0,
        width: scan?.width ?? 0,
        height: scan?.height ?? 0,
      })
    } catch {
      // 单个文件损坏不影响列表
    }
  }
  entries.sort((a, b) => b.modifiedAt - a.modifiedAt)
  return entries
}

/** 读取某帧的 JPEG 数据 */
export function readFrame(file: string, frame: FrameIndex): Buffer | null {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(frame.length)
    const read = readSync(fd, buffer, 0, frame.length, frame.offset)
    return read === frame.length ? buffer : null
  } finally {
    closeSync(fd)
  }
}

/** 本地时间戳 `YYYYMMDD-HHmmss`，用作录像/截图文件名 */
export function localTimestamp(date = new Date()): string {
  const pad = (value: number): string => value.toString().padStart(2, '0')
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  return `${day}-${time}`
}