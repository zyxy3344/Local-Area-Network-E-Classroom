import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { BrowserWindow, Menu, app, dialog, ipcMain, powerMonitor, shell } from 'electron'
import {
  DISCOVERY_MAGIC,
  FRAME_TYPE,
  PORTS,
  type CastStartData,
  type CmdExecData,
  type DiscoveryPacket,
  type Envelope,
  type FileOfferData,
  type FileStateData,
  type HomeworkCollectData,
  type HomeworkStopData,
  type LockModeData,
  type QualityProfile,
} from '@lanclass/shared'
import { DiscoveryBroadcaster, DiscoveryServer, listIPv4Interfaces } from '@lanclass/shared/node'
import { verifyUnlockPassword } from '@lanclass/shared/node'
import { logger } from './logging.js'
import { ControlClient, type ConnectionState } from './agent.js'
import { BroadcastOverlay } from './broadcastOverlay.js'
import { ScreenCapture } from './capture/screenCapture.js'
import { LockManager } from './lock/lockManager.js'
import { readUnlockCredential, saveUnlockCredential } from './lock/unlockCredential.js'
import {
  getPrimaryScreen,
  getStudentConfig,
  getStudentDeviceId,
  getStudentIdentity,
  updateStudentConfig,
} from './identity.js'
import { StreamClient } from './net/streamClient.js'
import { TeacherFinder, type TeacherBeacon } from './net/teacherFinder.js'
import {
  initInputInjector,
  InputInjector,
  type KeyEvent,
  type MouseAction,
  type MouseButton,
} from './native/inputInjector.js'
import { resolvePreloadPath } from './preloadPath.js'
import { currentDir } from './runtime.js'
import { TrayController } from './tray.js'
import {
  GUARD_HEARTBEAT_MS,
  clearGuardLockRequest,
  isGuardLockRequested,
  patchControlState,
  readControlState,
  resetControlState,
  writeGuardStatus,
} from './guard/controlState.js'
import {
  clearWatchdogStop,
  isGuardLockFlag,
  isWatchdogMode,
  runWatchdog,
  spawnWatchdog,
  stopWatchdog,
} from './guard/watchdog.js'
import { setAllowInjected, setKeyboardGuardEnabled } from './guard/keyboardGuard.js'
import { FileTransfer, type ReceiveResult, type TransferProgress } from './files/fileTransfer.js'
import { runTerminalCommand } from './system/terminal.js'

/**
 * 主进程兜底：别让网络异常弹出「A JavaScript error occurred in the main process」。
 * 学生机是托盘常驻程序，弹框会一直挡在桌面上，课堂上没人去点它。
 */
process.on('uncaughtException', (err) => {
  console.error('[fatal] 未捕获异常（已记录并继续运行）:', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] 未处理的 Promise 拒绝（已记录并继续运行）:', reason)
})

const agent = new ControlClient(getStudentIdentity())
const stream = new StreamClient(getStudentDeviceId())
const overlay = new BroadcastOverlay()
const lockManager = new LockManager()
const tray = new TrayController({
  onShowPanel: () => showPanel(),
  onReconnect: () => agent.setTeacher(agent.teacherEndpoint ?? { ip: '', port: PORTS.CONTROL }),
  onOpenLogs: () => {
    logger.flush()
    void shell.openPath(logger.dir)
  },
  onQuit: () => {
    // 受控期间 before-quit 会拦下这次退出；非受控时也要先校验退出密码
    requestQuit()
  },
})

const capture = new ScreenCapture((frame) => {
  if (stream.sendFrame(frame.jpeg, frame.width, frame.height)) {
    monitorFramesSent += 1
    if (monitorFramesSent === 1) {
      console.log(
        `[stream] 已开始回传监考画面: ${frame.width}x${frame.height} ${frame.jpeg.length} 字节`,
      )
    }
  }
})

/** 远程键鼠注入器，屏幕尺寸按本机主显示器实时获取 */
const injector = new InputInjector(() => getPrimaryScreen())

/* ---------------- 文件收发（M4） ---------------- */

/** 教师端正在收集作业时的会话参数；结束后清空 */
let homeworkSession: HomeworkCollectData | null = null
/** 最近一次接收完成的分发批次，面板上提供「打开文件夹」 */
let lastReceived: ReceiveResult | null = null
/** 当前传输进度（下载或上传），用于面板进度条 */
let transferProgress: TransferProgress | null = null
/** 进度推送节流时间戳：大文件按块回调，不能每块都过一次 IPC */
let lastProgressPushAt = 0

const fileTransfer = new FileTransfer({
  onProgress: (progress) => {
    transferProgress = progress
    const now = Date.now()
    if (!progress || now - lastProgressPushAt >= 200) {
      lastProgressPushAt = now
      pushStatus()
    }
  },
  onReceived: (result) => {
    lastReceived = result
    pushStatus()
  },
})

/** 应急解锁允许的最大错误次数（重启后重新计数） */
const MAX_UNLOCK_ATTEMPTS = 5

let panel: BrowserWindow | null = null
let unlockWindow: BrowserWindow | null = null
let discoveryServer: DiscoveryServer | null = null
let broadcaster: DiscoveryBroadcaster | null = null
let lastState: ConnectionState = 'idle'
let broadcastFrames = 0
let broadcastLogged = false
let monitorFramesSent = 0

/* ---------------- 教师机自动搜索 ---------------- */

/** 自动搜索的重试节奏：第一次最快，越往后越怂，避免一直刷全网段 */
const SEARCH_BACKOFF_MS = [0, 15_000, 30_000, 60_000, 120_000] as const
/** 之前连上过的情况下，允许先安静重连几次再开搜索（教师端重启是常事） */
const SEARCH_AFTER_FAILURES_WHEN_CONNECTED = 4

let finder: TeacherFinder | null = null
let searching = false
let searchScanned = 0
let searchTotal = 0
let searchSubnet = ''
let searchAttempt = 0
let searchTimer: NodeJS.Timeout | null = null
/** 最近一轮自动搜索是不是白跑（用于面板提示排查防火墙） */
let searchFailed = false
/** 本次运行期间是否成功连上过教师机 */
let connectedOnce = false
/** 自上次连上以来失败的次数 */
let failuresSinceConnect = 0
/** 本次广播是否已经画出第一帧（只在日志里打一次，用来区分「没收到帧」和「没显示」） */
let overlayPainted = false

/** 教师是否正在广播（与遮罩实际可见性解耦，接管/锁定时遮罩会临时让位） */
let castActive = false
/** 教师是否正在接管本机键鼠 */
let takeoverActive = false
/** 视频流通道的重连定时器（同一时刻只允许一个） */
let streamRetryTimer: NodeJS.Timeout | null = null

/* ---------------- 受控状态（锁定 / 保护锁 / 退出拦截） ---------------- */

/** 教师端下发的考试锁定 */
let examLock = false
/** 本地判定「联系不上教师机」后的保护锁 */
let guardLock = false
/** 最近一次与教师机连通的时间，看门狗据此计算宽限期 */
let lastConnectedAt = 0
/** 应急解锁窗口打开期间暂停遮罩自愈，避免把输入抢走 */
let maintenance = false
/** 只允许「应急解锁」这条路径真正退出程序 */
let allowQuit = false
let unlockAttempts = 0
/** 密码窗口的用途：应急解锁（`--unlock`）或托盘「退出」验证 */
let unlockPurpose: 'unlock' | 'quit' = 'unlock'
let guardHeartbeatTimer: NodeJS.Timeout | null = null
let reassertTimer: NodeJS.Timeout | null = null

/**
 * 派生遮罩：广播画面只有在「广播中 + 未接管 + 未锁定」时才显示。
 *
 * 之前每个消息分支各自 show/hide，解除锁定时会忘记恢复广播画面，这里统一派生。
 */
function syncOverlay(): void {
  if (castActive && !takeoverActive && !examLock && !guardLock) {
    overlay.show()
  } else {
    overlay.hide()
  }
}

/**
 * 防护层（注册表限制、键盘钩子、退出拦截）是否可用。
 *
 * 只在打包环境启用，否则 `npm run dev` 会把开发机自己锁住：禁用任务管理器、
 * 拦截 Win 键、连 Ctrl+R 都不好按。需要在本机验证时设 `LANCLASS_FORCE_GUARD=1`。
 */
function protectionAvailable(): boolean {
  return app.isPackaged || process.env['LANCLASS_FORCE_GUARD'] === '1'
}

/**
 * 把当前受控状态同步到所有防护层。
 *
 * 广播和锁定都算「受控」：遮罩、任务管理器限制、键盘钩子、托盘菜单一起跟着变。
 * 这样学生没法在广播期间靠任务管理器结束进程脱离。
 */
function syncLock(): void {
  const mode = examLock ? 'exam' : guardLock ? 'guard' : null
  lockManager.setMode(mode)

  const guarded = (examLock || guardLock || castActive) && protectionAvailable()
  lockManager.setSystemLock(guarded)
  setKeyboardGuardEnabled(guarded)
  // 教师接管键鼠时，注入事件必须放行，否则远程操作全被钩子吞掉
  setAllowInjected(takeoverActive)
  tray.setProtected(guarded)

  syncOverlay()
}

function isPaired(): boolean {
  const config = getStudentConfig()
  if (config.teacherIp || config.lastTeacherIp) return true
  return readControlState().paired
}

/** 把会跨重启保留的状态写盘（不写心跳，心跳单独走 guard-status.json） */
function persistControlState(): void {
  patchControlState({
    examLock,
    guardLock,
    cast: castActive,
    paired: isPaired(),
    teacherIp: agent.teacherEndpoint?.ip ?? getStudentConfig().lastTeacherIp,
    lastSeenAt: lastConnectedAt,
    since: Date.now(),
  })
}

function studentStatus(): Record<string, unknown> {
  const config = getStudentConfig()
  return {
    state: lastState,
    connected: lastState === 'connected',
    teacherIp: agent.teacherEndpoint?.ip ?? config.teacherIp ?? '',
    name: config.name,
    studentNo: config.studentNo,
    seat: config.seat,
    group: config.group,
    hostname: getStudentIdentity().hostname,
    ip: getStudentIdentity().ip,
    version: getStudentIdentity().version,
    broadcastActive: overlay.isVisible,
    locked: lockManager.isEnabled,
    lockMode: examLock ? 'exam' : guardLock ? 'guard' : null,
    // 自动搜索进度：面板上要显示「正在搜索 128/254」
    searching,
    searchScanned,
    searchTotal,
    searchSubnet,
    /** 上一轮搜索没找到教师机（多半是防火墙或不同网段） */
    searchFailed,
    /** 上次自动搜索/发现拿到的教师机地址 */
    autoTeacherIp: config.lastTeacherIp,
    /** 教师端正在收集作业 */
    homework: homeworkSession ? { sessionId: homeworkSession.sessionId, title: homeworkSession.title } : null,
    /** 最近一次接收完成的分发 */
    received: lastReceived,
    /** 当前传输进度 */
    transfer: transferProgress,
  }
}

function pushStatus(): void {
  if (!panel || panel.isDestroyed()) return
  panel.webContents.send('status:changed', studentStatus())
}

function showPanel(): void {
  if (panel && !panel.isDestroyed()) {
    panel.show()
    panel.focus()
    return
  }
  panel = new BrowserWindow({
    width: 460,
    height: 560,
    resizable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    title: '局域网电子教室 · 学生端',
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: resolvePreloadPath(),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  panel.on('ready-to-show', () => panel?.show())
  panel.on('closed', () => {
    panel = null
  })
  void panel.loadFile(join(currentDir, '../renderer/index.html'))
}

/* ---------------------------------------------------------------- */
/* 教师机自动搜索                                                    */
/* ---------------------------------------------------------------- */

function clearSearchTimer(): void {
  if (searchTimer) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
}

/** 延迟一轮自动搜索；失败越多等得越久 */
function scheduleSearch(reason: string): void {
  if (searching || lastState === 'connected') return
  if (searchTimer) return
  const delay = SEARCH_BACKOFF_MS[Math.min(searchAttempt, SEARCH_BACKOFF_MS.length - 1)] ?? 30_000
  console.log(`[find] ${reason}，${Math.round(delay / 1000)} 秒后自动搜索教师机`)
  searchTimer = setTimeout(() => {
    searchTimer = null
    void autoFindTeacher()
  }, delay)
  searchTimer.unref?.()
}

/**
 * 主动搜索教师机：先试已知地址，再扫本机各网段。
 *
 * 这是 UDP 广播之外的第二条发现路径。机房里的真实情况是
 * Windows 防火墙默认拦入站 UDP、交换机不转发广播、教师机多网卡时
 * 广播只从默认网卡出去 —— 这些都会让「自动发现」失效，
 * 但只要 7001/TCP 通，扫一遍网段就能把教师机揪出来。
 */
async function autoFindTeacher(): Promise<void> {
  if (searching || lastState === 'connected') return

  searching = true
  searchScanned = 0
  searchTotal = 0
  searchSubnet = ''
  pushStatus()

  const config = getStudentConfig()
  const knownIps = [
    config.teacherIp,
    config.lastTeacherIp,
    // 教师端和学生端跑在同一台机器上时（单机联调 / 演示），
    // 网段扫描会跳过本机地址，所以这里补一个回环地址
    '127.0.0.1',
    agent.teacherEndpoint?.ip ?? '',
  ].filter((ip) => ip.length > 0)

  const current = new TeacherFinder()
  finder = current
  let hit: TeacherBeacon | null = null

  try {
    hit = await current.find({
      knownIps,
      onProgress: (progress) => {
        searchScanned = progress.scanned
        searchTotal = progress.total
        searchSubnet = progress.subnet ?? ''
        pushStatus()
      },
    })
  } catch (err) {
    console.warn('[find] 搜索过程出错:', err)
  } finally {
    if (finder === current) finder = null
    searching = false
    pushStatus()
  }

  if (hit) {
    searchAttempt = 0
    searchFailed = false
    console.log(`[find] 自动搜索到教师机: ${hit.ip}:${hit.port}（${hit.name} ${hit.version}）`)
    if (getStudentConfig().lastTeacherIp !== hit.ip) {
      updateStudentConfig({ lastTeacherIp: hit.ip })
    }
    agent.setTeacher({ ip: hit.ip, port: hit.port })
    return
  }

  if (current.isCancelled) return

  searchFailed = true
  pushStatus()
  searchAttempt += 1
  scheduleSearch('本轮未搜索到教师机')
}

/** 上一台被忽略的广播教师机，用于避免每 2 秒刷一次同样的日志 */
let ignoredTeacherIp = ''

function handleTeacherPacket(packet: DiscoveryPacket): void {
  if (packet.role !== 'teacher') return

  // 手动填过地址就以手动为准：同一个机房可能有好几台教师机在广播
  // （比如隔壁教室），不该把用户明确指定的目标顶掉。
  const manual = getStudentConfig().teacherIp
  if (manual && manual !== packet.ip) {
    if (ignoredTeacherIp !== packet.ip) {
      ignoredTeacherIp = packet.ip
      console.log(`[discovery] 广播中的教师机 ${packet.ip} 与手动指定的 ${manual} 不同，已忽略`)
    }
    return
  }
  ignoredTeacherIp = ''

  if (agent.teacherEndpoint?.ip !== packet.ip) {
    console.log(`[discovery] 发现教师机 ${packet.ip}:${packet.port}（${packet.name}）`)
  }
  if (getStudentConfig().lastTeacherIp !== packet.ip) {
    updateStudentConfig({ lastTeacherIp: packet.ip })
  }
  agent.setTeacher({ ip: packet.ip, port: packet.port })
}

/** 把本机当前锁定状态回报给教师端，设备列表里能直接看到 */
function sendLockState(): void {
  agent.send('lock.state', { enabled: examLock, guard: guardLock })
}

function handleMessage(env: Envelope): void {
  switch (env.t) {
    case 'welcome':
      // 重新握手说明这条控制连接是新的，广播状态以教师端为准：
      // 可能是教师端在断线期间已经停止了广播，本机还留着旧状态。
      if (castActive) {
        castActive = false
        persistControlState()
        syncLock()
      }
      // 作业收集同理：如果教师端还在收，hello 后会立刻补发 homework.collect
      homeworkSession = null
      // 教师端紧跟着会下发当前锁定状态；先把自己的状态报上去
      sendLockState()
      pushStatus()
      break

    case 'cast.start': {
      const data = env.data as CastStartData | undefined
      castActive = true
      overlayPainted = false
      persistControlState()
      syncLock()
      pushStatus()
      console.log(
        `[cast] 教师开始广播: ${data?.width ?? '?'}x${data?.height ?? '?'}@${data?.fps ?? '?'}fps`,
      )
      break
    }

    case 'cast.stop':
      castActive = false
      persistControlState()
      syncLock()
      pushStatus()
      break

    case 'monitor.request': {
      const data = env.data as { profile: QualityProfile; cursor?: 'always' | 'never' }
      capture.start(
        data.profile ?? { width: 1280, height: 720, fps: 10, quality: 60 },
        data.cursor === 'never' ? 'never' : 'always',
      )
      break
    }

    case 'monitor.stop':
      capture.stop()
      break

    case 'file.offer': {
      const offer = env.data as FileOfferData
      const endpoint = agent.teacherEndpoint
      if (!endpoint) break
      console.log(`[files] 收到教师分发「${offer.title}」: ${offer.files.length} 个文件 / ${offer.totalBytes} 字节`)
      void fileTransfer
        .receive(offer, { ip: endpoint.ip, port: endpoint.port })
        .then((result) => {
          agent.send('file.state', {
            batchId: offer.batchId,
            state: 'done',
            received: offer.totalBytes,
            total: offer.totalBytes,
            dir: result.dir,
          } satisfies FileStateData)
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[files] 接收教师文件失败:', message)
          agent.send('file.state', {
            batchId: offer.batchId,
            state: 'failed',
            error: message,
          } satisfies FileStateData)
          pushStatus()
        })
      break
    }

    case 'homework.collect': {
      homeworkSession = env.data as HomeworkCollectData
      console.log(`[files] 教师开始收集作业「${homeworkSession.title}」`)
      pushStatus()
      if (process.env['LANCLASS_SMOKE'] === '1') smokeSubmitHomework()
      break
    }

    case 'homework.stop': {
      const data = env.data as HomeworkStopData
      if (!homeworkSession || homeworkSession.sessionId === data.sessionId) {
        homeworkSession = null
        pushStatus()
        console.log('[files] 教师已结束作业收集')
      }
      break
    }

    case 'input.mouse': {
      const data = env.data as {
        x: number
        y: number
        button: MouseButton
        action: MouseAction
        delta?: number
      }
      injector.moveMouse(data.x, data.y)
      if (data.action === 'wheel') {
        injector.wheel(data.delta ?? 0)
      } else if (data.action !== 'move') {
        injector.mouseButton(data.action, data.button)
      }
      break
    }

    case 'input.key': {
      const data = env.data as KeyEvent
      injector.key(data)
      break
    }

    case 'input.text':
      // 文本输入通过逐字符的键鼠事件实现，暂不单独处理
      break

    case 'control.takeover': {
      const data = env.data as { enabled: boolean }
      // 接管时隐藏广播遮罩，让注入的键鼠落到真实桌面上
      takeoverActive = data.enabled
      setAllowInjected(takeoverActive)
      syncLock()
      console.log(data.enabled ? '[control] 教师已接管本机键鼠' : '[control] 教师已交还本机键鼠')
      pushStatus()
      break
    }

    case 'lock.mode': {
      const data = env.data as LockModeData
      if (data.unlock) saveUnlockCredential(data.unlock)

      // 能收到教师端消息就说明它在线：保护锁立刻让位，一切以教师端为准
      const wasGuard = guardLock
      guardLock = false
      clearGuardLockRequest()
      examLock = data.enabled === true

      persistControlState()
      syncLock()
      pushStatus()
      sendLockState()

      if (wasGuard && !examLock) {
        console.log('[guard] 教师机已连上，断联保护锁已解除')
      }
      console.log(examLock ? '[lock] 教师端下发考试锁定' : '[lock] 教师端解除锁定')
      break
    }

    case 'cmd.exec': {
      const data = env.data as CmdExecData | undefined
      if (!data?.command || typeof data.requestId !== 'string') break
      console.log(`[cmd] 教师下发命令: ${data.command.slice(0, 100)}`)
      void runTerminalCommand(data.requestId, data.command, data.timeoutMs).then((result) => {
        agent.send('cmd.result', result)
        console.log(
          `[cmd] 命令完成: ${result.ok ? '成功' : '失败'}，${result.durationMs} ms${
            result.truncated ? '（输出已截断）' : ''
          }`,
        )
      })
      break
    }

    default:
      break
  }
}

/**
 * 冒烟测试：收到收集通知后自动生成一个文件并提交，验证上传回路。
 *
 * 只在 `LANCLASS_SMOKE=1` 时由 `homework.collect` 触发，正常运行时不会执行。
 */
function smokeSubmitHomework(): void {
  const session = homeworkSession
  const endpoint = agent.teacherEndpoint
  if (!session || !endpoint) return

  const file = join(app.getPath('temp'), `lanclass-smoke-homework-${process.pid}.txt`)
  try {
    writeFileSync(file, `smoke homework ${new Date().toISOString()}\n`)
  } catch (err) {
    console.error('[smoke] 生成作业文件失败:', err)
    return
  }

  const config = getStudentConfig()
  setTimeout(() => {
    void fileTransfer
      .upload(session, { ip: endpoint.ip, port: endpoint.port }, [file], {
        id: getStudentDeviceId(),
        studentNo: config.studentNo || 'S01',
        name: config.name || getStudentIdentity().hostname,
      })
      .then((result) => {
        console.log(
          `[smoke] 作业提交${result.ok ? `成功 ${result.uploaded} 个` : `失败: ${result.reason}`}`,
        )
      })
  }, 500)
}

/**
 * 视频流通道断线重连。
 *
 * 只有控制通道还连着（说明教师机确实是活的）才重连；同一时刻只排一个定时器，
 * 避免 error 和 close 各排一次、或者反复失败时堆出一串连接。
 */
function scheduleStreamReconnect(): void {
  if (streamRetryTimer) return
  const endpoint = agent.teacherEndpoint
  if (!endpoint || lastState !== 'connected') return
  streamRetryTimer = setTimeout(() => {
    streamRetryTimer = null
    if (stream.isConnected || lastState !== 'connected') return
    stream.connect({ ip: endpoint.ip, port: PORTS.STREAM })
  }, 2000)
  streamRetryTimer.unref?.()
}

function clearStreamRetry(): void {
  if (streamRetryTimer) {
    clearTimeout(streamRetryTimer)
    streamRetryTimer = null
  }
}

/* ---------------------------------------------------------------- */
/* 看门狗心跳 / 保护锁轮询 / 遮罩自愈                                 */
/* ---------------------------------------------------------------- */

/** 主进程每 2 秒写一次状态，看门狗据此判断连接与宽限期 */
function startGuardHeartbeat(): void {
  if (guardHeartbeatTimer) return
  const beat = (): void => {
    const config = getStudentConfig()
    writeGuardStatus({
      updatedAt: Date.now(),
      pid: process.pid,
      connected: lastState === 'connected',
      teacherIp: agent.teacherEndpoint?.ip ?? config.teacherIp ?? '',
      lastSeenAt: lastConnectedAt,
      examLock,
      cast: castActive,
      guardLock,
      paired: isPaired(),
    })

    // 看门狗判定「该锁了」：主进程还活着就立刻上遮罩，不等重启
    if (isGuardLockRequested() && !guardLock && !examLock) {
      guardLock = true
      persistControlState()
      syncLock()
      pushStatus()
      console.log('[guard] 收到看门狗请求，进入断联保护锁')
    }
  }
  beat()
  guardHeartbeatTimer = setInterval(beat, GUARD_HEARTBEAT_MS)
  guardHeartbeatTimer.unref?.()
}

/** 保护期间周期性置顶遮罩，抢回被系统弹窗夺走的焦点 */
function startReassertTimer(): void {
  if (reassertTimer) return
  reassertTimer = setInterval(() => {
    if (maintenance) return
    if (lockManager.isEnabled) {
      lockManager.reassert()
      return
    }
    if (overlay.isVisible) overlay.reassert()
  }, 1500)
  reassertTimer.unref?.()
}

function stopGuardTimers(): void {
  if (guardHeartbeatTimer) {
    clearInterval(guardHeartbeatTimer)
    guardHeartbeatTimer = null
  }
  if (reassertTimer) {
    clearInterval(reassertTimer)
    reassertTimer = null
  }
}

/* ---------------------------------------------------------------- */
/* 应急解锁                                                          */
/* ---------------------------------------------------------------- */

function openUnlockWindow(purpose: 'unlock' | 'quit' = 'unlock'): void {
  if (unlockWindow && !unlockWindow.isDestroyed()) {
    unlockWindow.show()
    unlockWindow.focus()
    return
  }

  unlockPurpose = purpose
  // 自愈定时器会让遮罩不停抢焦点，应急解锁期间必须让位；
  // 「退出验证」只在非受控状态出现，不需要暂停遮罩自愈。
  maintenance = purpose === 'unlock'
  unlockWindow = new BrowserWindow({
    width: 420,
    height: 320,
    resizable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    title: purpose === 'quit' ? '退出验证' : '应急解锁',
    backgroundColor: '#0b1020',
    webPreferences: {
      preload: resolvePreloadPath(),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  unlockWindow.setAlwaysOnTop(true, 'screen-saver')
  unlockWindow.once('ready-to-show', () => unlockWindow?.show())
  unlockWindow.on('closed', () => {
    unlockWindow = null
    maintenance = false
  })
  void unlockWindow.loadFile(join(currentDir, '../renderer/unlock.html'), {
    query: { purpose },
  })
}

/**
 * 托盘「退出」。
 *
 * 打包版必须校验教师设置的退出密码：否则学生只要右键托盘退出，
 * 广播 / 考勤之类依赖 Agent 在线的功能就全断了。
 * 还没下发凭据时直接提示，不给「无密码可退」的口子。
 */
function requestQuit(): void {
  if (!protectionAvailable()) {
    app.quit()
    return
  }
  if (!readUnlockCredential()) {
    void dialog.showMessageBox({
      type: 'warning',
      title: '无法退出',
      message: '教师端还没有设置退出密码',
      detail: '学生端会继续在后台运行。请联系教师设置退出密码后再试。',
      buttons: ['知道了'],
      noLink: true,
    })
    return
  }
  openUnlockWindow('quit')
}

function handleUnlockSubmit(password: unknown): { ok: boolean; reason?: string } {
  const credential = readUnlockCredential()
  if (!credential) {
    return { ok: false, reason: '本机还没有教师设置的密码，请先在教师端设置' }
  }
  if (unlockAttempts >= MAX_UNLOCK_ATTEMPTS) {
    return { ok: false, reason: '错误次数过多，请重启计算机后联系教师' }
  }
  if (typeof password !== 'string' || !verifyUnlockPassword(password, credential)) {
    unlockAttempts += 1
    const left = Math.max(0, MAX_UNLOCK_ATTEMPTS - unlockAttempts)
    console.warn(`[unlock] 密码错误，剩余 ${left} 次`)
    return {
      ok: false,
      reason: left > 0 ? `密码错误（还可尝试 ${left} 次）` : '错误次数过多，请重启计算机后联系教师',
    }
  }

  unlockAttempts = 0
  // 托盘「退出」验证通过：只退出，不动锁定状态（受控状态下托盘本来就没有退出入口）
  if (unlockPurpose === 'quit') {
    // 窗口打开后教师又开始了广播/锁定：这次退出请求作废，避免绕过防护
    if (examLock || guardLock || castActive) {
      return { ok: false, reason: '当前处于受控状态，不能退出' }
    }
    console.log('[unlock] 退出验证通过，程序即将退出')
    allowQuit = true
    setTimeout(() => {
      unlockWindow?.close()
      app.quit()
    }, 400)
    return { ok: true }
  }

  examLock = false
  guardLock = false
  // 广播状态可能是上一次会话残留的（教师端已不在），一并清掉，否则会拦住退出
  castActive = false
  takeoverActive = false
  clearGuardLockRequest()
  resetControlState()
  syncLock()
  pushStatus()
  console.log('[unlock] 应急解锁成功，程序即将退出')

  allowQuit = true
  setTimeout(() => {
    unlockWindow?.close()
    app.quit()
  }, 600)
  return { ok: true }
}

/* ---------------------------------------------------------------- */
/* 启动与退出                                                        */
/* ---------------------------------------------------------------- */

function restoreControlState(): void {
  if (!protectionAvailable()) {
    console.log('[guard] 开发环境未启用受控状态恢复（打包版才会锁定）')
    syncLock()
    return
  }
  const state = readControlState()
  examLock = state.examLock
  guardLock = state.guardLock || isGuardLockFlag()
  lastConnectedAt = state.lastSeenAt > 0 ? state.lastSeenAt : Date.now()
  // 重启前正在广播：先显示「正在接收教师机画面」等待页，教师端连上后会补发状态
  castActive = state.cast

  if (guardLock) {
    console.log('[guard] 启动时处于断联保护锁，等待教师机连接后解除')
  }
  if (examLock) {
    console.log('[lock] 启动时处于考试锁定，等待教师端状态同步')
  }
  syncLock()
}

function cleanup(): void {
  clearSearchTimer()
  clearStreamRetry()
  stopGuardTimers()
  finder?.cancel()
  capture.dispose()
  lockManager.destroy()
  stream.disconnect()
  agent.stop()
  broadcaster?.close()
  discoveryServer?.close()
  overlay.destroy()
  tray.destroy()
  // 正常退出必须告诉看门狗别再拉起自己，否则前脚退出后脚就被拉回来
  stopWatchdog()
  // 最后一批日志落盘：这里之后进程就没了，缓冲区里的内容会丢
  logger.flush()
}

async function bootstrap(): Promise<void> {
  // 上一次若在锁定中被强杀，这里先把任务管理器设置恢复回来
  lockManager.recoverIfNeeded()

  // 托盘菜单上直接标明「退出需密码」，避免学生反复点
  tray.update({ quitNeedsPassword: protectionAvailable() })

  // 打包环境才启用看门狗与开机自启；开发/冒烟跑的是 electron.exe，拉起参数是错的
  if (app.isPackaged && process.env['LANCLASS_NO_WATCHDOG'] !== '1') {
    clearWatchdogStop()
    spawnWatchdog()
    try {
      app.setLoginItemSettings({ openAtLogin: true })
    } catch (err) {
      console.warn('[watchdog] 设置开机自启失败:', err)
    }
  }

  // 先恢复上次的受控状态再连教师机：宁可多锁一会儿，也不能出现裸奔窗口
  restoreControlState()
  startGuardHeartbeat()
  startReassertTimer()

  if (initInputInjector()) {
    console.log('[injector] 键鼠注入已就绪')
  } else {
    console.warn('[injector] 键鼠注入不可用，远程控制功能将失效')
  }

  powerMonitor.on('resume', () => {
    // 休眠唤醒后网络往往还没就绪，重新计时宽限期，避免一睁眼就上保护锁
    lastConnectedAt = Date.now()
    patchControlState({ lastSeenAt: lastConnectedAt })
    console.log('[guard] 系统从休眠恢复，保护锁宽限期重新计时')
  })

  agent.screenProvider = getPrimaryScreen
  agent.extraProvider = (key) => {
    const config = getStudentConfig()
    const value = config[key]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  agent.on('message', handleMessage)
  agent.on('state', (state: ConnectionState) => {
    lastState = state
    tray.update({
      connected: state === 'connected',
      teacherIp: agent.teacherEndpoint?.ip ?? '',
    })

    if (state === 'connected') {
      connectedOnce = true
      failuresSinceConnect = 0
      searchAttempt = 0
      searchFailed = false
      lastConnectedAt = Date.now()
      // 连上了就停掉正在跑的搜索和排队的重试
      clearSearchTimer()
      finder?.cancel()
      searching = false

      const endpoint = agent.teacherEndpoint
      if (endpoint) {
        if (getStudentConfig().lastTeacherIp !== endpoint.ip) {
          updateStudentConfig({ lastTeacherIp: endpoint.ip })
        }
        patchControlState({
          paired: true,
          teacherIp: endpoint.ip,
          lastSeenAt: lastConnectedAt,
        })
        clearStreamRetry()
        // 控制通道抖动一下不该把好好的视频流拆了重连（重连会让教师端关掉旧连接）
        if (!stream.isConnected || stream.target?.ip !== endpoint.ip) {
          stream.connect({ ip: endpoint.ip, port: PORTS.STREAM })
        }
      }
    } else if (state === 'reconnecting') {
      failuresSinceConnect += 1
      // 从没连上过：失败一次就开搜（多半是地址根本不对）
      // 连上过又掉线：先安静重连几次，教师端重启时通常是它自己回来了
      const threshold = connectedOnce ? SEARCH_AFTER_FAILURES_WHEN_CONNECTED : 1
      if (failuresSinceConnect >= threshold) {
        scheduleSearch(`连续 ${failuresSinceConnect} 次连接失败`)
      }
    }

    pushStatus()
  })

  stream.on('frame', (frame: { header: { type: number; width: number; height: number }; payload: Uint8Array }) => {
    if (frame.header.type !== FRAME_TYPE.JPEG) return
    broadcastFrames += 1
    if (!broadcastLogged) {
      broadcastLogged = true
      console.log(
        `[stream] 收到教师广播画面: ${frame.header.width}x${frame.header.height} ${frame.payload.length} 字节`,
      )
    } else if (broadcastFrames % 100 === 0) {
      console.log(`[stream] 已接收 ${broadcastFrames} 帧教师广播画面`)
    }
    overlay.pushFrame(frame.payload, frame.header.width, frame.header.height)
  })

  stream.on('error', (err: Error) => {
    // 网络抖动、教师端重启都会走到这里，属于正常现象：
    // 记一行日志后等 close 事件触发重连，绝不能让主进程抛未捕获异常。
    console.warn(`[stream] 流通道错误: ${err.message}`)
    scheduleStreamReconnect()
  })

  stream.on('close', () => {
    scheduleStreamReconnect()
  })

  // 设备发现：监听教师广播
  try {
    discoveryServer = new DiscoveryServer(PORTS.DISCOVERY)
    await discoveryServer.start()
    discoveryServer.on('packet', handleTeacherPacket)
  } catch (err) {
    console.warn('[discovery] 无法监听 UDP 发现端口:', err)
  }

  // 广播自身信息，供教师端发现
  broadcaster = new DiscoveryBroadcaster({
    magic: DISCOVERY_MAGIC,
    ...getStudentIdentity(),
    port: PORTS.CONTROL,
    screen: getPrimaryScreen(),
    studentNo: getStudentConfig().studentNo,
    seat: getStudentConfig().seat,
    group: getStudentConfig().group,
    ts: Date.now(),
  })
  broadcaster.start()

  // 教师机地址优先级：环境变量 > 手动配置 > 上次连上的地址 > 自动搜索
  const config = getStudentConfig()
  const envTeacher = process.env['LANCLASS_TEACHER']
  let presetIp = ''

  if (envTeacher) {
    console.log(`[discovery] 使用环境变量指定的教师机: ${envTeacher}`)
    presetIp = envTeacher
  } else if (config.teacherIp) {
    console.log(`[discovery] 使用手动配置的教师机: ${config.teacherIp}`)
    presetIp = config.teacherIp
  } else if (config.lastTeacherIp) {
    console.log(`[discovery] 尝试上次连上的教师机: ${config.lastTeacherIp}`)
    presetIp = config.lastTeacherIp
  }

  if (presetIp) {
    agent.setTeacher({ ip: presetIp, port: config.teacherPort || PORTS.CONTROL })
  }
  agent.start()

  // 没有可用地址时立刻开一轮搜索；地址有但连不上，会在重连失败后自动补搜
  if (!presetIp) {
    const ifaces = listIPv4Interfaces()
    console.log(
      `[find] 没有已知教师机地址，开始自动搜索。本机网卡: ${
        ifaces.map((i) => `${i.address}/${i.prefix}(${i.name}${i.virtual ? '·虚拟' : ''})`).join(', ') ||
        '无'
      }`,
    )
    void autoFindTeacher()
  }
}

ipcMain.handle('status:get', () => studentStatus())

/**
 * 遮罩窗口画出第一帧后的回执。
 *
 * 「收到帧」和「画到屏幕上」是两件事：前者只能证明网络通了，
 * 后者才证明学生真的看到了教师屏幕。两条日志要分开看。
 */
ipcMain.on('broadcast:painted', () => {
  if (overlayPainted) return
  overlayPainted = true
  console.log('[overlay] 广播画面已显示（学生端已画出教师屏幕）')
})

ipcMain.handle('teacher:set', (_event, ip: string) => {
  const trimmed = (ip ?? '').trim()
  updateStudentConfig({ teacherIp: trimmed })

  // 手动改地址时打断正在进行的搜索/排队，立即按新地址连
  clearSearchTimer()
  finder?.cancel()
  searchAttempt = 0

  if (trimmed) {
    agent.setTeacher({ ip: trimmed, port: PORTS.CONTROL })
  } else {
    void autoFindTeacher()
  }
  return studentStatus()
})

/** 面板上的「自动搜索」按钮 */
ipcMain.handle('teacher:search', async () => {
  clearSearchTimer()
  finder?.cancel()
  searchAttempt = 0
  await autoFindTeacher()
  return studentStatus()
})

ipcMain.handle('config:set', (_event, patch: Record<string, string>) => {
  updateStudentConfig({
    name: patch['name'] ?? getStudentConfig().name,
    studentNo: patch['studentNo'] ?? getStudentConfig().studentNo,
    seat: patch['seat'] ?? getStudentConfig().seat,
    group: patch['group'] ?? getStudentConfig().group,
  })
  return studentStatus()
})

/* ---------------- 文件 / 作业（M4） ---------------- */

/** 打开「接收文件」目录：没有收到过分发时打开根目录 */
ipcMain.handle('files:open-receive', () => {
  const dir = lastReceived?.dir ?? fileTransfer.receiveRoot
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 目录已存在或无权限：直接交给 shell 处理 */
  }
  void shell.openPath(dir)
  return { ok: true, dir }
})

/**
 * 选择并提交作业文件。
 *
 * 对话框和网络传输都在主进程完成，渲染层只拿结果，
 * 避免学生端页面拿到任意文件系统的写权限。
 */
ipcMain.handle('homework:pick', async () => {
  const session = homeworkSession
  if (!session) return { ok: false, uploaded: 0, reason: '当前没有正在收集的作业' }
  const endpoint = agent.teacherEndpoint
  if (!endpoint) return { ok: false, uploaded: 0, reason: '尚未连接教师机' }

  const result = await dialog.showOpenDialog({
    title: '选择要提交的作业文件',
    buttonLabel: '提交',
    properties: ['openFile', 'multiSelections'],
  })
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, uploaded: 0, reason: '已取消' }
  }

  const config = getStudentConfig()
  return fileTransfer.upload(
    session,
    { ip: endpoint.ip, port: endpoint.port },
    result.filePaths,
    {
      id: getStudentDeviceId(),
      studentNo: config.studentNo,
      name: config.name || getStudentIdentity().hostname,
    },
  )
})

/* ---------------- 日志（M6） ---------------- */

/** 打开日志目录：打包版没有控制台，排障时从面板或托盘直接定位 */
ipcMain.handle('logs:open', () => {
  logger.flush()
  void shell.openPath(logger.dir)
  return { ok: true, dir: logger.dir }
})

ipcMain.handle('unlock:submit', (_event, password: unknown) => handleUnlockSubmit(password))
ipcMain.on('unlock:close', () => unlockWindow?.close())

if (isWatchdogMode()) {
  // 看门狗进程：不申请单实例锁、不建窗口、不启动托盘，只做监控
  const prefix = '--parent-pid='
  const arg = process.argv.find((item) => item.startsWith(prefix))
  const parsed = arg ? Number.parseInt(arg.slice(prefix.length), 10) : 0
  runWatchdog(Number.isFinite(parsed) && parsed > 0 ? parsed : 0)
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // 已有一个实例在跑时，再次执行 `学生端.exe --unlock` 走到这里
    if (argv.includes('--unlock')) {
      openUnlockWindow()
      return
    }
    showPanel()
  })

  void app.whenReady().then(async () => {
    // 打包版不需要菜单栏；开发期保留默认菜单方便重载和 DevTools
    if (app.isPackaged) Menu.setApplicationMenu(null)

    tray.create()
    await bootstrap()

    if (process.argv.includes('--unlock')) {
      openUnlockWindow()
    } else {
      showPanel()
    }
  })

  app.on('window-all-closed', () => {
    // 常驻托盘，不随窗口关闭退出
  })

  app.on('before-quit', (event) => {
    // 受控状态下拒绝退出：学生关窗口/结束任务都不能让客户端消失
    if (!allowQuit && protectionAvailable() && (examLock || guardLock || castActive)) {
      event.preventDefault()
      console.warn('[lock] 当前处于受控状态，已拦截退出请求')
      return
    }
    cleanup()
  })
}