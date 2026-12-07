import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { UnlockCredential } from '@lanclass/shared'
import { studentConfigDir } from '../store.js'

/**
 * 本机保存的应急解锁凭据（PBKDF2 盐 + 结果，绝不含明文）。
 *
 * 由教师端随 `lock.mode` 下发；`--unlock` 窗口用它校验密码。
 * 即使学生能读到这个文件，也算不出原始密码。
 */
function credentialFile(): string {
  return join(studentConfigDir(), 'unlock.json')
}

export function readUnlockCredential(): UnlockCredential | null {
  const file = credentialFile()
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<UnlockCredential>
    if (
      typeof parsed.salt === 'string' &&
      typeof parsed.hash === 'string' &&
      typeof parsed.iterations === 'number'
    ) {
      return { salt: parsed.salt, hash: parsed.hash, iterations: parsed.iterations }
    }
  } catch {
    /* 文件损坏时按「没有凭据」处理 */
  }
  return null
}

export function saveUnlockCredential(credential: UnlockCredential | null): void {
  const file = credentialFile()
  if (!credential) {
    rmSync(file, { force: true })
    return
  }
  try {
    writeFileSync(file, JSON.stringify(credential), 'utf8')
  } catch (err) {
    console.warn('[unlock] 保存解锁凭据失败:', err)
  }
}