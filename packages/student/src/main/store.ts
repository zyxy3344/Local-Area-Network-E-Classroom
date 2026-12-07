import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 极简 JSON 持久化存储 */
export class JsonStore<T extends Record<string, unknown>> {
  private readonly file: string
  private cache: T | null = null

  constructor(
    file: string,
    private readonly defaults: T,
  ) {
    this.file = file
  }

  read(): T {
    if (this.cache) return this.cache
    try {
      if (existsSync(this.file)) {
        const raw = readFileSync(this.file, 'utf8')
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') {
          this.cache = { ...this.defaults, ...(parsed as T) }
          return this.cache
        }
      }
    } catch {
      /* 配置损坏时退回默认值 */
    }
    this.cache = { ...this.defaults }
    return this.cache
  }

  write(patch: Partial<T>): T {
    const next = { ...this.read(), ...patch }
    this.cache = next
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify(next, null, 2), 'utf8')
    } catch {
      /* 写失败不影响运行 */
    }
    return next
  }
}

/** 学生端配置目录：优先用用户数据目录，其次退回到工作目录 */
export function studentConfigDir(): string {
  const fromEnv = process.env['LANCLASS_USER_DATA']
  if (fromEnv) return fromEnv
  const appData = process.env['APPDATA']
  if (appData) return join(appData, 'LanClassStudent')
  return join(process.cwd(), '.lanclass-student')
}
