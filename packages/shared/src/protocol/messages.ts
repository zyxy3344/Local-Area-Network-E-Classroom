import type { Envelope } from './envelope'
import type { DeviceIdentity, ScreenInfo, StudentDevice } from '../types/device'
import type { QualityProfile, StreamCodecId } from '../types/stream'

/* ------------------------------------------------------------------ */
/* 握手 / 心跳                                                          */
/* ------------------------------------------------------------------ */

export interface HelloData {
  identity: DeviceIdentity
  screen?: ScreenInfo
  studentNo?: string
  seat?: string
  group?: string
  codec?: StreamCodecId
}

export interface WelcomeData {
  identity: DeviceIdentity
  screen: ScreenInfo
  serverTime: number
}

export interface ByeData {
  reason: string
}

export interface ErrorData {
  message: string
}

/* ------------------------------------------------------------------ */
/* 设备管理                                                            */
/* ------------------------------------------------------------------ */

export interface DeviceInfoData {
  device: StudentDevice
}

export interface DeviceListData {
  devices: StudentDevice[]
}

export interface DeviceOfflineData {
  deviceId: string
}

/* ------------------------------------------------------------------ */
/* 屏幕广播（教师端 -> 学生端）                                          */
/* ------------------------------------------------------------------ */

export interface CastStartData {
  /** Electron desktopCapturer 的 sourceId */
  sourceId: string
  width: number
  height: number
  fps: number
  /** JPEG 质量 1-100 */
  quality: number
}

export interface CastStopData {
  reason?: string
}

export interface CastStateData {
  active: boolean
  /** 已连上的目标学生机数量 */
  targets: number
}

/* ------------------------------------------------------------------ */
/* 监考预览（学生端 -> 教师端）                                          */
/* ------------------------------------------------------------------ */

export interface MonitorRequestData {
  deviceId: string
  profile: QualityProfile
  /**
   * 采集画面里是否带鼠标指针。
   *
   * 远程接管时置为 `never`：指针由教师端本地光标即时跟随，画面里的指针
   * 最多只有 ~24fps，两个指针叠在一起会显得「拖影 + 卡顿」。
   * 普通监看保持 `always`，方便看学生自己怎么操作。
   */
  cursor?: 'always' | 'never'
}

export interface MonitorStopData {
  deviceId: string
}

export interface MonitorStateData {
  /** 当前正在回传画面的设备 */
  active: string[]
}

/* ------------------------------------------------------------------ */
/* 远程键鼠输入（教师端 -> 学生端）                                      */
/* ------------------------------------------------------------------ */

export type MouseButton = 'left' | 'right' | 'middle'
export type MouseAction = 'move' | 'down' | 'up' | 'click' | 'doubleclick' | 'wheel'

export interface MouseInputData {
  /** 归一化横坐标 0..1，相对教师屏幕 */
  x: number
  /** 归一化纵坐标 0..1，相对教师屏幕 */
  y: number
  button: MouseButton
  action: MouseAction
  /** 滚轮滚动量 */
  delta?: number
}

export interface KeyInputData {
  /** Windows 虚拟键码 */
  vk: number
  /** 键盘扫描码（用于保证中文输入法下也能正确注入） */
  sc: number
  action: 'down' | 'up'
  shift?: boolean
  ctrl?: boolean
  alt?: boolean
  win?: boolean
}

export interface TextInputData {
  text: string
}

/* ------------------------------------------------------------------ */
/* 文件与作业                                                          */
/* ------------------------------------------------------------------ */

export interface FsEntry {
  name: string
  isDirectory: boolean
  size: number
  mtime: number
}

export interface FsListData {
  path: string
}

export interface FsListResultData {
  path: string
  entries: FsEntry[]
}

/** 教师端分发的单个文件（下载地址相对教师端 7001） */
export interface FileOfferItem {
  id: string
  name: string
  size: number
  /** 例如 /lanclass/files/<token>，学生端拼成 http://<teacher>:7001<path> */
  path: string
}

/** 教师端 -> 学生端：分发一批文件 */
export interface FileOfferData {
  batchId: string
  title: string
  files: FileOfferItem[]
  totalBytes: number
}

/** 学生端 -> 教师端：分发批次在本机的接收进度 */
export interface FileStateData {
  batchId: string
  state: 'downloading' | 'done' | 'failed'
  received?: number
  total?: number
  dir?: string
  error?: string
}

/** 教师端 -> 学生端：开始收集作业 */
export interface HomeworkCollectData {
  sessionId: string
  title: string
  /** POST 上传地址（相对教师端 7001），已带 session 参数 */
  uploadPath: string
  /** 单文件大小上限（字节） */
  maxBytes: number
}

/** 教师端 -> 学生端：结束收集 */
export interface HomeworkStopData {
  sessionId: string
  reason?: string
}

/* ---- 教师端文件/作业面板用的快照类型 ---- */

export interface FileShareProgress {
  batchId: string
  title: string
  fileCount: number
  totalBytes: number
  targets: string[]
  done: string[]
  failed: string[]
  createdAt: number
}

export interface HomeworkSubmission {
  deviceId: string
  /** 学号 姓名（没有学号时用显示名） */
  label: string
  fileName: string
  size: number
  receivedAt: number
}

export interface HomeworkSession {
  sessionId: string
  title: string
  /** 本机保存目录 */
  dir: string
  active: boolean
  maxBytes: number
  /** 下发过收集通知的设备（空表示当时所有在线设备） */
  targets: string[]
  submissions: HomeworkSubmission[]
  createdAt: number
}

export interface FileHubSnapshot {
  share: FileShareProgress | null
  collection: HomeworkSession | null
}

/* ------------------------------------------------------------------ */
/* 终端管理                                                            */
/* ------------------------------------------------------------------ */

export interface CmdExecData {
  /** 教师端生成的请求 ID，用于把结果对回某一次下发 */
  requestId: string
  /** PowerShell 命令（经由 -EncodedCommand 执行，不受引号/中文影响） */
  command: string
  /** 执行超时毫秒，教师端限制在 1~60 秒 */
  timeoutMs?: number
}

export interface CmdResultData {
  requestId: string
  ok: boolean
  /** 进程退出码；超时/被杀时为 null */
  exitCode: number | null
  durationMs: number
  /** 标准输出（已做 UTF-8 解码，最多 64 KB） */
  output?: string
  /** 标准错误或超时/启动失败说明 */
  error?: string
  /** 输出超过上限被截断 */
  truncated?: boolean
}

/* ------------------------------------------------------------------ */
/* 考试锁定                                                            */
/* ------------------------------------------------------------------ */

/** 应急解锁密码凭据（只存 PBKDF2 结果，不存明文） */
export interface UnlockCredential {
  /** base64 随机盐 */
  salt: string
  /** base64 PBKDF2-SHA256 结果 */
  hash: string
  iterations: number
}

export interface LockModeData {
  enabled: boolean
  /** 学生端上报：当前是否处于「断联保护锁」（教师端下发时忽略） */
  guard?: boolean
  /** 教师端下发：应急解锁凭据，仅 enabled=true 时携带 */
  unlock?: UnlockCredential
}

/**
 * 接管模式。
 *
 * 教师端点「接管」后，学生机需要隐藏广播遮罩，
 * 否则注入的键鼠事件会被全屏遮罩吞掉，操作落在遮罩上而非真实桌面。
 */
export interface TakeoverData {
  enabled: boolean
}

/* ------------------------------------------------------------------ */
/* 报文类型总表                                                        */
/* ------------------------------------------------------------------ */

export interface MessageMap {
  'hello': HelloData
  'welcome': WelcomeData
  'ping': null
  'pong': null
  'bye': ByeData
  'error': ErrorData

  'device.info': DeviceInfoData
  'device.list': DeviceListData
  'device.online': DeviceInfoData
  'device.offline': DeviceOfflineData

  'cast.start': CastStartData
  'cast.stop': CastStopData
  'cast.state': CastStateData

  'monitor.request': MonitorRequestData
  'monitor.stop': MonitorStopData
  'monitor.state': MonitorStateData

  'input.mouse': MouseInputData
  'input.key': KeyInputData
  'input.text': TextInputData

  'fs.list': FsListData
  'fs.list.result': FsListResultData

  'file.offer': FileOfferData
  'file.state': FileStateData
  'homework.collect': HomeworkCollectData
  'homework.stop': HomeworkStopData

  'cmd.exec': CmdExecData
  'cmd.result': CmdResultData

  'lock.mode': LockModeData
  'lock.state': LockModeData
  'control.takeover': TakeoverData
}

export type MessageType = keyof MessageMap

/** 判别联合，便于 switch 时自动收窄 data 类型 */
export type ControlMessage = {
  [K in MessageType]: Envelope<K, MessageMap[K]>
}[MessageType]

export const MESSAGE_TYPES = [
  'hello',
  'welcome',
  'ping',
  'pong',
  'bye',
  'error',
  'device.info',
  'device.list',
  'device.online',
  'device.offline',
  'cast.start',
  'cast.stop',
  'cast.state',
  'monitor.request',
  'monitor.stop',
  'monitor.state',
  'input.mouse',
  'input.key',
  'input.text',
  'fs.list',
  'fs.list.result',
  'file.offer',
  'file.state',
  'homework.collect',
  'homework.stop',
  'cmd.exec',
  'cmd.result',
  'lock.mode',
  'lock.state',
  'control.takeover',
] as const satisfies readonly MessageType[]

const TYPE_SET: ReadonlySet<string> = new Set(MESSAGE_TYPES)

export function isMessageType(t: string): t is MessageType {
  return TYPE_SET.has(t)
}
