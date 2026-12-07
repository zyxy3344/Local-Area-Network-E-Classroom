import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 极简 JSON 持久化存储。
 * 用于保存设备 ID、窗口尺寸等需要跨重启保持的配置。
 */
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
      // 配置损坏时退回默认值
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
      // 写失败不影响运行
    }
    return next
  }
}

/**
 * 教师端数据目录。
 *
 * 不能跟着 `process.cwd()` 走：`npm run dev` 的工作目录是 `packages/teacher`，
 * 而用户从仓库根目录手动 `electron packages/teacher` 时又是另一个目录，
 * 同一台机器上会出现两份 `lock.json` / `config.json`——表现就是「解锁密码忽然没了」。
 * 统一放到 `%APPDATA%\LanClassTeacher`。
 */
function resolveDataDir(): string {
  const fromEnv = process.env['LANCLASS_USER_DATA']
  if (fromEnv) return fromEnv
  const appData = process.env['APPDATA']
  if (!appData) return join(process.cwd(), '.lanclass')
  return join(appData, 'LanClassTeacher')
}

/**
 * 把旧版本留在工作目录下的 `.lanclass` 搬过来。
 *
 * 只在目标文件不存在时复制（`force: false`），所以不会覆盖新目录里已有配置。
 */
function migrateLegacyData(target: string): void {
  const candidates = [
    join(process.cwd(), '.lanclass'),
    join(process.cwd(), 'packages', 'teacher', '.lanclass'),
    // 从 packages/teacher 启动时，仓库根目录的旧配置
    join(process.cwd(), '..', '..', '.lanclass'),
  ]
  for (const legacy of candidates) {
    if (legacy === target || !existsSync(legacy)) continue
    try {
      cpSync(legacy, target, { recursive: true, force: false, errorOnExist: false })
    } catch {
      /* 迁移失败不影响启动，下次启动再试 */
    }
  }
}

let cachedDataDir: string | null = null

/** 在用户数据目录下拼出一个配置文件路径 */
export function userDataFile(...segments: string[]): string {
  if (!cachedDataDir) {
    cachedDataDir = resolveDataDir()
    if (!process.env['LANCLASS_USER_DATA']) migrateLegacyData(cachedDataDir)
  }
  return join(cachedDataDir, ...segments)
}
