import { existsSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 递归删除目录。
 *
 * 直接用 fs.rmSync({recursive:true}) 在这台机器上会出现「文件删掉了但目录还在」
 * 的情况（Windows 对含中文的路径处理目录删除时偶发失效），
 * 因此这里手动自底向上删除：先删文件，再删空目录。
 */
function removeRecursive(target) {
  if (!existsSync(target)) return
  const stat = statSync(target)
  if (!stat.isDirectory()) {
    unlinkSync(target)
    return
  }
  for (const entry of readdirSync(target)) {
    removeRecursive(join(target, entry))
  }
  rmdirSync(target)
}

/** 清理构建产物与打包输出 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const targets = [
  'packages/shared/dist',
  'packages/teacher/out',
  'packages/teacher/release',
  'packages/student/out',
  'packages/student/release',
]

for (const target of targets) {
  const path = join(root, target)
  try {
    removeRecursive(path)
    console.log(`cleaned ${target}`)
  } catch (err) {
    console.error(`failed to clean ${target}: ${err.message}`)
    process.exitCode = 1
  }
}
