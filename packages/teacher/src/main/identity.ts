import { app, screen } from 'electron'
import { arch, hostname, release } from 'node:os'
import { getLocalIPv4 } from '@lanclass/shared/node'
import type { DeviceIdentity, ScreenInfo } from '@lanclass/shared'
import { JsonStore, userDataFile } from './store.js'

interface TeacherConfig extends Record<string, unknown> {
  deviceId: string
  name: string
}

const configStore = new JsonStore<TeacherConfig>(userDataFile('teacher', 'config.json'), {
  deviceId: '',
  name: '',
})

/** 教师端稳定设备 ID：首次运行生成后持久化 */
export function getTeacherDeviceId(): string {
  const cfg = configStore.read()
  if (cfg.deviceId) return cfg.deviceId
  const generated = `teacher-${Math.random().toString(36).slice(2, 10)}`
  configStore.write({ deviceId: generated })
  return generated
}

export function getTeacherName(): string {
  const cfg = configStore.read()
  if (cfg.name) return cfg.name
  return hostname()
}

export function setTeacherName(name: string): void {
  configStore.write({ name })
}

/** 当前主显示器信息 */
export function getPrimaryScreen(): ScreenInfo {
  const display = screen.getPrimaryDisplay()
  return {
    width: display.bounds.width,
    height: display.bounds.height,
    scaleFactor: display.scaleFactor,
  }
}

export function getTeacherIdentity(): DeviceIdentity {
  return {
    id: getTeacherDeviceId(),
    name: getTeacherName(),
    hostname: hostname(),
    role: 'teacher',
    ip: getLocalIPv4(),
    os: `${release()} ${arch()}`,
    version: app.getVersion(),
  }
}
