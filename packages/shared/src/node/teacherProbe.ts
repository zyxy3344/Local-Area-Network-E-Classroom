import { request } from 'node:http'
import { TEACHER_BEACON_PATH } from '../constants'

/**
 * 教师端身份探测。
 *
 * UDP 广播在真实机房里经常不可用：Windows 防火墙默认拦入站 UDP、
 * 交换机不转发广播、教师机有多块网卡时广播只从默认网卡出去……
 * 但「能连上」的前提本来就是 7001/TCP 通，所以用**单播 TCP** 去问一句
 * 「你是教师端吗」是最可靠的兜底手段。
 *
 * 教师端在控制通道的同一个端口上挂了一个极简 HTTP 服务，
 * 请求 `GET /lanclass/whoami` 会返回一段 JSON 标识，学生端据此确认。
 * 用 HTTP 而不是开 WebSocket 来试探，是因为失败代价低：
 * 一个 SYN 加几十字节响应，不会在教师端留下半开的连接。
 */

/** 探测路径常量在 constants 里定义，这里再导出一次方便调用方只引一个模块 */
export { TEACHER_BEACON_PATH }

/** 探测成功时拿到的教师机信息 */
export interface TeacherBeacon {
  ip: string
  port: number
  name: string
  hostname: string
  version: string
}

interface BeaconBody {
  app?: unknown
  role?: unknown
  name?: unknown
  hostname?: unknown
  version?: unknown
}

/**
 * 探测某个地址是不是教师端。
 *
 * @param timeoutMs 连接+响应总超时。同一网段内 250~600ms 足够；
 *                  Windows 上未开机的主机不会回 RST，只会超时，
 *                  所以这个值直接决定整轮扫描的耗时。
 */
export function probeTeacherHttp(
  ip: string,
  port: number,
  timeoutMs = 600,
): Promise<TeacherBeacon | null> {
  return new Promise((resolve) => {
    let settled = false
    const done = (value: TeacherBeacon | null): void => {
      if (settled) return
      settled = true
      resolve(value)
    }

    const req = request(
      {
        host: ip,
        port,
        path: TEACHER_BEACON_PATH,
        method: 'GET',
        timeout: timeoutMs,
        headers: { accept: 'application/json', connection: 'close' },
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (status !== 200) {
          res.resume()
          done(null)
          return
        }

        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          // 正常响应不到 300 字节，超了说明不是我们想要的接口
          if (size > 8192) {
            req.destroy()
            done(null)
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as BeaconBody
            if (body.app !== 'lanclass' || body.role !== 'teacher') {
              done(null)
              return
            }
            done({
              ip,
              port,
              name: typeof body.name === 'string' ? body.name : ip,
              hostname: typeof body.hostname === 'string' ? body.hostname : '',
              version: typeof body.version === 'string' ? body.version : '',
            })
          } catch {
            done(null)
          }
        })
        res.on('error', () => done(null))
      },
    )

    req.on('timeout', () => {
      req.destroy()
      done(null)
    })
    req.on('error', () => done(null))
    req.end()
  })
}

/**
 * 并发探测一批地址，返回第一个命中的教师端。
 *
 * @param concurrency 同时打开的探测数。/24 网段用 96 并发时，
 *                    最差情况（254 台全不通）也只要约 3 轮超时。
 */
export async function probeTeacherRange(
  hosts: string[],
  port: number,
  options: {
    timeoutMs?: number
    concurrency?: number
    shouldStop?: () => boolean
    onScanned?: (scanned: number, total: number) => void
  } = {},
): Promise<TeacherBeacon | null> {
  const timeoutMs = options.timeoutMs ?? 400
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 96, hosts.length))
  const shouldStop = options.shouldStop ?? (() => false)
  const onScanned = options.onScanned ?? (() => {})

  let cursor = 0
  let scanned = 0
  let found: TeacherBeacon | null = null

  const worker = async (): Promise<void> => {
    for (;;) {
      if (found || shouldStop()) return
      const index = cursor
      cursor += 1
      if (index >= hosts.length) return

      const hit = await probeTeacherHttp(hosts[index], port, timeoutMs)
      scanned += 1
      if (hit) found = hit
      // 每 8 个报一次进度，避免给渲染层刷几百条状态
      if (scanned % 8 === 0 || hit) onScanned(scanned, hosts.length)
      if (hit) return
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return found
}