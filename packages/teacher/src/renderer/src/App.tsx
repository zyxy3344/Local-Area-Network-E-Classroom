import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { StudentDevice, FileHubSnapshot } from '@lanclass/shared'
import type { FirewallStatusPayload, RecordingEntryPayload, CommandResultPayload } from '../../preload/index'
import { BroadcastBar, type BroadcastPreset } from './components/BroadcastBar'
import { BroadcastPreview } from './components/BroadcastPreview'
import { DeviceCanvas } from './components/DeviceCanvas'
import { DeviceList } from './components/DeviceList'
import { FilePanel } from './components/FilePanel'
import { RecordsPanel } from './components/RecordsPanel'
import { TerminalPanel } from './components/TerminalPanel'
import { broadcastStore } from './stores/broadcastStore'
import { frameStore } from './stores/frameStore'

interface TeacherInfo {
  id: string
  name: string
  hostname: string
  ip: string
  os: string
  version: string
}

/** 监考画面画质档位（`control` 是接管专用的高帧率档） */
type MonitorPreset =
  | 'detail'
  | 'monitor'
  | 'monitorGrid'
  | 'high'
  | 'control'
  | 'wall'
  | 'wallLite'
  | 'wallIdle'

/** 全班监看墙：超过这个在线数就换更低一档，控制教师机解码量 */
const WALL_LITE_THRESHOLD = 30

/**
 * 窗口隐藏多久之后才把墙降到 1fps。
 *
 * 立刻降档会让「切去 PPT 看一眼再切回来」变成全班重启采集（每次 0.3~0.8 秒黑屏），
 * 所以给一个缓冲：真正没人看超过 20 秒才降。
 */
const PAGE_HIDE_GRACE_MS = 20_000

/** 墙模式排序：学号优先（按数字比较），其次名称 */
function compareDevices(a: StudentDevice, b: StudentDevice): number {
  const an = a.studentNo?.trim() ?? ''
  const bn = b.studentNo?.trim() ?? ''
  if (an || bn) {
    if (!an) return 1
    if (!bn) return -1
    const diff = an.localeCompare(bn, 'zh-CN', { numeric: true })
    if (diff !== 0) return diff
  }
  return a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
}

/**
 * 按当前监看数量选画质。
 *
 * 以前所有监看一律用 320×240 的缩略图档，单机看大图时糊得没法看清字。
 * 现在单机（或接管中）给足分辨率，多机并列时再逐级降档，避免 30 台同时
 * 回传高清把教师机带宽和 CPU 打满。
 *
 * 接管单独走 `control` 档：它要的是「跟手」，不是分辨率。
 * 1080p@10fps 的观感是鼠标一卡一卡；1600×900@20fps 才是能干活的手感。
 */
function monitorPresetFor(count: number, interactive: boolean): MonitorPreset {
  if (interactive) return 'control'
  if (count <= 1) return 'detail'
  if (count <= 4) return 'monitor'
  return 'monitorGrid'
}

export default function App(): JSX.Element {
  const [devices, setDevices] = useState<StudentDevice[]>([])
  const [teacher, setTeacher] = useState<TeacherInfo | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [monitoring, setMonitoring] = useState<Set<string>>(new Set())
  const [controlTarget, setControlTarget] = useState<string | null>(null)
  /** 全班监看墙：所有在线学生机自动回传低帧率缩略图 */
  const [wallMode, setWallMode] = useState(false)
  /** 墙里点开的那一台（放大查看，null = 看全班） */
  const [wallFocus, setWallFocus] = useState<string | null>(null)
  /**
   * 教师端窗口是否可见（最小化/切到别的程序时为 false）。
   *
   * 没人看着墙的时候，学生机照常 2~3fps 回传就是白烧 CPU 和网络；
   * 这里把档位降到 1fps。换档会重启一次学生机采集（0.3~0.8 秒），
   * 但只在最小化 / 恢复时各一次，代价远小于整段时间持续解码。
   */
  const [pageVisible, setPageVisible] = useState(() => !document.hidden)
  const [sources, setSources] = useState<{ id: string; name: string }[]>([])
  const [sourceId, setSourceId] = useState<string>('')
  const [preset, setPreset] = useState<BroadcastPreset>('detail')
  const [broadcastActive, setBroadcastActive] = useState(false)
  const [broadcastTargets, setBroadcastTargets] = useState<string[]>([])
  const [lockEnabled, setLockEnabled] = useState(false)
  const [unlockPasswordSet, setUnlockPasswordSet] = useState(false)
  const [lockSettingsOpen, setLockSettingsOpen] = useState(false)
  const [unlockPassword, setUnlockPassword] = useState('')
  const [unlockPasswordConfirm, setUnlockPasswordConfirm] = useState('')
  const [unlockPasswordError, setUnlockPasswordError] = useState('')
  const [unlockPasswordBusy, setUnlockPasswordBusy] = useState(false)
  const [recording, setRecording] = useState({ active: false, durationMs: 0 })
  const [recordsOpen, setRecordsOpen] = useState(false)
  const [records, setRecords] = useState<RecordingEntryPayload[]>([])
  const [recordsLoading, setRecordsLoading] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [filesSnapshot, setFilesSnapshot] = useState<FileHubSnapshot>({
    share: null,
    collection: null,
  })
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [commandResults, setCommandResults] = useState<CommandResultPayload[]>([])
  /** requestId -> 命令行，结果列表里显示这次到底跑了什么 */
  const [commandLog, setCommandLog] = useState<Record<string, string>>({})
  const [toast, setToast] = useState<string | null>(null)
  /** 本机真实网卡的 IPv4 地址，显示在页脚方便学生机手动填 */
  const [localAddresses, setLocalAddresses] = useState<string[]>([])
  /** 防火墙自检结果；null 表示还没查完 */
  const [firewall, setFirewall] = useState<FirewallStatusPayload | null>(null)
  const [firewallBusy, setFirewallBusy] = useState(false)
  const toastTimer = useRef<number | null>(null)

  const showToast = useCallback((message: string) => {
    setToast(message)
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 4000)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
    }
  }, [])

  // 窗口最小化 / 切到后台：等一小会儿再把墙降到挂机档（1fps）
  // 切去 PPT 看一眼马上回来是常见操作，如果立刻换档，学生机会被反复重启采集
  useEffect(() => {
    let timer: number | null = null
    const onChange = (): void => {
      if (document.hidden) {
        timer = window.setTimeout(() => {
          timer = null
          setPageVisible(false)
        }, PAGE_HIDE_GRACE_MS)
      } else {
        if (timer !== null) {
          window.clearTimeout(timer)
          timer = null
        }
        setPageVisible(true)
      }
    }
    document.addEventListener('visibilitychange', onChange)
    return () => {
      document.removeEventListener('visibilitychange', onChange)
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    void window.lanclass.getState().then((state) => {
      setDevices(state.devices)
      setTeacher(state.teacher)
      setBroadcastActive(state.broadcastActive)
      setBroadcastTargets(state.broadcastTargets)
      setMonitoring(new Set(state.monitoring))
      setControlTarget(state.takeover)
      setRecording({ active: state.recording.active, durationMs: state.recording.durationMs })
      setLockEnabled(state.lockEnabled)
      setUnlockPasswordSet(state.unlockPasswordSet)
      setFilesSnapshot(state.files)
    })

    // 真实网卡地址优先展示，虚拟网卡（VMware/Hyper-V）只作补充
    void window.lanclass.getNetworkInfo().then((info) => {
      const real = info.addresses.filter((item) => !item.virtual).map((item) => item.address)
      const pool = real.length > 0 ? real : info.addresses.map((item) => item.address)
      setLocalAddresses([...new Set(pool)])
    })

    const offDevices = window.lanclass.onDevicesChanged((next) => setDevices(next))
    const offFiles = window.lanclass.onFilesChanged((snapshot) => setFilesSnapshot(snapshot))
    const offCmd = window.lanclass.onCommandResult((result) => {
      setCommandResults((prev) => [result, ...prev].slice(0, 100))
    })
    const offFrame = window.lanclass.onMonitorFrame((frame) => {
      frameStore.publish(frame.deviceId, {
        jpeg: frame.jpeg,
        width: frame.width,
        height: frame.height,
      })
    })
    const offState = window.lanclass.onStateChanged((state) => {
      setBroadcastActive(state.broadcastActive)
      setBroadcastTargets(state.broadcastTargets)
      setLockEnabled(state.lockEnabled)
      setUnlockPasswordSet(state.unlockPasswordSet)
      setFilesSnapshot(state.files)
      setRecording((prev) => ({
        active: state.recording.active,
        durationMs: state.recording.active ? Math.max(prev.durationMs, state.recording.durationMs) : 0,
      }))
    })
    const offBroadcast = window.lanclass.onBroadcastFrame((frame) => {
      broadcastStore.publish(frame)
    })
    // 录制因达到时长/体积上限被自动停止
    const offRecorded = window.lanclass.onRecordingResult((result) => {
      if (result.reason === 'limit') {
        showToast(`录像已达上限自动停止（${result.frames} 帧）`)
      }
    })

    void window.lanclass.listSources().then((list) => {
      setSources(list)
      setSourceId((current) => current || list[0]?.id || '')
    })

    // 防火墙自检：没放行 7001/7002 时学生机根本无法连入，而本机自测永远是通的
    void window.lanclass.getFirewallStatus().then(setFirewall)

    return () => {
      offDevices()
      offFiles()
      offCmd()
      offFrame()
      offState()
      offBroadcast()
      offRecorded()
    }
  }, [showToast])

  // 录制中每秒走一次表，避免只靠服务端状态更新导致计时看起来卡住
  useEffect(() => {
    if (!recording.active) return
    const timer = window.setInterval(() => {
      setRecording((prev) => (prev.active ? { ...prev, durationMs: prev.durationMs + 1000 } : prev))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [recording.active])

  const onlineCount = useMemo(
    () => devices.filter((device) => device.status !== 'offline').length,
    [devices],
  )

  /**
   * 广播目标与左侧勾选是否不一致。
   *
   * `broadcastTargets` 为空表示「全部在线」（学生机后续接入也会自动补发
   * `cast.start`），所以空集只有在勾选也为空时才算一致。
   */
  const targetDirty = useMemo(() => {
    if (!broadcastActive) return false
    if (broadcastTargets.length === 0 && selected.size === 0) return false
    if (broadcastTargets.length !== selected.size) return true
    for (const id of selected) if (!broadcastTargets.includes(id)) return true
    return false
  }, [broadcastActive, broadcastTargets, selected])

  const broadcastTargetSet = useMemo(() => new Set(broadcastTargets), [broadcastTargets])

  const monitoredDevices = useMemo(
    () => devices.filter((device) => monitoring.has(device.id)),
    [devices, monitoring],
  )

  /**
   * 全班监看的机器列表：全部学生机，在线的排在前面，各自再按学号排序。
   *
   * 离线的机器留在墙上（灰罩 + 最后画面），老师能一眼看出「哪台掉线了」；
   * 但它们不参与拉流，也不计入画质档的台数。
   */
  const wallDevices = useMemo(() => {
    const all = [...devices].sort(compareDevices)
    return [...all.filter((d) => d.status !== 'offline'), ...all.filter((d) => d.status === 'offline')]
  }, [devices])

  /** 墙里真正需要回传画面的机器（在线） */
  const wallOnlineDevices = useMemo(
    () => wallDevices.filter((device) => device.status !== 'offline'),
    [wallDevices],
  )

  /** 墙的画质档：超过阈值自动降一档，避免教师机解码跟不上 */
  const wallPreset: 'wall' | 'wallLite' | 'wallIdle' = !pageVisible
    ? 'wallIdle'
    : wallOnlineDevices.length > WALL_LITE_THRESHOLD
      ? 'wallLite'
      : 'wall'

  /**
   * 接管时只把被接管的那台铺满舞台。
   *
   * 原来接管期间画面仍然挤在多机网格里：3 台并排时每块只有 1/3 宽，
   * 字看不清、鼠标定位也飘，操作体验完全是「打地鼠」。
   */
  const controlledDevice = useMemo(
    () => (controlTarget ? (devices.find((device) => device.id === controlTarget) ?? null) : null),
    [controlTarget, devices],
  )

  const wallFocusDevice = useMemo(
    () => (wallFocus ? (devices.find((device) => device.id === wallFocus) ?? null) : null),
    [devices, wallFocus],
  )

  /** 舞台显示哪些画面：接管 > 墙内放大 > 全班墙 > 手动查看 */
  const stageDevices = controlledDevice
    ? [controlledDevice]
    : wallMode
      ? wallFocusDevice
        ? [wallFocusDevice]
        : wallDevices
      : monitoredDevices

  /**
   * 当前需要拉流的设备与参数。
   *
   * 三种来源统一到这里，再由下面的 effect 按「每台机器上次下发的参数」增量下发：
   *   - 全班监看：所有在线机器用墙档（广播期间暂停，学生机画面就是广播内容）；
   *   - 手动查看：沿用按数量协商的档位；
   *   - 接管/放大的那一台始终切高清（接管还要关掉画面里的指针）。
   */
  const desiredMonitors = useMemo(() => {
    const map = new Map<string, { preset: MonitorPreset; cursor: 'always' | 'never' }>()

    if (wallMode && !broadcastActive) {
      /*
       * 墙里点开了某一台就只留它：其它格子停流、画面停在最后一帧。
       * 30~60 台同时解码本来就是为了「一屏看全班」，既然已经放大到一台，
       * 继续让其余机器采集纯属浪费学生机 CPU。
       */
      if (wallFocus) {
        if (wallOnlineDevices.some((device) => device.id === wallFocus)) {
          map.set(wallFocus, { preset: 'detail', cursor: 'always' })
        }
      } else {
        for (const device of wallOnlineDevices) {
          map.set(device.id, { preset: wallPreset, cursor: 'always' })
        }
      }
    } else if (!wallMode) {
      const gridPreset = monitorPresetFor(monitoredDevices.length, false)
      for (const device of monitoredDevices) {
        map.set(device.id, { preset: gridPreset, cursor: 'always' })
      }
    }

    const focusId = controlTarget ?? (wallMode ? wallFocus : null)
    if (focusId && devices.some((device) => device.id === focusId)) {
      const interactive = controlTarget === focusId
      map.set(focusId, {
        preset: interactive ? 'control' : 'detail',
        cursor: interactive ? 'never' : 'always',
      })
    }
    return map
  }, [wallMode, broadcastActive, wallOnlineDevices, wallPreset, monitoredDevices, controlTarget, wallFocus, devices])

  /**
   * 按「每台机器上次下发的参数」逐台比对，只有参数真的变了才重发：
   * 采集重启一次要重新 getDisplayMedia（约 0.3~0.8 秒黑屏），
   * 换一台机器监看时不该把已经在看的那些也重启一遍。
   */
  const requestedRef = useRef(new Map<string, string>())
  useEffect(() => {
    for (const [deviceId, spec] of desiredMonitors) {
      const key = `${spec.preset}|${spec.cursor}`
      if (requestedRef.current.get(deviceId) === key) continue
      requestedRef.current.set(deviceId, key)
      void window.lanclass.requestMonitor(deviceId, spec.preset, { cursor: spec.cursor })
    }
    // 不再需要画面的机器要真正停流，否则退出全班监看后学生机还在持续采集
    for (const deviceId of [...requestedRef.current.keys()]) {
      if (desiredMonitors.has(deviceId)) continue
      requestedRef.current.delete(deviceId)
      void window.lanclass.stopMonitor(deviceId)
    }
  }, [desiredMonitors])

  const toggleSelect = useCallback((deviceId: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(deviceId)) next.delete(deviceId)
      else next.add(deviceId)
      return next
    })
  }, [])

  /** 一键勾选全部在线学生机（手工点 30 台太累） */
  const selectAllOnline = useCallback(() => {
    setSelected(new Set(devices.filter((device) => device.status !== 'offline').map((device) => device.id)))
  }, [devices])

  /** 接管 / 交还某台机器的键鼠，同一时刻只允许接管一台 */
  const toggleControl = useCallback(
    (deviceId: string) => {
      if (controlTarget === deviceId) {
        window.lanclass.setTakeover(deviceId, false)
        setControlTarget(null)
        return
      }
      if (controlTarget) window.lanclass.setTakeover(controlTarget, false)
      window.lanclass.setTakeover(deviceId, true)
      setControlTarget(deviceId)
      // 接管的那台也设为墙里的焦点，交还后仍保持放大视图
      setWallFocus(deviceId)
    },
    [controlTarget],
  )

  const toggleMonitor = useCallback(
    (deviceId: string) => {
      // 全班监看模式下，所有在线机器都在墙上，「查看」= 放大/返回
      if (wallMode) {
        if (controlTarget === deviceId) {
          // 正在接管这台：先交还，再退出放大，避免画面「关不掉」
          toggleControl(deviceId)
          setWallFocus(null)
          return
        }
        setWallFocus((prev) => (prev === deviceId ? null : deviceId))
        return
      }
      const isOn = monitoring.has(deviceId)
      if (isOn) {
        setMonitoring((prev) => {
          const next = new Set(prev)
          next.delete(deviceId)
          return next
        })
        // 正在接管的机器被「停止查看」时要把控制权交还，否则学生机
        // 会一直停留在「已接管」状态（遮罩不恢复、防护层也不恢复）
        setControlTarget((current) => {
          if (current !== deviceId) return current
          window.lanclass.setTakeover(deviceId, false)
          return null
        })
        void window.lanclass.stopMonitor(deviceId)
      } else {
        // 画质由上面的 effect 按最终监看数量统一协商，这里只改状态
        setMonitoring((prev) => new Set(prev).add(deviceId))
      }
    },
    [monitoring, wallMode, controlTarget, toggleControl],
  )

  /** 开/关全班监看。关闭后 effect 会自动停掉所有墙档的采集 */
  const toggleWall = useCallback(() => {
    if (wallMode) {
      setWallMode(false)
      setWallFocus(null)
      return
    }
    // 进入墙模式时清掉手动「查看」状态：否则退出墙后这些机器会又被拉起来采集，
    // 与「退出全班监看 = 学生机停止采集」的预期不符
    setMonitoring(new Set())
    setWallMode(true)
  }, [wallMode])

  /** 墙里点开某一台放大；接管别的机器时顺便交还控制权 */
  const focusWallDevice = useCallback(
    (deviceId: string) => {
      if (controlTarget && controlTarget !== deviceId) {
        window.lanclass.setTakeover(controlTarget, false)
        setControlTarget(null)
      }
      setWallFocus((prev) => (prev === deviceId ? null : deviceId))
    },
    [controlTarget],
  )

  const startBroadcast = useCallback(() => {
    const targets = selected.size > 0 ? [...selected] : []
    void window.lanclass.startBroadcast({
      sourceId: sourceId || null,
      preset,
      targets,
    })
  }, [preset, selected, sourceId])

  /**
   * 广播进行中换目标。
   *
   * 走同一个 `cast:start`：主进程会检测目标集合变化，先给全体发 `cast.stop`
   * 再给新目标发 `cast.start`，画质参数没变时采集不会重启，画面不中断。
   */
  const applyBroadcastTargets = useCallback(() => {
    const targets = selected.size > 0 ? [...selected] : []
    void window.lanclass
      .startBroadcast({ sourceId: sourceId || null, preset, targets })
      .then(() => {
        showToast(
          targets.length > 0
            ? `广播目标已改为所选 ${targets.length} 台`
            : '广播目标已改为全部在线学生机',
        )
      })
  }, [preset, selected, sourceId, showToast])

  const stopBroadcast = useCallback(() => {
    void window.lanclass.stopBroadcast()
  }, [])

  /** 开启/解除所有学生机的考试锁定模式 */
  const toggleLock = useCallback(() => {
    const next = !lockEnabled
    void window.lanclass.setLockMode(next).then((state) => {
      setLockEnabled(state.lockEnabled)
      showToast(state.lockEnabled ? '已开启考试模式，学生机已锁定' : '已解除考试模式')
    })
  }, [lockEnabled, showToast])

  /** 保存应急解锁密码（学生机 `--unlock` 时使用） */
  const saveUnlockPassword = useCallback(() => {
    if (unlockPasswordBusy) return
    if (unlockPassword.length < 4) {
      setUnlockPasswordError('解锁密码至少 4 位')
      return
    }
    if (unlockPassword !== unlockPasswordConfirm) {
      setUnlockPasswordError('两次输入的密码不一致')
      return
    }
    setUnlockPasswordBusy(true)
    setUnlockPasswordError('')
    void window.lanclass
      .setUnlockPassword(unlockPassword)
      .then((result) => {
        if (!result.ok) {
          setUnlockPasswordError(result.reason ?? '保存失败')
          return
        }
        setUnlockPasswordSet(true)
        setLockSettingsOpen(false)
        setUnlockPassword('')
        setUnlockPasswordConfirm('')
        showToast('解锁密码已保存，学生机可用 --unlock 应急解锁')
      })
      .finally(() => setUnlockPasswordBusy(false))
  }, [unlockPassword, unlockPasswordConfirm, unlockPasswordBusy, showToast])

  /** 录制 / 停止录制当前广播 */
  const toggleRecord = useCallback(() => {
    if (recording.active) {
      void window.lanclass.stopRecording().then((state) => {
        setRecording({ active: state.recording.active, durationMs: 0 })
      })
      showToast('录像已保存，可在「录像库」回放')
      return
    }
    void window.lanclass.startRecording().then((state) => {
      setRecording({ active: state.recording.active, durationMs: 0 })
      if (!state.recording.active) showToast('开始广播后才能录制')
    })
  }, [recording.active, showToast])

  const refreshRecords = useCallback(() => {
    setRecordsLoading(true)
    void window.lanclass
      .listRecordings()
      .then((list) => setRecords(list))
      .finally(() => setRecordsLoading(false))
  }, [])

  const openLibrary = useCallback(() => {
    setRecordsOpen(true)
    refreshRecords()
  }, [refreshRecords])

  const playRecording = useCallback(
    (path: string) => {
      void window.lanclass.playRecording(path).then((result) => {
        if (!result.ok) showToast(result.reason ?? '无法打开该录像')
      })
    },
    [showToast],
  )

  const revealRecording = useCallback(
    (path: string) => {
      void window.lanclass.revealRecording(path).then((result) => {
        if (!result.ok) showToast(result.reason ?? '无法定位该录像文件')
      })
    },
    [showToast],
  )

  /* ---------------- 文件分发 / 作业收集（M4） ---------------- */

  const shareFiles = useCallback(
    (paths: string[], title: string, targets: string[]) =>
      window.lanclass.shareFiles(paths, title, targets),
    [],
  )

  const startHomework = useCallback(
    (title: string, targets: string[]) => window.lanclass.startHomework(title, targets),
    [],
  )

  const stopHomework = useCallback(async () => {
    const snapshot = await window.lanclass.stopHomework()
    setFilesSnapshot(snapshot)
    showToast('已结束作业收集')
  }, [showToast])

  const revealHomework = useCallback((dir: string) => {
    void window.lanclass.revealHomework(dir)
  }, [])

  /* ---------------- 终端管理（M5） ---------------- */

  const execCommand = useCallback(
    async (command: string, timeoutMs: number) => {
      const result = await window.lanclass.execCommand({
        deviceIds: [...selected],
        command,
        timeoutMs,
      })
      const { requestId } = result
      if (result.ok && requestId) {
        setCommandLog((prev) => ({ ...prev, [requestId]: command }))
      }
      return result
    },
    [selected],
  )

  const clearCommandResults = useCallback(() => setCommandResults([]), [])

  /** 保存某台学生机当前画面为本地 JPG */
  const saveScreenshot = useCallback(
    (deviceId: string) => {
      void window.lanclass.saveScreenshot(deviceId).then((result) => {
        showToast(result.ok ? `截图已保存：${result.path}` : `截图失败：${result.reason ?? '未知错误'}`)
      })
    },
    [showToast],
  )

  /** 一键放行：弹 UAC → 加三条规则 → 回读确认 */
  const openFirewall = useCallback(() => {
    setFirewallBusy(true)
    void window.lanclass
      .openFirewallPorts()
      .then((result) => {
        setFirewall(result.status)
        if (result.ok) {
          showToast('已放行 7001/7002/7003，学生机现在可以连入了')
        } else {
          showToast(`放行失败：${result.reason ?? '未知原因'}`)
        }
      })
      .finally(() => setFirewallBusy(false))
  }, [showToast])

  return (
    <div className="app">
      <header className="app__header">
        <div className="app__brand">
          <span className="app__logo">🖥</span>
          <div>
            <h1>局域网电子教室</h1>
            <span className="app__subtitle">教师端主控台</span>
          </div>
        </div>

        <div className="app__stats">
          <div className="stat">
            <span className="stat__value">{onlineCount}</span>
            <span className="stat__label">在线 / {devices.length}</span>
          </div>
          <div className="stat">
            <span className="stat__value">{monitoredDevices.length}</span>
            <span className="stat__label">监看中</span>
          </div>
          <div className="stat">
            <span className="stat__value">{broadcastActive ? broadcastTargets.length : '—'}</span>
            <span className="stat__label">广播目标</span>
          </div>
        </div>

        <div className="app__identity">
          <span className="app__identity-name">{teacher?.name ?? '—'}</span>
          <span className="app__identity-ip">{teacher?.ip ?? ''}</span>
        </div>
        <button
          type="button"
          className="btn btn--ghost"
          title="设置学生机 --unlock 用的应急解锁密码"
          onClick={() => {
            setUnlockPasswordError('')
            setLockSettingsOpen(true)
          }}
        >
          {unlockPasswordSet ? '解锁密码 ✓' : '解锁密码'}
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          title="给所有学生机分发文件，或收集学生作业"
          onClick={() => setFilesOpen(true)}
        >
          📁 文件与作业
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          title="向学生机下发 PowerShell 命令（关机/重启/查询信息）"
          onClick={() => setTerminalOpen(true)}
        >
          ⌨ 终端
        </button>
      </header>

      <BroadcastBar
        active={broadcastActive}
        lockEnabled={lockEnabled}
        recording={recording}
        sources={sources}
        preset={preset}
        targetCount={onlineCount}
        selectedCount={selected.size}
        broadcastTargetCount={broadcastTargets.length}
        targetDirty={targetDirty}
        onPresetChange={setPreset}
        onSourceChange={setSourceId}
        onStart={startBroadcast}
        onStop={stopBroadcast}
        onApplyTargets={applyBroadcastTargets}
        onToggleLock={toggleLock}
        onToggleRecord={toggleRecord}
        onOpenLibrary={openLibrary}
      />

      <main className="app__body">
        <aside className="app__sidebar">
          <div className="sidebar__header">
            <span>学生机</span>
            <span className="sidebar__select">
              {selected.size < onlineCount ? (
                <button type="button" className="link" onClick={selectAllOnline}>
                  全选在线
                </button>
              ) : null}
              {selected.size > 0 ? (
                <button type="button" className="link" onClick={() => setSelected(new Set())}>
                  清除选择
                </button>
              ) : null}
            </span>
          </div>
          <DeviceList
            devices={devices}
            selected={selected}
            monitoring={monitoring}
            controlTarget={controlTarget}
            broadcasting={broadcastActive}
            broadcastTargets={broadcastTargetSet}
            wallMode={wallMode}
            wallFocus={wallFocus}
            onToggleSelect={toggleSelect}
            onToggleMonitor={toggleMonitor}
            onToggleControl={toggleControl}
          />
        </aside>

        <section className="app__stage">
          <div className="stage__toolbar">
            <button
              type="button"
              className={`btn btn--sm ${wallMode ? 'btn--primary' : 'btn--ghost'}`}
              onClick={toggleWall}
              disabled={!wallMode && onlineCount === 0}
              title={
                wallMode
                  ? '停止全班监看，学生机恢复不采集屏幕'
                  : '让所有在线学生机回传低帧率缩略图，一屏看全班'
              }
            >
              {wallMode ? '退出全班监看' : `全班监看（${onlineCount} 台）`}
            </button>
            <span className="stage__toolbar-hint">
              {wallMode
                ? broadcastActive
                  ? '广播中，全班监看已暂停（学生机画面就是广播内容）'
                  : wallFocus
                    ? '正在放大某台 · 单击其它格子切换'
                    : '低帧率缩略图 · 单击放大 · 双击接管'
                : stageDevices.length > 0
                  ? '从左侧点「查看」单独看某台'
                  : ''}
            </span>
            {wallMode && wallFocus && !controlledDevice ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => setWallFocus(null)}
              >
                返回全班
              </button>
            ) : null}
          </div>

          {broadcastActive ? <BroadcastPreview /> : null}
          {broadcastActive && wallMode ? (
            <div className="stage__empty">
              <div className="stage__empty-icon">📡</div>
              <h2>屏幕广播进行中</h2>
              <p>学生机正在看教师屏幕，全班监看已自动暂停；广播结束后自动恢复。</p>
            </div>
          ) : stageDevices.length === 0 ? (
            <div className="stage__empty">
              <div className="stage__empty-icon">📺</div>
              <h2>{wallMode ? '全班监看' : '监考画面'}</h2>
              <p>
                {wallMode
                  ? onlineCount === 0
                    ? '还没有在线学生机。学生端连上来后会自动出现在这里。'
                    : '正在等待学生机画面，稍等几秒…'
                  : '在左侧选择学生机并点击「查看」，即可在此实时查看其屏幕。'}
              </p>
            </div>
          ) : (
            <>
              {controlledDevice ? (
                <div className="stage__control-bar">
                  <span>
                    正在接管 <strong>{controlledDevice.name}</strong> 的键鼠 · 点一下画面即可操作
                  </span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => toggleControl(controlledDevice.id)}
                  >
                    交还控制权
                  </button>
                </div>
              ) : null}
              {(() => {
                const wallTile = wallMode && !controlledDevice && !wallFocusDevice
                return (
                  <div
                    className={`stage__grid ${
                      wallTile ? 'stage__grid--wall' : `stage__grid--${Math.min(stageDevices.length, 6)}`
                    }`}
                  >
                    {stageDevices.map((device) => (
                      <DeviceCanvas
                        key={device.id}
                        deviceId={device.id}
                        label={device.studentNo ? `${device.studentNo} ${device.name}` : device.name}
                        meta={device.status === 'offline' ? '离线' : device.ip}
                        interactive={controlTarget === device.id}
                        compact={wallTile}
                        dimmed={device.status === 'offline'}
                        emptyHint={
                          wallTile ? (device.status === 'offline' ? '已离线' : '等待画面') : null
                        }
                        onSelect={wallTile ? () => focusWallDevice(device.id) : undefined}
                        onTakeover={wallTile ? () => toggleControl(device.id) : undefined}
                        onScreenshot={wallTile ? undefined : () => saveScreenshot(device.id)}
                      />
                    ))}
                  </div>
                )
              })()}
            </>
          )}
        </section>
      </main>

      {firewall && firewall.checked && !firewall.portsAllowed ? (
        <div className="firewall-bar">
          <div className="firewall-bar__text">
            <strong>防火墙未放行 7001 / 7002，学生机会连不上本机</strong>
            <span>
              教师机访问自己永远是通的（回环不过防火墙），所以在教师机上测不出来。
              点右侧放行，会弹一次管理员确认。
            </span>
          </div>
          <button
            type="button"
            className="btn btn--warning"
            onClick={openFirewall}
            disabled={firewallBusy}
          >
            {firewallBusy ? '等待管理员确认…' : '一键放行'}
          </button>
        </div>
      ) : null}

      <footer className="app__footer">
        <span>
          {localAddresses.length > 0
            ? `本机 IP ${localAddresses.join(' / ')} · 学生端可填其中任一地址`
            : '控制通道 7001 · 视频流 7002 · 设备发现 7003'}
        </span>
        <span className="app__footer-right">
          <button
            type="button"
            className="footer__link"
            title="打开日志目录（排查学生机连不上、广播卡顿等问题）"
            onClick={() => void window.lanclass.openLogs()}
          >
            日志目录
          </button>
          <span>版本 {teacher?.version ?? '0.1.0'}</span>
        </span>
      </footer>

      {recordsOpen ? (
        <RecordsPanel
          entries={records}
          loading={recordsLoading}
          onPlay={playRecording}
          onReveal={revealRecording}
          onRefresh={refreshRecords}
          onClose={() => setRecordsOpen(false)}
        />
      ) : null}

      {filesOpen ? (
        <FilePanel
          snapshot={filesSnapshot}
          selected={[...selected]}
          onlineCount={onlineCount}
          onShare={shareFiles}
          onStartHomework={startHomework}
          onStopHomework={stopHomework}
          onReveal={revealHomework}
          onClose={() => setFilesOpen(false)}
          onToast={showToast}
        />
      ) : null}

      {terminalOpen ? (
        <TerminalPanel
          devices={devices}
          selected={[...selected]}
          onlineCount={onlineCount}
          results={commandResults}
          commands={commandLog}
          onExec={execCommand}
          onClearResults={clearCommandResults}
          onClose={() => setTerminalOpen(false)}
          onToast={showToast}
        />
      ) : null}

      {lockSettingsOpen ? (
        <div className="modal" role="dialog" aria-modal="true">
          <div className="modal__backdrop" onClick={() => setLockSettingsOpen(false)} />
          <div className="modal__panel lock-settings">
            <h2>应急解锁密码</h2>
            <p className="records__sub">
              用于学生机被保护锁/考试锁锁住、教师端又不在场的情况：在机房那台机器上运行
              「学生端.exe --unlock」并输入此密码即可解锁。密码只保存 PBKDF2 结果，不保存明文。
            </p>
            <div className="lock-settings__form">
              <input
                className="lock-settings__input"
                type="password"
                placeholder="新密码（至少 4 位）"
                value={unlockPassword}
                onChange={(event) => {
                  setUnlockPassword(event.target.value)
                  setUnlockPasswordError('')
                }}
              />
              <input
                className="lock-settings__input"
                type="password"
                placeholder="再次输入密码"
                value={unlockPasswordConfirm}
                onChange={(event) => {
                  setUnlockPasswordConfirm(event.target.value)
                  setUnlockPasswordError('')
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') saveUnlockPassword()
                }}
              />
            </div>
            {unlockPasswordError ? <p className="lock-settings__error">{unlockPasswordError}</p> : null}
            <p className="lock-settings__state">
              {unlockPasswordSet
                ? '当前已设置解锁密码，重新保存会覆盖旧密码。'
                : '当前尚未设置解锁密码，--unlock 无法使用。'}
            </p>
            <div className="records__actions">
              <button
                type="button"
                className="btn btn--primary"
                disabled={unlockPasswordBusy}
                onClick={saveUnlockPassword}
              >
                {unlockPasswordBusy ? '保存中…' : '保存'}
              </button>
              <button type="button" className="btn btn--ghost" onClick={() => setLockSettingsOpen(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  )
}
