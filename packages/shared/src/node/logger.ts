import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { inspect } from 'node:util'

/**
 * 文件日志（M6）。
 *
 * 为什么不用现成的日志库：只有「把 console 输出同时写进文件、按天/按大小清理」
 * 这一个需求，而打包后的学生端没有控制台（stdio 为 ignore），出了问题时
 * 现场什么都没有。这里用几十行实现，不引入额外依赖。
 *
 * 设计取舍：
 *   - **每个进程一个文件**：主进程与看门狗分别写 `student-*` / `watchdog-*`，
 *     不用处理多个进程同时写同一个文件的问题；
 *   - **成批追加**：日志先攒在内存里，每 500ms 或满 64 行 flush 一次。
 *     广播期间日志频率不高，但一次同步写入每行仍不划算；
 *   - **写失败绝不抛错**：日志是排查手段，不能反过来把业务搞崩；
 *   - **单文件上限 8 MB**：到上限后写一条说明并停止，避免磁盘被写满。
 */

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
/** 保留最近多少天的日志 */
const DEFAULT_KEEP_DAYS = 14
/** 最多保留多少个日志文件（防止一天内反复重启堆满） */
const DEFAULT_MAX_FILES = 40
/** 单行上限：有些异常对象会带上整个请求体 */
const MAX_LINE_CHARS = 8000
const FLUSH_MS = 500
const FLUSH_AT_LINES = 64

export interface FileLoggerOptions {
  /** 日志目录；不存在会自动创建 */
  dir: string
  /** 文件名前缀，例如 teacher / student / watchdog */
  prefix: string
  /** 单文件字节上限，默认 8 MB */
  maxBytes?: number
  /** 保留天数，默认 14 天 */
  keepDays?: number
  /** 最多保留文件数，默认 40 */
  maxFiles?: number
  /** 同时保留控制台输出（默认 true，`npm run dev` 时仍能看到） */
  mirrorConsole?: boolean
}

export interface FileLogger {
  readonly dir: string
  readonly file: string
  /** 立刻把缓冲区写盘 */
  flush(): void
  /** flush 并恢复 console 原方法 */
  close(): void
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0')

function stamp(date = new Date()): string {
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    pad(date.getMilliseconds(), 3)
  )
}

function fileStamp(date = new Date()): string {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** 把任意 console 参数变成一行可读文本；对象用 inspect 展开，避免出现 [object Object] */
function describe(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
  if (typeof value === 'object' && value !== null) {
    return inspect(value, { depth: 4, breakLength: 160, maxArrayLength: 30, maxStringLength: 4000 })
  }
  return String(value)
}

/** 清掉超过保留天数或数量上限的旧日志 */
function prune(dir: string, prefix: string, keepDays: number, maxFiles: number): void {
  try {
    const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000
    const kept: { name: string; mtime: number }[] = []

    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${prefix}-`) || !name.endsWith('.log')) continue
      const full = join(dir, name)
      try {
        const info = statSync(full)
        if (info.mtimeMs < cutoff) {
          unlinkSync(full)
        } else {
          kept.push({ name, mtime: info.mtimeMs })
        }
      } catch {
        /* 单个文件删不掉不影响其它文件 */
      }
    }

    kept.sort((a, b) => b.mtime - a.mtime)
    for (const item of kept.slice(Math.max(1, maxFiles) - 1)) {
      try {
        unlinkSync(join(dir, item.name))
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 目录读不了就跳过清理，日志照写 */
  }
}

let active: FileLogger | null = null

export function installFileLogger(options: FileLoggerOptions): FileLogger {
  if (active) return active

  const dir = options.dir
  const prefix = options.prefix
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const mirrorConsole = options.mirrorConsole ?? true
  const keepDays = options.keepDays ?? DEFAULT_KEEP_DAYS
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES

  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 目录建不出来时后面的 append 会失败，由写入侧兜底 */
  }
  prune(dir, prefix, keepDays, maxFiles)

  const file = join(dir, `${prefix}-${fileStamp()}-${process.pid}.log`)

  let size = 0
  try {
    const fresh = !existsSync(file)
    size = fresh ? 0 : statSync(file).size
    // 先写 UTF-8 BOM：老师常用 PowerShell / 记事本直接看日志，
    // 没有 BOM 时中文会被按 ANSI 解码成乱码。
    if (fresh) appendFileSync(file, '\ufeff', 'utf8')
  } catch {
    size = 0
  }

  let pending: string[] = []
  let pendingBytes = 0
  /** 达到单文件上限后停止写入，避免课堂上一整天的日志把磁盘写满 */
  let capped = false
  let timer: NodeJS.Timeout | null = null

  const flush = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (pending.length === 0 || capped) {
      pending = []
      pendingBytes = 0
      return
    }
    const chunk = pending.join('')
    pending = []
    pendingBytes = 0

    try {
      const bytes = Buffer.byteLength(chunk)
      if (size + bytes > maxBytes) {
        appendFileSync(
          file,
          `${stamp()} W [${process.pid}] 日志达到 ${maxBytes} 字节上限，后面的内容不再写入\n`,
          'utf8',
        )
        capped = true
        return
      }
      appendFileSync(file, chunk, 'utf8')
      size += bytes
    } catch {
      /* 磁盘满 / 无权限：日志不能影响业务 */
    }
  }

  const enqueue = (line: string): void => {
    pending.push(line)
    pendingBytes += line.length
    if (pending.length >= FLUSH_AT_LINES || pendingBytes > 256 * 1024) {
      flush()
      return
    }
    if (!timer) {
      timer = setTimeout(flush, FLUSH_MS)
      timer.unref?.()
    }
  }

  const record = (level: string, args: unknown[]): void => {
    const message = args.map(describe).join(' ')
    const body =
      message.length > MAX_LINE_CHARS
        ? `${message.slice(0, MAX_LINE_CHARS)} …（单行过长已截断）`
        : message
    enqueue(`${stamp()} ${level} [${process.pid}] ${body}\n`)
  }

  const originals = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  }

  const patch = (level: string, key: keyof typeof originals): void => {
    console[key] = (...args: unknown[]): void => {
      if (mirrorConsole) originals[key](...args)
      record(level, args)
    }
  }
  patch('I', 'log')
  patch('I', 'info')
  patch('W', 'warn')
  patch('E', 'error')
  patch('D', 'debug')

  const logger: FileLogger = {
    dir,
    file,
    flush,
    close: () => {
      flush()
      console.log = originals.log
      console.info = originals.info
      console.warn = originals.warn
      console.error = originals.error
      console.debug = originals.debug
      active = null
    },
  }

  active = logger
  return logger
}

/** 已安装的日志器（未安装时为 null） */
export function currentLogger(): FileLogger | null {
  return active
}
