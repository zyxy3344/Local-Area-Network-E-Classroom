import { PORTS } from '@lanclass/shared'
import {
  listIPv4Interfaces,
  probeTeacherHttp,
  probeTeacherRange,
  subnetCandidates,
  type IPv4Interface,
  type TeacherBeacon,
} from '@lanclass/shared/node'

/**
 * 教师机自动搜索。
 *
 * 顺序：
 *   1. 已知地址（手动配置、上次连上的地址、手动输入）—— 最快，一发命中
 *   2. 本机各网卡所在网段（真实网卡优先，虚拟网卡最后）
 *
 * 为什么不用 UDP 广播：Windows 防火墙默认拦入站 UDP，交换机也常不转发广播，
 * 而 7001/TCP 是「能连上」的硬前提。所以扫 TCP 才是可靠兜底。
 */

export interface SearchProgress {
  phase: 'known' | 'scan' | 'done'
  /** 已探测的地址数 */
  scanned: number
  /** 本轮需要探测的地址总数（已知地址阶段为已知地址数量） */
  total: number
  /** 正在扫的网段，例如 192.168.1.0/24 */
  subnet?: string
}

export interface FindOptions {
  /** 优先尝试的地址（手动配置 / 上次成功连上的地址） */
  knownIps?: string[]
  port?: number
  onProgress?: (progress: SearchProgress) => void
}

/** 单个主机的超时。同网段内正常主机 <10ms 就能回，400ms 是给「没开机的主机」留的 */
const PROBE_TIMEOUT_MS = 400
/** 已知地址更值得等一会儿（跨网段/VLAN 时稍慢） */
const KNOWN_PROBE_TIMEOUT_MS = 800
/** 并发探测数，96 个在 /24 网段下约 3 轮超时跑完 */
const CONCURRENCY = 96

export class TeacherFinder {
  private cancelled = false

  /** 取消正在进行的搜索（连上教师机后调用） */
  cancel(): void {
    this.cancelled = true
  }

  get isCancelled(): boolean {
    return this.cancelled
  }

  async find(options: FindOptions = {}): Promise<TeacherBeacon | null> {
    this.cancelled = false
    const port = options.port ?? PORTS.CONTROL
    const report = options.onProgress ?? (() => {})

    // ---- 第一阶段：已知地址 ----
    const known = dedupe(
      (options.knownIps ?? []).map((ip) => ip.trim()).filter((ip) => isIPv4(ip)),
    )
    if (known.length > 0) {
      report({ phase: 'known', scanned: 0, total: known.length })
      for (const ip of known) {
        if (this.cancelled) return null
        const hit = await probeTeacherHttp(ip, port, KNOWN_PROBE_TIMEOUT_MS)
        if (hit) {
          report({ phase: 'done', scanned: 1, total: known.length })
          return hit
        }
      }
      report({ phase: 'known', scanned: known.length, total: known.length })
    }

    // ---- 第二阶段：逐网段扫描 ----
    const ifaces = listIPv4Interfaces()
    if (ifaces.length === 0) {
      report({ phase: 'done', scanned: 0, total: 0 })
      return null
    }

    for (const iface of ifaces) {
      if (this.cancelled) return null
      const hosts = subnetCandidates(iface)
      if (hosts.length === 0) continue

      // 已知地址里可能恰好就在这个网段，避免重复探测
      const candidates = hosts.filter((host) => !known.includes(host))
      if (candidates.length === 0) continue

      const subnetLabel = `${iface.address}/${iface.prefix}`
      report({ phase: 'scan', scanned: 0, total: candidates.length, subnet: subnetLabel })
      console.log(
        `[find] 扫描网段 ${subnetLabel}（${iface.name}${iface.virtual ? ' · 虚拟网卡' : ''}），共 ${
          candidates.length
        } 个地址`,
      )

      let reported = 0
      const hit = await probeTeacherRange(candidates, port, {
        timeoutMs: PROBE_TIMEOUT_MS,
        concurrency: CONCURRENCY,
        shouldStop: () => this.cancelled,
        onScanned: (scanned, total) => {
          reported = scanned
          report({ phase: 'scan', scanned, total, subnet: subnetLabel })
        },
      })

      if (hit) {
        console.log(`[find] 在 ${subnetLabel} 找到教师机: ${hit.ip}:${hit.port} (${hit.name})`)
        report({ phase: 'done', scanned: reported, total: candidates.length, subnet: subnetLabel })
        return hit
      }
    }

    report({ phase: 'done', scanned: 0, total: 0 })
    return null
  }
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)]
}

function isIPv4(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => {
    const n = Number(part)
    return Number.isInteger(n) && n >= 0 && n <= 255 && part.length > 0
  })
}

export type { IPv4Interface, TeacherBeacon }