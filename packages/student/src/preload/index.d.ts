import type { LanClassStudentApi } from './index'

declare global {
  interface Window {
    lanclass: LanClassStudentApi
  }
}

export {}
