/** 设备角色 */
export type DeviceRole = 'teacher' | 'student'

/** 设备在线状态机 */
export type DeviceStatus = 'online' | 'offline' | 'locked' | 'busy'

/** 设备身份信息（发现包与握手包共用） */
export interface DeviceIdentity {
  /** 稳定唯一 ID（首次运行生成后持久化） */
  id: string
  /** 展示名，默认取计算机名 */
  name: string
  hostname: string
  role: DeviceRole
  ip: string
  os: string
  /** 应用版本 */
  version: string
}

/** 屏幕信息 */
export interface ScreenInfo {
  width: number
  height: number
  scaleFactor: number
}

/** 学生机设备 */
export interface StudentDevice extends DeviceIdentity {
  role: 'student'
  status: DeviceStatus
  screen: ScreenInfo
  /** 学号，可由教师机下发后持久化 */
  studentNo?: string
  /** 座位号 */
  seat?: string
  /** 分组（按机房座位区划分） */
  group?: string
  /** 是否处于考试锁定模式 */
  locked: boolean
  /** 最近一次收到数据的时间戳 */
  lastSeen: number
}

/** 教师端设备 */
export interface TeacherDevice extends DeviceIdentity {
  role: 'teacher'
  status: DeviceStatus
  screen: ScreenInfo
  lastSeen: number
}
