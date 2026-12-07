import type { LanClassTeacherApi } from './index'

declare global {
  interface Window {
    lanclass: LanClassTeacherApi
  }
}

export {}
