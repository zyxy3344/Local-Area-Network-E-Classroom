import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/**
 * 同时启动教师端与学生端的开发服务器。
 *
 * 不依赖 concurrently 之类的额外包，也避免 Windows 上 cmd 的 `&` 行为差异。
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const targets = [
  { name: 'teacher', cwd: join(root, 'packages', 'teacher'), color: '\x1b[36m' },
  { name: 'student', cwd: join(root, 'packages', 'student'), color: '\x1b[35m' },
]

const children = []
let shuttingDown = false

for (const target of targets) {
  // 优先复用当前 npm 的 cli 入口（用 node 直接执行，避开 Windows 的 .cmd 转义问题）
  const npmCli = process.env['npm_execpath']
  const useNode = Boolean(npmCli)
  const command = useNode ? process.execPath : 'npm'
  const args = useNode ? [npmCli, 'run', 'dev'] : ['run', 'dev']

  const child = spawn(command, args, {
    cwd: target.cwd,
    shell: !useNode,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const prefix = `${target.color}[${target.name}]\x1b[0m `
  const forward = (stream, out) => {
    let buffer = ''
    stream.on('data', (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) out.write(`${prefix}${line}\n`)
    })
  }
  forward(child.stdout, process.stdout)
  forward(child.stderr, process.stderr)

  child.on('exit', (code) => {
    if (shuttingDown) return
    process.stdout.write(`${prefix}进程退出 (code=${code})\n`)
    shutdown(code ?? 0)
  })

  children.push(child)
}

function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of children) {
    child.kill()
  }
  process.exit(code)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
