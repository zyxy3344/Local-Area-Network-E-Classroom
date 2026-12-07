import { join } from 'node:path'
import { installFileLogger } from '@lanclass/shared/node'
import { studentConfigDir } from './store.js'

/**
 * 学生端日志目录。
 *
 * 打包后的学生端没有控制台（stdio 为 ignore），出了问题只能看文件。
 * 主进程与看门狗分文件写（`student-*` / `watchdog-*`），避免两个进程
 * 同时往一个文件里追加导致行互相打断。
 *
 * `LANCLASS_LOG_DIR` 用于冒烟测试把日志写到临时目录。
 */
const WATCHDOG_FLAG = '--lanclass-watchdog'

const dir = process.env['LANCLASS_LOG_DIR'] ?? join(studentConfigDir(), 'logs')

export const logger = installFileLogger({
  dir,
  prefix: process.argv.includes(WATCHDOG_FLAG) ? 'watchdog' : 'student',
})

console.log(`[log] 日志文件: ${logger.file}`)
