import type { DeviceRole, ScreenInfo } from '../types/device'

/** 发现包魔数，用于快速过滤无关 UDP 流量 */
export const DISCOVERY_MAGIC = 'LANCLASS/1'

export interface DiscoveryPacket {
  magic: string
  role: DeviceRole
  id: string
  name: string
  hostname: string
  ip: string
  /** 该角色的服务端口（控制通道） */
  port: number
  os: string
  version: string
  screen?: ScreenInfo
  studentNo?: string
  seat?: string
  group?: string
  ts: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8')

export function encodeDiscovery(packet: DiscoveryPacket): Uint8Array {
  return encoder.encode(JSON.stringify(packet))
}

/** 解析发现包；非法或魔数不匹配时返回 null */
export function decodeDiscovery(data: Uint8Array): DiscoveryPacket | null {
  try {
    const text = decoder.decode(data)
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return null
    const p = parsed as Partial<DiscoveryPacket>
    if (p.magic !== DISCOVERY_MAGIC) return null
    if (typeof p.id !== 'string' || typeof p.ip !== 'string') return null
    if (p.role !== 'teacher' && p.role !== 'student') return null
    return {
      magic: p.magic,
      role: p.role,
      id: p.id,
      name: typeof p.name === 'string' ? p.name : p.id,
      hostname: typeof p.hostname === 'string' ? p.hostname : '',
      ip: p.ip,
      port: typeof p.port === 'number' ? p.port : 7001,
      os: typeof p.os === 'string' ? p.os : '',
      version: typeof p.version === 'string' ? p.version : '',
      screen: p.screen,
      studentNo: p.studentNo,
      seat: p.seat,
      group: p.group,
      ts: typeof p.ts === 'number' ? p.ts : Date.now(),
    }
  } catch {
    return null
  }
}
