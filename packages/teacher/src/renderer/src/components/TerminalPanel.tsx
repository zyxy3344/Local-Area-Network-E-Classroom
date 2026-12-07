import { useCallback, useMemo, useState } from 'react'
import type { JSX } from 'react'
import type { StudentDevice } from '@lanclass/shared'
import type { CommandResultPayload } from '../../../preload/index'

interface Props {
  devices: StudentDevice[]
  /** 侧边栏已选中的学生机；为空表示所有在线学生机 */
  selected: string[]
  onlineCount: number
  results: CommandResultPayload[]
  /** requestId -> 命令行，用于结果列表展示 */
  commands: Record<string, string>
  onExec: (
    command: string,
    timeoutMs: number,
  ) => Promise<{ ok: boolean; reason?: string; sent: number; requestId?: string }>
  onClearResults: () => void
  onClose: () => void
  onToast: (message: string) => void
}

interface QuickAction {
  label: string
  command: string
  /** 有值时先弹确认框 */
  confirm?: string
}

/** 只读的信息类命令，点一下就能跑 */
const INFO_ACTIONS: QuickAction[] = [
  {
    label: '系统信息',
    command:
      'Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,LastBootUpTime | Format-List',
  },
  {
    label: '磁盘空间',
    command:
      "Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{n='已用GB';e={[math]::Round($_.Used/1GB,1)}},@{n='可用GB';e={[math]::Round($_.Free/1GB,1)}} | Format-Table -AutoSize",
  },
  { label: 'IP 配置', command: 'ipconfig' },
  {
    label: '前 10 进程',
    command:
      'Get-Process | Sort-Object CPU -Descending | Select-Object -First 10 Name,Id,CPU | Format-Table -AutoSize',
  },
]

/** 倒计时上限：1 小时，超过就没意义了 */
const MAX_POWER_DELAY_SEC = 3600

/**
 * 用户输入的网址 -> 规范化的 http(s) 地址。
 *
 * 只放行 http/https：`Start-Process` 能起任何注册过的协议（`file:`、`ms-settings:`
 * 甚至自定义协议），教师端输入框不该变成「在 30 台机器上执行任意协议」的入口。
 */
function normalizeUrl(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  // 带协议但不是 http(s)（ftp://、file:// …）直接拒绝，不做「补 https」的猜测
  if (hasScheme && !/^https?:\/\//i.test(text)) return null
  const withScheme = hasScheme ? text : `https://${text}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

/** PowerShell 单引号字符串字面量：内部单引号写两遍 */
function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`
}

/**
 * 生成带倒计时的电源命令。
 *
 * `shutdown /t N` 会让学生机弹出 Windows 自带的倒计时提示（「Windows 将在一分钟内
 * 关闭」），学生有时间保存作业；`/c` 附带一句中文提示，说明是谁要求的、还剩多久。
 * 秒数为 0 时不带提示语，直接执行。
 */
function powerCommand(mode: 'shutdown' | 'restart', seconds: number): string {
  const flag = mode === 'shutdown' ? '/s' : '/r'
  const action = mode === 'shutdown' ? '关机' : '重启'
  if (seconds <= 0) return `shutdown ${flag} /t 0`
  return `shutdown ${flag} /t ${seconds} /c "老师要求：${seconds} 秒后${action}，请及时保存"`
}

function deviceLabel(devices: StudentDevice[], deviceId: string | null): string {
  if (!deviceId) return '未知设备'
  const device = devices.find((item) => item.id === deviceId)
  if (!device) return deviceId
  return device.studentNo ? `${device.studentNo} ${device.name}` : device.name
}

function statusClass(result: CommandResultPayload): string {
  if (result.ok) return 'term-result--ok'
  return 'term-result--fail'
}

/** 终端管理面板（M5） */
export function TerminalPanel({
  devices,
  selected,
  onlineCount,
  results,
  commands,
  onExec,
  onClearResults,
  onClose,
  onToast,
}: Props): JSX.Element {
  const [command, setCommand] = useState('')
  const [timeoutSec, setTimeoutSec] = useState(15)
  const [webUrl, setWebUrl] = useState('')
  /** 关机/重启的倒计时秒数；0 = 立即执行 */
  const [powerDelay, setPowerDelay] = useState(60)
  const [busy, setBusy] = useState(false)
  const [lastSent, setLastSent] = useState<{ requestId: string; sent: number } | null>(null)

  const targetLabel =
    selected.length > 0 ? `已选 ${selected.length} 台` : `所有在线学生机（${onlineCount} 台）`

  const run = useCallback(
    (text: string, confirmed = false, confirmText?: string) => {
      const script = text.trim()
      if (!script || busy) return
      if (!confirmed && confirmText && !window.confirm(confirmText)) return

      const seconds = Math.min(60, Math.max(1, Math.round(timeoutSec) || 15))
      setBusy(true)
      void onExec(script, seconds * 1000)
        .then((result) => {
          if (!result.ok) {
            onToast(`命令未下发：${result.reason ?? '未知错误'}`)
            return
          }
          if (result.requestId) {
            setLastSent({ requestId: result.requestId, sent: result.sent })
          }
          onToast(`已下发到 ${result.sent} 台学生机，等待结果…`)
        })
        .finally(() => setBusy(false))
    },
    [busy, timeoutSec, onExec, onToast],
  )

  /** 在目标学生机上用默认浏览器打开网址 */
  const openWeb = useCallback(() => {
    const url = normalizeUrl(webUrl)
    if (!url) {
      onToast('请输入有效网址（只支持 http / https）')
      return
    }
    run(`Start-Process ${psQuote(url)}`)
  }, [webUrl, run, onToast])

  /** 倒计时秒数：限制 0~3600，非法输入按 0（立即执行）处理 */
  const delaySec = Math.min(MAX_POWER_DELAY_SEC, Math.max(0, Math.round(powerDelay) || 0))

  /** 最近一次下发的结果返回进度 */
  const latest = useMemo(() => {
    if (!lastSent) return null
    const returned = results.filter((item) => item.requestId === lastSent.requestId)
    return { returned: returned.length, sent: lastSent.sent }
  }, [lastSent, results])

  return (
    <div className="modal">
      <div className="modal__backdrop" onClick={onClose} />
      <div className="modal__panel terminal">
        <header className="records__header">
          <div>
            <h2>终端管理</h2>
            <p className="records__sub">
              命令以学生账户权限运行，不提权；单条输出最多 64 KB，默认超时 15 秒。
            </p>
          </div>
          <div className="records__actions">
            <button type="button" className="btn btn--ghost" onClick={onClearResults}>
              清空结果
            </button>
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        <div className="terminal__body">
          <section>
            <div className="terminal__row">
              <input
                className="lock-settings__input terminal__input"
                placeholder="PowerShell 命令，例如 Get-Process 或 cmd /c dir C:\\"
                value={command}
                onChange={(event) => setCommand(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') run(command)
                }}
              />
              <label className="terminal__timeout">
                超时
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={timeoutSec}
                  onChange={(event) => setTimeoutSec(Number(event.target.value))}
                />
                秒
              </label>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || command.trim().length === 0}
                onClick={() => run(command)}
              >
                {busy ? '发送中…' : '执行'}
              </button>
            </div>
            <p className="files__targets">目标：{targetLabel}</p>

            <div className="terminal__quick">
              <span className="terminal__quick-label">网页</span>
              <input
                className="lock-settings__input terminal__web"
                placeholder="输入网址，例如 www.example.com"
                value={webUrl}
                onChange={(event) => setWebUrl(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') openWeb()
                }}
              />
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={busy || webUrl.trim().length === 0}
                onClick={openWeb}
                title="在目标学生机上用默认浏览器打开该网址"
              >
                打开网页
              </button>
              <span className="terminal__hint">默认浏览器打开，只支持 http / https</span>
            </div>

            <div className="terminal__quick">
              <span className="terminal__quick-label">常用</span>
              {INFO_ACTIONS.map((action) => (
                <button
                  key={action.label}
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busy}
                  onClick={() => run(action.command, true)}
                >
                  {action.label}
                </button>
              ))}
            </div>

            <div className="terminal__quick">
              <span className="terminal__quick-label">电源</span>
              <label className="terminal__timeout" title="0 表示立即执行；倒计时期间学生机显示 Windows 关机提示">
                倒计时
                <input
                  type="number"
                  min={0}
                  max={MAX_POWER_DELAY_SEC}
                  step={10}
                  value={powerDelay}
                  onChange={(event) => setPowerDelay(Number(event.target.value))}
                />
                秒
              </label>
              <button
                type="button"
                className="btn btn--warning btn--sm"
                disabled={busy}
                onClick={() => run('shutdown /l', false, '确定让目标学生机注销当前用户吗？')}
              >
                注销
              </button>
              <button
                type="button"
                className="btn btn--warning btn--sm"
                disabled={busy}
                onClick={() =>
                  run(
                    powerCommand('restart', delaySec),
                    false,
                    `确定让目标学生机在 ${delaySec} 秒后重启吗？未保存的工作会丢失。`,
                  )
                }
              >
                重启
              </button>
              <button
                type="button"
                className="btn btn--warning btn--sm"
                disabled={busy}
                onClick={() =>
                  run(
                    powerCommand('shutdown', delaySec),
                    false,
                    `确定让目标学生机在 ${delaySec} 秒后关机吗？未保存的工作会丢失。`,
                  )
                }
              >
                关机
              </button>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={busy}
                onClick={() => run('shutdown /a')}
                title="撤销正在倒计时的关机/重启"
              >
                取消关机
              </button>
            </div>
          </section>

          <section className="terminal__results-block">
            <div className="terminal__results-head">
              <h3>执行结果</h3>
              {latest ? (
                <span>
                  最近一轮已返回 {latest.returned}/{latest.sent} 台
                </span>
              ) : null}
            </div>

            {results.length === 0 ? (
              <p className="records__empty files__empty">还没有执行过命令</p>
            ) : (
              <div className="terminal__results">
                {results.map((result, index) => (
                  <details
                    key={`${result.requestId}-${result.deviceId ?? 'unknown'}-${index}`}
                    className={`term-result ${statusClass(result)}`}
                    open={index === 0}
                  >
                    <summary>
                      <span className="term-result__device">
                        {deviceLabel(devices, result.deviceId)}
                      </span>
                      <span className="term-result__meta">
                        {result.ok ? '成功' : '失败'} · {result.durationMs} ms · 退出码{' '}
                        {result.exitCode ?? '—'}
                        {result.truncated ? ' · 输出已截断' : ''}
                      </span>
                    </summary>
                    <p className="term-result__cmd">
                      {commands[result.requestId] ?? `请求 ${result.requestId}`}
                    </p>
                    <pre className="term-result__output">
                      {result.output || result.error || '(无输出)'}
                    </pre>
                  </details>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}