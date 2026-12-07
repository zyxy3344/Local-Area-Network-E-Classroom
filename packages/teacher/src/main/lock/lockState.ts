import type { UnlockCredential } from '@lanclass/shared'
import { deriveUnlockCredential } from '@lanclass/shared/node'
import { JsonStore, userDataFile } from '../store.js'

/**
 * 教师端的锁定状态与应急解锁凭据。
 *
 * 锁定状态必须持久化：教师端重启后如果回到「未锁定」，学生端 hello 同步时
 * 会把正在考试的学生机解锁。密码只保存 PBKDF2 结果，学生端拿到的也是它。
 */
interface TeacherLockConfig extends Record<string, unknown> {
  enabled: boolean
  unlock: UnlockCredential | null
}

const store = new JsonStore<TeacherLockConfig>(userDataFile('teacher', 'lock.json'), {
  enabled: false,
  unlock: null,
})

export function readLockEnabled(): boolean {
  return store.read().enabled === true
}

export function writeLockEnabled(enabled: boolean): void {
  store.write({ enabled })
}

export function readUnlockCredential(): UnlockCredential | null {
  const value = store.read().unlock
  if (!value || typeof value.salt !== 'string' || typeof value.hash !== 'string') return null
  return value
}

export function hasUnlockPassword(): boolean {
  return readUnlockCredential() !== null
}

/** 设置（或覆盖）应急解锁密码，返回派生出的凭据 */
export function saveUnlockPassword(password: string): UnlockCredential {
  const credential = deriveUnlockCredential(password)
  store.write({ unlock: credential })
  return credential
}

export function clearUnlockPassword(): void {
  store.write({ unlock: null })
}