import type { JSX } from 'react'
import type { StudentDevice } from '@lanclass/shared'

interface Props {
  devices: StudentDevice[]
  selected: Set<string>
  monitoring: Set<string>
  /** 正在被接管的设备（同一时刻只允许一台） */
  controlTarget: string | null
  /** 广播是否进行中；配合 `broadcastTargets` 标出正在接收画面的机器 */
  broadcasting: boolean
  /** 当前广播目标；空集表示全部在线 */
  broadcastTargets: Set<string>
  /** 全班监看是否开启：此时所有在线机器都在墙上，「查看」变成「放大」 */
  wallMode: boolean
  /** 墙里正在放大的那台 */
  wallFocus: string | null
  onToggleSelect: (deviceId: string) => void
  onToggleMonitor: (deviceId: string) => void
  onToggleControl: (deviceId: string) => void
}

function statusText(device: StudentDevice): string {
  switch (device.status) {
    case 'online':
      return '在线'
    case 'locked':
      return '已锁定'
    case 'busy':
      return '使用中'
    default:
      return '离线'
  }
}

export function DeviceList({
  devices,
  selected,
  monitoring,
  controlTarget,
  broadcasting,
  broadcastTargets,
  wallMode,
  wallFocus,
  onToggleSelect,
  onToggleMonitor,
  onToggleControl,
}: Props): JSX.Element {
  if (devices.length === 0) {
    return (
      <div className="device-list__empty">
        <div className="device-list__empty-icon">🖥</div>
        <p>暂无学生机接入</p>
        <span>请确认学生端已启动，并处于同一局域网</span>
      </div>
    )
  }

  return (
    <ul className="device-list">
      {devices.map((device) => {
        const offline = device.status === 'offline'
        const receiving =
          broadcasting && !offline && (broadcastTargets.size === 0 || broadcastTargets.has(device.id))
        /** 这台已经在回传画面：手动查看，或处于全班监看（只要在线就有画面） */
        const watching = monitoring.has(device.id) || (wallMode && !offline)
        const focused = wallMode && wallFocus === device.id
        const monitorLabel = wallMode ? (focused ? '返回' : '放大') : watching ? '停止' : '查看'
        return (
          <li key={device.id} className={`device-item${offline ? ' is-offline' : ''}`}>
            <label
              className="device-item__check"
              title="勾选后：屏幕广播、终端命令、作业下发都只作用于选中的机器"
            >
              <input
                type="checkbox"
                checked={selected.has(device.id)}
                disabled={offline}
                onChange={() => onToggleSelect(device.id)}
              />
            </label>
            <div className="device-item__body">
              <div className="device-item__title">
                <span className={`dot dot--${device.status}`} />
                <span className="device-item__name">{device.name}</span>
                <span className="device-item__status">{statusText(device)}</span>
                {receiving ? (
                  <span className="device-item__cast" title="正在接收屏幕广播">
                    广播
                  </span>
                ) : null}
              </div>
              <div className="device-item__meta">
                {device.studentNo ? `学号 ${device.studentNo} · ` : ''}
                {device.ip} · {device.screen.width}×{device.screen.height}
              </div>
            </div>
            <div className="device-item__actions">
              <button
                type="button"
                className={`device-item__monitor${watching ? ' is-active' : ''}`}
                disabled={offline}
                title={
                  wallMode
                    ? focused
                      ? '返回全班监看'
                      : '在墙里放大查看这一台'
                    : watching
                      ? '停止查看该机画面'
                      : '查看该机画面'
                }
                onClick={() => onToggleMonitor(device.id)}
              >
                {monitorLabel}
              </button>
              <button
                type="button"
                className={`device-item__control${controlTarget === device.id ? ' is-active' : ''}`}
                disabled={offline || !watching}
                title={controlTarget === device.id ? '交还控制权' : '接管这台机器的键鼠'}
                onClick={() => onToggleControl(device.id)}
              >
                {controlTarget === device.id ? '交还' : '接管'}
              </button>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
