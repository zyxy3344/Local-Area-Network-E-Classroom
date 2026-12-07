import { networkInterfaces } from 'node:os'

/**
 * 网卡枚举与网段计算。
 *
 * 学生端「自动搜索教师机」需要知道往哪些地址发探测包，
 * 而 `os.networkInterfaces()` 在装了 VMware / Hyper-V / WSL / VPN 的机器上
 * 会返回一堆虚拟网卡。如果直接取第一个，很容易拿到 `192.168.56.1` 这种
 * 永远连不到教师机的地址，表现为「明明在同一个机房却连不上」。
 */

/** 虚拟/隧道网卡的常见名字片段，排序时压到后面 */
const VIRTUAL_HINTS =
  /(vmware|virtualbox|vbox|hyper-?v|vethernet|wsl|docker|loopback|tap|tun|tailscale|zerotier|wireguard|npcap|bluetooth|clash|wintun|vpn)/i

export interface IPv4Interface {
  /** 网卡名，例如「以太网」「WLAN」「vEthernet (WSL)」 */
  name: string
  address: string
  netmask: string
  /** 子网前缀长度，例如 192.168.1.1/255.255.255.0 -> 24 */
  prefix: number
  /** 定向广播地址，例如 192.168.1.255 */
  broadcast: string
  /** 疑似虚拟网卡（VMware / Hyper-V / WSL / VPN 等） */
  virtual: boolean
}

/** 点分十进制 -> 32 位无符号整数；非法输入返回 null */
export function ipToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    value = ((value << 8) | n) >>> 0
  }
  return value
}

/** 32 位无符号整数 -> 点分十进制 */
export function intToIp(value: number): string {
  const v = value >>> 0
  return `${(v >>> 24) & 0xff}.${(v >>> 16) & 0xff}.${(v >>> 8) & 0xff}.${v & 0xff}`
}

/** 子网掩码 -> 前缀长度 */
export function netmaskToPrefix(mask: string): number {
  const value = ipToInt(mask)
  if (value === null) return 24
  let prefix = 0
  let v = value >>> 0
  while ((v & 0x80000000) !== 0) {
    prefix += 1
    v = (v << 1) >>> 0
  }
  return prefix
}

/** 列出本机所有可用的 IPv4 网卡，真实网卡排在虚拟网卡前面 */
export function listIPv4Interfaces(): IPv4Interface[] {
  const result: IPv4Interface[] = []

  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family !== 'IPv4' || net.internal) continue
      // 169.254.x.x 是没拿到 DHCP 时的自分配地址，扫这个网段没有意义
      if (net.address.startsWith('169.254.')) continue
      const own = ipToInt(net.address)
      if (own === null) continue

      const prefix = netmaskToPrefix(net.netmask)
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
      const network = (own & mask) >>> 0
      const broadcast = intToIp((network | (~mask >>> 0)) >>> 0)

      result.push({
        name,
        address: net.address,
        netmask: net.netmask,
        prefix,
        broadcast,
        virtual: VIRTUAL_HINTS.test(name),
      })
    }
  }

  // 稳定排序：真实网卡优先，其次按地址
  result.sort((a, b) => {
    if (a.virtual !== b.virtual) return a.virtual ? 1 : -1
    return a.address.localeCompare(b.address)
  })

  return result
}

/** 取本机最可能连到局域网的 IPv4 地址；没有网卡时退回回环地址 */
export function getLocalIPv4(): string {
  return listIPv4Interfaces()[0]?.address ?? '127.0.0.1'
}

/**
 * 生成同一网段内的候选主机地址（不含本机），按「离本机由近到远」排序。
 *
 * 教师机在这种小机房里通常是 `.1`、`.2` 或 `.10`，就近排序能让常见的
 * 那个地址在前几十个探测里就被命中，整体搜索时间从几秒降到几百毫秒。
 *
 * 网段大得离谱时（例如 /16）只扫本机所在的 /24，否则要发六万多个探测包。
 */
export function subnetCandidates(iface: IPv4Interface, limit = 254): string[] {
  const own = ipToInt(iface.address)
  if (own === null) return []

  const prefix = iface.prefix
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (own & mask) >>> 0
  const broadcastValue = (network | (~mask >>> 0)) >>> 0

  let start = (network + 1) >>> 0
  let end = (broadcastValue - 1) >>> 0

  // IPv4 主机范围过大时，退回到本机所在的 /24
  const span = end >= start ? end - start + 1 : 0
  if (span > limit) {
    const own24 = (own & 0xffffff00) >>> 0
    start = (own24 + 1) >>> 0
    end = (own24 + 254) >>> 0
  }

  const hosts: string[] = []
  for (let value = start; value <= end; value = (value + 1) >>> 0) {
    if (value === own) continue
    hosts.push(intToIp(value))
    // 防御：/0 之类的异常掩码导致死循环
    if (hosts.length > 1024) break
  }

  hosts.sort((a, b) => {
    const da = Math.abs((ipToInt(a) ?? 0) - own)
    const db = Math.abs((ipToInt(b) ?? 0) - own)
    return da - db
  })

  return hosts
}