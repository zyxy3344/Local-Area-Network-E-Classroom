import { app, screen } from 'electron'
import { arch, hostname, release } from 'node:os'
import { getLocalIPv4 } from '@lanclass/shared/node'
import type { DeviceIdentity, ScreenInfo } from '@lanclass/shared'
import { JsonStore, studentConfigDir } from './store.js'
import { join } from 'node:path'

interface StudentConfig extends Record<string, unknown> {
  deviceId: string
  name: string
  studentNo: string
  seat: string
  group: string
  /** 手动指定教师机地址；留空则依赖 UDP 自动发现 */
  teacherIp: string
  /** 上次成功连上的教师机地址，由程序自动记录，用于下次启动优先重连 */
  lastTeacherIp: string
  teacherPort: number
  autoStart: boolean
}

const configStore = new JsonStore<StudentConfig>(join(studentConfigDir(), 'config.json'), {
  deviceId: '',
  name: '',
  studentNo: '',
  seat: '',
  group: '',
  teacherIp: '',
  lastTeacherIp: '',
  teacherPort: 7001,
  autoStart: false,
})

export function getStudentDeviceId(): string {
  const cfg = configStore.read()
  if (cfg.deviceId) return cfg.deviceId
  const generated = `student-${Math.random().toString(36).slice(2, 10)}`
  configStore.write({ deviceId: generated })
  return generated
}

export function getStudentConfig(): StudentConfig {
  return configStore.read()
}

export function updateStudentConfig(patch: Partial<StudentConfig>): StudentConfig {
  return configStore.write(patch)
}

/** 学生机显示名：优先用学号，其次计算机名 */
export function getStudentName(): string {
  const cfg = configStore.read()
  if (cfg.name) return cfg.name
  if (cfg.studentNo) return cfg.studentNo
  return hostname()
}

export function getPrimaryScreen(): ScreenInfo {
  const display = screen.getPrimaryDisplay()
  return {
    width: display.bounds.width,
    height: display.bounds.height,
    scaleFactor: display.scaleFactor,
  }
}

export function getStudentIdentity(): DeviceIdentity {
  return {
    id: getStudentDeviceId(),
    name: getStudentName(),
    hostname: hostname(),
    role: 'student',
    ip: getLocalIPv4(),
    os: `${release()} ${arch()}`,
    version: app.getVersion(),
  }
}
