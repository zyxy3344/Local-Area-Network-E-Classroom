/**
 * 视频流通道的握手协议。
 *
 * 流通道是裸 TCP，学生机连上教师机后必须先自报身份，
 * 教师机才能把这条连接和对应的设备对应起来
 * （否则同一台机器上多个客户端时无法区分）。
 *
 * 握手报文是一行 JSON，以 \n 结尾。
 */
export const STREAM_HANDSHAKE_MAGIC = 'LANCLASS-STREAM/1'

export interface StreamHandshake {
  magic: string
  role: 'teacher' | 'student'
  deviceId: string
}

export function encodeStreamHandshake(handshake: StreamHandshake): string {
  return `${JSON.stringify(handshake)}\n`
}

/**
 * 解析握手行。
 *
 * 允许传入的字符串带或不带结尾换行符 —— TCP 收包时通常已经把 `\n` 切掉，
 * 这里统一处理，避免因为分隔符缺失导致握手失败、连接被反复重建。
 */
export function parseStreamHandshake(raw: string): StreamHandshake | null {
  const newline = raw.indexOf('\n')
  const json = newline < 0 ? raw : raw.slice(0, newline)
  if (json.trim().length === 0) return null
  try {
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed !== 'object' || parsed === null) return null
    const p = parsed as Partial<StreamHandshake>
    if (p.magic !== STREAM_HANDSHAKE_MAGIC) return null
    if (typeof p.deviceId !== 'string' || p.deviceId.length === 0) return null
    return {
      magic: p.magic,
      role: p.role === 'teacher' ? 'teacher' : 'student',
      deviceId: p.deviceId,
    }
  } catch {
    return null
  }
}
