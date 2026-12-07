import { execFile } from 'node:child_process'
import type { CmdResultData } from '@lanclass/shared'

/** 单条命令的输出上限：超过就截断，避免几十 MB 的 stdout 把控制通道压垮 */
const MAX_OUTPUT_CHARS = 64 * 1024
/** 命令文本上限，防止误粘贴一大段脚本进来 */
const MAX_COMMAND_CHARS = 2000
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 60_000

function clip(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false }
  return { text: `${text.slice(0, MAX_OUTPUT_CHARS)}\n…（输出已截断）`, truncated: true }
}

function clampTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 15_000
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(value)))
}

/**
 * 在学生机上执行一条 PowerShell 命令（M5 终端管理）。
 *
 * 关键取舍：
 *   - 用 `-EncodedCommand`（UTF-16LE + base64）传脚本，中文、引号、换行都不需要转义；
 *   - 先固定输出编码为 UTF-8，否则中文系统的重定向输出是 GBK，教师端会看到乱码；
 *   - `$ProgressPreference='SilentlyContinue'` 把 PowerShell 的进度流（会以 CLIXML
 *     写进 stderr）关掉，否则每条命令都会带一段「正在准备首次使用模块」的噪音；
 *   - `windowsHide` 不弹黑框，`timeout` 到点杀进程，`maxBuffer` 防止内存被刷爆。
 *
 * 命令以当前学生账户权限运行，不会提权；需要管理员的命令会返回失败原因。
 */
export function runTerminalCommand(
  requestId: string,
  command: string,
  timeoutMs?: number,
): Promise<CmdResultData> {
  const startedAt = Date.now()
  const script = command.trim()

  if (!script) {
    return Promise.resolve({
      requestId,
      ok: false,
      exitCode: null,
      durationMs: 0,
      error: '命令为空',
    })
  }
  if (script.length > MAX_COMMAND_CHARS) {
    return Promise.resolve({
      requestId,
      ok: false,
      exitCode: null,
      durationMs: 0,
      error: `命令过长（最多 ${MAX_COMMAND_CHARS} 字符）`,
    })
  }

  const ms = clampTimeout(timeoutMs)
  const wrapped =
    "$ProgressPreference='SilentlyContinue'; " +
    '$OutputEncoding=[System.Text.Encoding]::UTF8; ' +
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
    script
  const encoded = Buffer.from(wrapped, 'utf16le').toString('base64')

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encoded,
      ],
      {
        windowsHide: true,
        timeout: ms,
        encoding: 'buffer',
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const durationMs = Date.now() - startedAt
        const out = clip(stdout.toString('utf8').replace(/\s+$/, ''))
        const errText = clip(stderr.toString('utf8').replace(/\s+$/, ''))

        // execFile 的错误对象上 code 只有在进程正常退出且非 0 时才是 number；
        // 超时被杀时 killed=true、signal=SIGTERM。
        const failure = err as
          | (Error & { code?: number | string; killed?: boolean; signal?: string })
          | null
        const timedOut = failure?.killed === true || failure?.signal === 'SIGTERM'
        const exitCode =
          typeof failure?.code === 'number' ? failure.code : failure ? null : 0
        const ok = !failure || exitCode === 0

        let error: string | undefined
        if (timedOut) error = `命令执行超时（${ms} ms），已终止`
        else if (!ok) error = errText.text || `进程退出码 ${exitCode ?? '未知'}`

        resolve({
          requestId,
          ok,
          exitCode,
          durationMs,
          ...(out.text ? { output: out.text } : {}),
          ...(error ? { error } : {}),
          ...(out.truncated || errText.truncated ? { truncated: true } : {}),
        })
      },
    )
  })
}