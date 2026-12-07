import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import type { StudentStatus } from '../../preload'

const STATE_LABEL: Record<string, string> = {
  idle: '未连接',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  error: '连接异常',
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export default function Panel(): JSX.Element {
  const [status, setStatus] = useState<StudentStatus | null>(null)
  const [teacherIp, setTeacherIp] = useState('')
  const [studentNo, setStudentNo] = useState('')
  const [seat, setSeat] = useState('')
  const [name, setName] = useState('')
  const [saved, setSaved] = useState(false)
  const [searchRequested, setSearchRequested] = useState(false)
  /** 用户是否手动改过输入框；改过就不再被自动发现的结果覆盖 */
  const [ipDirty, setIpDirty] = useState(false)
  const [homeworkBusy, setHomeworkBusy] = useState(false)
  const [fileMessage, setFileMessage] = useState('')

  useEffect(() => {
    void window.lanclass.getStatus().then((next) => {
      setStatus(next)
      setTeacherIp(next.teacherIp ?? '')
      setStudentNo(next.studentNo ?? '')
      setSeat(next.seat ?? '')
      setName(next.name ?? '')
    })
    return window.lanclass.onStatus((next) => setStatus(next))
  }, [])

  // 自动搜索/自动发现换了教师机地址时同步到输入框（用户正在输入时不打扰）
  useEffect(() => {
    if (ipDirty) return
    if (status?.teacherIp) setTeacherIp(status.teacherIp)
  }, [status?.teacherIp, ipDirty])

  const connected = status?.connected ?? false
  const searching = status?.searching ?? false

  async function applyTeacher(): Promise<void> {
    const next = await window.lanclass.setTeacher(teacherIp.trim())
    setStatus(next)
    setIpDirty(false)
  }

  async function runSearch(): Promise<void> {
    setSearchRequested(true)
    try {
      const next = await window.lanclass.searchTeacher()
      setStatus(next)
      if (next.teacherIp) {
        setTeacherIp(next.teacherIp)
        setIpDirty(false)
      }
    } finally {
      setSearchRequested(false)
    }
  }

  async function applyConfig(): Promise<void> {
    const next = await window.lanclass.setConfig({ name, studentNo, seat })
    setStatus(next)
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  /** 选择并提交作业；结果只在本地区域提示，不打断其它操作 */
  async function submitHomework(): Promise<void> {
    setHomeworkBusy(true)
    setFileMessage('')
    try {
      const result = await window.lanclass.pickHomework()
      setFileMessage(result.ok ? `已提交 ${result.uploaded} 个文件` : (result.reason ?? '提交失败'))
    } finally {
      setHomeworkBusy(false)
    }
  }

  const transfer = status?.transfer ?? null
  const received = status?.received ?? null
  const homework = status?.homework ?? null
  const transferPercent =
    transfer && transfer.total > 0
      ? Math.min(100, Math.round((transfer.received / transfer.total) * 100))
      : 0

  return (
    <div className="panel">
      <header className="panel__header">
        <span className="panel__logo">🖥</span>
        <div>
          <h1>局域网电子教室</h1>
          <span>学生端</span>
        </div>
        <span className={`badge ${connected ? 'badge--ok' : 'badge--warn'}`}>
          {STATE_LABEL[status?.state ?? 'idle'] ?? status?.state}
        </span>
      </header>

      <section className="panel__section">
        <h2>本机信息</h2>
        <dl className="kv">
          <dt>计算机名</dt>
          <dd>{status?.hostname ?? '—'}</dd>
          <dt>本机 IP</dt>
          <dd>{status?.ip ?? '—'}</dd>
          <dt>Agent 版本</dt>
          <dd>{status?.version ?? '—'}</dd>
          <dt>教师机</dt>
          <dd>{status?.teacherIp || status?.autoTeacherIp || '未指定（自动搜索中）'}</dd>
        </dl>
      </section>

      <section className="panel__section">
        <h2>座位信息</h2>
        <div className="field">
          <label>学号</label>
          <input
            value={studentNo}
            placeholder="选填"
            onChange={(event) => setStudentNo(event.target.value)}
          />
        </div>
        <div className="field">
          <label>座位号</label>
          <input
            value={seat}
            placeholder="选填"
            onChange={(event) => setSeat(event.target.value)}
          />
        </div>
        <div className="field">
          <label>显示名</label>
          <input
            value={name}
            placeholder="默认为计算机名"
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <button type="button" className="btn btn--primary btn--block" onClick={() => void applyConfig()}>
          {saved ? '已保存' : '保存'}
        </button>
      </section>

      <section className="panel__section">
        <h2>文件与作业</h2>

        {transfer ? (
          <div className="transfer">
            <div className="transfer__label">
              <span>
                {transfer.direction === 'down' ? '接收中' : '提交中'}：{transfer.label}
              </span>
              <span>
                {formatBytes(transfer.received)} / {formatBytes(transfer.total)}
              </span>
            </div>
            <div className="transfer__bar">
              <div className="transfer__fill" style={{ width: `${transferPercent}%` }} />
            </div>
          </div>
        ) : null}

        {received ? (
          <div className="file-row">
            <div className="file-row__body">
              <div className="file-row__title">已接收「{received.title}」</div>
              <p className="hint">
                {received.count} 个文件 · {received.dir}
              </p>
            </div>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => void window.lanclass.openReceiveFolder()}
            >
              打开
            </button>
          </div>
        ) : null}

        {homework ? (
          <>
            <p className="hint">教师正在收集作业：{homework.title}</p>
            <button
              type="button"
              className="btn btn--primary btn--block"
              disabled={homeworkBusy || transfer !== null}
              onClick={() => void submitHomework()}
            >
              {homeworkBusy ? '提交中…' : '选择文件并提交'}
            </button>
            {fileMessage ? <p className="hint">{fileMessage}</p> : null}
          </>
        ) : received ? null : (
          <p className="hint">
            教师分发文件后会保存在「文档\局域网电子教室\接收文件」。没有待提交的作业。
          </p>
        )}
      </section>

      <section className="panel__section">
        <h2>教师机地址</h2>
        <div className="field field--row">
          <input
            value={teacherIp}
            placeholder="例如 192.168.1.10，留空则自动发现"
            onChange={(event) => {
              setTeacherIp(event.target.value)
              setIpDirty(true)
            }}
          />
          <button type="button" className="btn" onClick={() => void applyTeacher()}>
            连接
          </button>
        </div>

        <button
          type="button"
          className="btn btn--ghost btn--block"
          onClick={() => void runSearch()}
          disabled={searching || searchRequested || connected}
        >
          {searching ? '正在搜索…' : '自动搜索教师机'}
        </button>

        <button
          type="button"
          className="btn btn--ghost btn--block"
          onClick={() => void window.lanclass.openLogs()}
        >
          打开日志目录
        </button>

        {searching ? (
          <div className="search">
            <div className="search__bar">
              <div
                className="search__fill"
                style={{
                  width: `${
                    (status?.searchTotal ?? 0) > 0
                      ? Math.round(((status?.searchScanned ?? 0) / (status?.searchTotal ?? 1)) * 100)
                      : 0
                  }%`,
                }}
              />
            </div>
            <p className="hint">
              正在扫描 {status?.searchSubnet || '本机网段'} · {status?.searchScanned ?? 0}/
              {status?.searchTotal ?? 0}
            </p>
          </div>
        ) : (
          <p className="hint">
            同一局域网内通常无需填写。自动发现依赖 UDP 广播，若被防火墙或交换机拦掉，
            点「自动搜索教师机」会逐个探测本机所在网段，只要教师机在线就能找到。
          </p>
        )}

        {!searching && !connected && (status?.searchFailed ?? false) ? (
          <p className="hint hint--warn">
            扫完本机网段仍未找到教师机。请确认：教师机已启动、两台机器在同一网段、
            教师机防火墙已放行 7001/7002（TCP）与 7003（UDP）。
          </p>
        ) : null}
      </section>

      {status?.broadcastActive ? (
        <div className="panel__notice">正在接收教师机屏幕广播</div>
      ) : null}

      {status?.locked ? (
        <div className="panel__notice panel__notice--lock">
          {status.lockMode === 'guard' ? '未检测到教师机，已进入保护锁定' : '考试锁定已开启'}
        </div>
      ) : null}
    </div>
  )
}
