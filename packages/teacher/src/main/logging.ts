import { join } from 'node:path'
import { app } from 'electron'
import { installFileLogger } from '@lanclass/shared/node'

/**
 * 教师端日志目录。
 *
 * 教师端不打包、由用户自己用命令启动，配置和日志都不该跟着工作目录跑：
 * 从别的目录执行 `npm start` 时，`process.cwd()` 会变。统一放到
 * `%APPDATA%\LanClassTeacher\logs`，并在页脚提供「日志目录」入口。
 *
 * `LANCLASS_LOG_DIR` 用于冒烟测试把日志写到临时目录。
 */
function resolveLogDir(): string {
  const fromEnv = process.env['LANCLASS_LOG_DIR']
  if (fromEnv) return fromEnv
  try {
    return join(app.getPath('appData'), 'LanClassTeacher', 'logs')
  } catch {
    return join(process.cwd(), '.lanclass', 'logs')
  }
}

export const logger = installFileLogger({
  dir: resolveLogDir(),
  prefix: 'teacher',
})

console.log(`[log] 日志文件: ${logger.file}`)
