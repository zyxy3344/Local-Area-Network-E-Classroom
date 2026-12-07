import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { currentDir } from './runtime.js'

/**
 * 定位 preload 脚本。
 *
 * electron-vite 在 `type: module` 工程下会输出 `.mjs`，
 * 但不同版本 / 打包路径下也可能仍是 `.js`，这里两种都探测一次。
 */
export function resolvePreloadPath(): string {
  const candidates = [
    join(currentDir, '../preload/index.mjs'),
    join(currentDir, '../preload/index.js'),
  ]
  return candidates.find((item) => existsSync(item)) ?? candidates[0]
}
