import { PROTOCOL_VERSION } from '../constants'

/** 控制通道报文信封 */
export interface Envelope<T extends string = string, D = unknown> {
  /** 协议版本 */
  v: number
  /** 消息类型 */
  t: T
  /** 消息 ID，用于请求/响应配对 */
  id: string
  /** 发送时间戳 */
  ts: number
  /** 业务数据 */
  data: D
}

/** 生成一个短随机 ID */
export function randomId(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** 构造报文信封 */
export function createEnvelope<T extends string, D>(
  type: T,
  data: D,
  id: string = randomId(),
): Envelope<T, D> {
  return { v: PROTOCOL_VERSION, t: type, id, ts: Date.now(), data }
}

/** 序列化为 JSON 字符串 */
export function encodeEnvelope(env: Envelope): string {
  return JSON.stringify(env)
}

/**
 * 解析报文信封。格式非法时返回 null，调用方应当忽略该消息而不是抛出。
 */
export function parseEnvelope(raw: string): Envelope | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const env = value as Partial<Envelope>
  if (typeof env.t !== 'string' || typeof env.id !== 'string') return null
  return {
    v: typeof env.v === 'number' ? env.v : PROTOCOL_VERSION,
    t: env.t,
    id: env.id,
    ts: typeof env.ts === 'number' ? env.ts : Date.now(),
    data: (env.data ?? {}) as unknown,
  }
}
