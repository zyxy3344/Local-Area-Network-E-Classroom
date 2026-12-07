import { useEffect, useState } from 'react'
import type { JSX } from 'react'

type LockMode = 'exam' | 'guard'

const TEXT: Record<LockMode, { icon: string; title: string; detail: string }> = {
  exam: {
    icon: '🔒',
    title: '考试进行中',
    detail: '本机已锁定，请等待教师解除。',
  },
  guard: {
    icon: '📡',
    title: '未检测到教师机',
    detail: '本机已进入保护锁定，教师机启动并连接后自动解除。',
  },
}

/** 锁定遮罩页：只显示状态与时钟，不提供任何退出入口 */
export default function LockView(): JSX.Element {
  const [now, setNow] = useState(() => new Date())
  const [mode, setMode] = useState<LockMode>('exam')

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    const off = window.lanclass.onLockMode((next) => setMode(next))
    return () => off()
  }, [])

  const pad = (value: number) => value.toString().padStart(2, '0')
  const text = TEXT[mode] ?? TEXT.exam

  return (
    <div className="lock">
      <div className="lock__card">
        <div className="lock__icon">{text.icon}</div>
        <h1>{text.title}</h1>
        <p>{text.detail}</p>
        <div className="lock__clock">
          {pad(now.getHours())}:{pad(now.getMinutes())}:{pad(now.getSeconds())}
        </div>
      </div>
    </div>
  )
}