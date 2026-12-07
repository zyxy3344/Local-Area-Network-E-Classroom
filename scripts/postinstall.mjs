import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 安装后补齐 Electron 运行时二进制。
 *
 * Electron 的 postinstall 在部分网络环境下会静默失败（dist 目录建好但没有
 * 可执行文件）。这里显式再跑一次，并强制走国内镜像。
 */
const electronDir = join(process.cwd(), 'node_modules', 'electron')
const installScript = join(electronDir, 'install.js')

if (!existsSync(installScript)) {
  process.exit(0)
}

const env = {
  ...process.env,
  ELECTRON_MIRROR:
    process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR:
    process.env.ELECTRON_BUILDER_BINARIES_MIRROR ??
    'https://npmmirror.com/mirrors/electron-builder-binaries/',
}

const result = spawnSync(process.execPath, [installScript], { stdio: 'inherit', env })
process.exit(result.status ?? 0)
