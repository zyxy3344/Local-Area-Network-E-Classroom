import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { UnlockCredential } from '../protocol/messages'

/**
 * 应急解锁密码的派生与校验。
 *
 * 学生端只保存 `UnlockCredential`（盐 + PBKDF2 结果），不保存明文；
 * 教师端在设置密码时派生一次，随 `lock.mode` 下发。
 */

const ITERATIONS = 120_000
const KEY_LENGTH = 32

/** 由明文密码派生出一份可下发的凭据 */
export function deriveUnlockCredential(password: string): UnlockCredential {
  const salt = randomBytes(16).toString('base64')
  const hash = pbkdf2Sync(password, salt, ITERATIONS, KEY_LENGTH, 'sha256').toString('base64')
  return { salt, hash, iterations: ITERATIONS }
}

/** 校验明文密码是否匹配凭据；没有凭据时一律返回 false */
export function verifyUnlockPassword(
  password: string,
  credential: UnlockCredential | null | undefined,
): boolean {
  if (!credential || !credential.salt || !credential.hash) return false
  let expected: Buffer
  try {
    expected = Buffer.from(credential.hash, 'base64')
  } catch {
    return false
  }
  if (expected.length === 0) return false
  const iterations =
    Number.isFinite(credential.iterations) && credential.iterations > 0
      ? credential.iterations
      : ITERATIONS
  try {
    const actual = pbkdf2Sync(password, credential.salt, iterations, expected.length, 'sha256')
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}