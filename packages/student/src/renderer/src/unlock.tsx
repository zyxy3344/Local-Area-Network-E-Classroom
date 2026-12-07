import { useState } from 'react'
import type { JSX } from 'react'

/**
 * 应急解锁 / 退出验证窗口。
 *
 * 两种用途共用同一个页面：
 *   - `--unlock`：教师端不在、学生机被保护锁锁住时的应急解锁；
 *   - 托盘「退出」：打包版校验教师设置的退出密码。
 * 密码由教师在教师端设置，本机只保存 PBKDF2 结果。
 */
export default function UnlockView(): JSX.Element {
  const quit = new URLSearchParams(window.location.search).get('purpose') === 'quit'
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)

  const submit = async (): Promise<void> => {
    if (busy || done) return
    if (!password) {
      setError(quit ? '请输入退出密码' : '请输入解锁密码')
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await window.lanclass.submitUnlockPassword(password)
      if (result.ok) {
        setDone(true)
      } else {
        setError(result.reason ?? (quit ? '退出失败' : '解锁失败'))
        setPassword('')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : quit ? '退出失败' : '解锁失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="unlock">
      <div className="unlock__card">
        <div className="unlock__icon">{done ? '✅' : quit ? '🚪' : '🔓'}</div>
        <h1>{done ? (quit ? '验证通过' : '已解锁') : quit ? '退出验证' : '应急解锁'}</h1>
        {done ? (
          <p className="unlock__hint">
            {quit ? '密码校验通过，程序即将退出。' : '本机已解除锁定，程序即将退出。'}
          </p>
        ) : (
          <>
            <p className="unlock__hint">
              {quit
                ? '输入教师设置的退出密码，验证后学生端将退出。'
                : '输入教师设置的解锁密码，本机将退出并解除锁定。'}
            </p>
            <input
              className="unlock__input"
              type="password"
              autoFocus
              value={password}
              placeholder={quit ? '退出密码' : '解锁密码'}
              onChange={(event) => {
                setPassword(event.target.value)
                setError('')
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submit()
              }}
            />
            {error ? <p className="unlock__error">{error}</p> : null}
            <div className="unlock__actions">
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={() => void submit()}
              >
                {busy ? '校验中…' : quit ? '退出' : '解锁'}
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => window.lanclass.closeUnlock()}
              >
                取消
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
