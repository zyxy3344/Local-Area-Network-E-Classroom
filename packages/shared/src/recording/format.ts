/**
 * 录像容器格式（`.lcrec`）—— 教师端本地录制屏幕广播。
 *
 * 布局（小端）：
 *
 * ```
 * 文件头 24 字节
 *   0..7    magic      "LCREC001"（ASCII，8 字节）
 *   8..11   version    uint32
 *   12..15  width      uint32
 *   16..19  height     uint32
 *   20..23  reserved   uint32（当前为 0）
 *
 * 帧记录（连续排列，可重复）
 *   uint32  ts        相对录制开始的毫秒数
 *   uint32  length    JPEG 字节数
 *   uint8[length]     JPEG 数据
 * ```
 *
 * 为什么不逐帧存成一个个 jpg 文件：一节广播课动辄几千帧，
 * 目录里堆几千个文件既难清理也难拷贝；单个容器文件方便教师直接带走。
 *
 * 选 JPEG 直存而不是重新编码：录制复用广播已经编码好的帧，
 * 既不增加 CPU 开销，也不用担心二次压缩把字压糊。
 */

/** 8 字节 magic，同时充当简易的格式校验 */
export const RECORDING_MAGIC = 'LCREC001'

/** 文件头长度 */
export const RECORDING_HEADER_BYTES = 24

/** 单帧记录头长度 */
export const RECORDING_FRAME_HEADER_BYTES = 8

export const RECORDING_VERSION = 1

export interface RecordingHeader {
  version: number
  width: number
  height: number
}

function writeMagic(view: DataView): void {
  for (let i = 0; i < RECORDING_MAGIC.length; i += 1) {
    view.setUint8(i, RECORDING_MAGIC.charCodeAt(i))
  }
}

/** 生成文件头 */
export function encodeRecordingHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(RECORDING_HEADER_BYTES)
  const view = new DataView(bytes.buffer)
  writeMagic(view)
  view.setUint32(8, RECORDING_VERSION, true)
  view.setUint32(12, width, true)
  view.setUint32(16, height, true)
  view.setUint32(20, 0, true)
  return bytes
}

/** 解析文件头，magic 不匹配时返回 null */
export function decodeRecordingHeader(bytes: Uint8Array): RecordingHeader | null {
  if (bytes.length < RECORDING_HEADER_BYTES) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, RECORDING_HEADER_BYTES)
  for (let i = 0; i < RECORDING_MAGIC.length; i += 1) {
    if (view.getUint8(i) !== RECORDING_MAGIC.charCodeAt(i)) return null
  }
  return {
    version: view.getUint32(8, true),
    width: view.getUint32(12, true),
    height: view.getUint32(16, true),
  }
}

/** 生成单帧记录头 */
export function encodeRecordingFrameHeader(ts: number, length: number): Uint8Array {
  const bytes = new Uint8Array(RECORDING_FRAME_HEADER_BYTES)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, Math.max(0, Math.round(ts)), true)
  view.setUint32(4, length, true)
  return bytes
}

/**
 * 解析单帧记录头。
 *
 * 名字带 `Recording` 前缀是刻意的：`decodeFrameHeader` 已被流通道的帧编解码占用，
 * 两者都从 `@lanclass/shared` 导出，重名会导致 barrel 导出冲突。
 */
export function decodeRecordingFrameHeader(
  bytes: Uint8Array,
  offset = 0,
): { ts: number; length: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, RECORDING_FRAME_HEADER_BYTES)
  return { ts: view.getUint32(0, true), length: view.getUint32(4, true) }
}