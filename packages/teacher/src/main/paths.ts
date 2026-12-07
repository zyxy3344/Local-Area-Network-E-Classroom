import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { currentDir } from './runtime.js'

/**
 * 解析 preload 脚本路径。
 *
 * electron-vite 在 dev 下输出 `.mjs`、打包后可能是 `.js`，
 * 这里按顺序探测，避免任一种情形下 preload 静默加载失败
 * （preload 挂了表现为渲染层拿不到 `window.lanclass`，报错信息很难定位）。
 */
export function resolvePreloadPath(): string {
  const candidates = [
    join(currentDir, '../preload/index.mjs'),
    join(currentDir, '../preload/index.js'),
  ]
  return candidates.find((item) => existsSync(item)) ?? candidates[0]
}

/** 渲染层的任意 html 入口（index / replay） */
export function rendererPath(file: string): string {
  return join(currentDir, '../renderer', file)
}

/**
 * 渲染层入口的加载来源。
 *
 * dev 模式下渲染层由 Vite 开发服务器提供，`out/renderer` 里没有文件，
 * 直接 `loadFile` 会白屏；打包后则走磁盘上的 `out/renderer`。
 * 返回值以 `http` 开头表示要用 `loadURL`，否则用 `loadFile`。
 */
export function rendererEntryPath(file: string): string {
  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (!devServerUrl) return rendererPath(file)
  const base = devServerUrl.endsWith('/') ? devServerUrl : `${devServerUrl}/`
  return new URL(file, base).toString()
}