import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 当前主进程/预加载脚本所在目录（ESM 安全写法） */
export const currentDir = dirname(fileURLToPath(import.meta.url))
