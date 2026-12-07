import { dialog, ipcMain, shell } from 'electron'
import { PORTS, QUALITY_PRESETS, type QualityProfile } from '@lanclass/shared'
import { listIPv4Interfaces } from '@lanclass/shared/node'
import { inspectFirewall, openFirewallPorts } from './system/firewall.js'
import { logger } from './logging.js'
import type { TeacherApp } from './teacherApp.js'

type Preset = keyof typeof QUALITY_PRESETS

/** 校验画质档位，非法值一律回落到 detail */
function resolvePreset(value: unknown): Preset {
  return typeof value === 'string' && value in QUALITY_PRESETS ? (value as Preset) : 'detail'
}

/**
 * 注册主进程 <-> 渲染进程 的 IPC 接口。
 *
 * 渲染层不直接持有任何 Node 能力，所有能力都经由这里的白名单方法暴露。
 */
export function registerIpc(app: TeacherApp): void {
  ipcMain.handle('state:get', () => app.getState())

  /**
   * 本机网卡地址列表。
   *
   * 学生机连不上时最常见的动作就是「手动填教师机 IP」，
   * 但教师机装了 VMware / Hyper-V 后会有好几个 192.168.x.x，
   * 老师很难判断该填哪一个——界面直接把真实网卡列出来。
   */
  ipcMain.handle('network:info', () => ({
    port: PORTS.CONTROL,
    addresses: listIPv4Interfaces().map((iface) => ({
      name: iface.name,
      address: iface.address,
      prefix: iface.prefix,
      virtual: iface.virtual,
    })),
  }))

  /** 日志：打开目录 / 提供当前文件路径（页脚按钮与排障用） */
  ipcMain.handle('logs:open', () => {
    logger.flush()
    void shell.openPath(logger.dir)
    return { ok: true, dir: logger.dir, file: logger.file }
  })
  ipcMain.handle('logs:info', () => ({ dir: logger.dir, file: logger.file }))

  /**
   * 防火墙自检。
   *
   * 学生机连不上的第一大原因就是教师机没有放行 7001，而本机访问 7001 永远通
   * （回环流量不过防火墙），老师在教师机这边完全看不出问题。
   */
  ipcMain.handle('firewall:status', async () => {
    const status = await inspectFirewall()
    if (status.checked) {
      const state = status.portsAllowed ? '已放行' : '未放行'
      console.log(
        `[firewall] 7001/7002 ${state}${status.discoveryAllowed ? '' : '，7003/UDP 未放行（只影响自动发现）'}`,
      )
    } else {
      console.log(`[firewall] 自检失败，跳过：${status.reason ?? '未知原因'}`)
    }
    return status
  })

  /** 弹出一次 UAC，把 7001/7002/7003 一次性放行，然后回读确认 */
  ipcMain.handle('firewall:open', () => openFirewallPorts())

  ipcMain.handle('cast:sources', () => app.listSources())

  ipcMain.handle(
    'cast:start',
    (
      _event,
      options: { sourceId: string | null; preset: Preset; targets: string[] },
    ) => {
      const profile: QualityProfile = { ...QUALITY_PRESETS[resolvePreset(options?.preset)] }
      const targets = Array.isArray(options?.targets)
        ? options.targets.filter((id): id is string => typeof id === 'string')
        : []
      app.startBroadcast({
        sourceId: typeof options?.sourceId === 'string' ? options.sourceId : null,
        profile,
        targets,
      })
      return app.getState()
    },
  )

  ipcMain.handle('cast:stop', () => {
    app.stopBroadcast()
    return app.getState()
  })

  ipcMain.handle(
    'monitor:request',
    (_event, options: { deviceId: string; preset: Preset; cursor?: 'always' | 'never' }) => {
      if (typeof options?.deviceId !== 'string') return app.getState()
      app.requestMonitor(
        options.deviceId,
        resolvePreset(options.preset),
        options.cursor === 'never' ? 'never' : 'always',
      )
      return app.getState()
    },
  )

  ipcMain.handle('monitor:stop', (_event, options: { deviceId: string }) => {
    if (typeof options?.deviceId !== 'string') return app.getState()
    app.stopMonitor(options.deviceId)
    return app.getState()
  })

  ipcMain.on('input:mouse', (_event, data: unknown) => {
    routeToStudent(app, data, 'input.mouse')
  })

  ipcMain.on('input:key', (_event, data: unknown) => {
    routeToStudent(app, data, 'input.key')
  })

  ipcMain.on('input:text', (_event, data: unknown) => {
    routeToStudent(app, data, 'input.text')
  })

  ipcMain.handle('cmd:exec', (_event, data: unknown) => {
    if (typeof data !== 'object' || data === null) {
      return { ok: false, reason: '参数错误', sent: 0 }
    }
    const payload = data as { deviceIds?: unknown; command?: unknown; timeoutMs?: unknown }
    const deviceIds = Array.isArray(payload.deviceIds)
      ? payload.deviceIds.filter((item): item is string => typeof item === 'string')
      : []
    const command = typeof payload.command === 'string' ? payload.command : ''
    const timeoutMs = typeof payload.timeoutMs === 'number' ? payload.timeoutMs : undefined
    return app.execCommand(deviceIds, command, timeoutMs)
  })

  ipcMain.handle('lock:set', (_event, enabled: unknown) => {
    app.setLockEnabled(enabled === true)
    return app.getState()
  })

  ipcMain.handle('lock:set-password', (_event, password: unknown) =>
    app.setUnlockPassword(typeof password === 'string' ? password : ''),
  )

  ipcMain.on('control:takeover', (_event, data: unknown) => {
    if (typeof data !== 'object' || data === null) return
    const deviceId = (data as { deviceId?: unknown }).deviceId
    const enabled = (data as { enabled?: unknown }).enabled
    if (typeof deviceId !== 'string' || typeof enabled !== 'boolean') return
    app.setTakeover(deviceId, enabled)
  })

  /* ---------------- 录制 / 回放（M3） ---------------- */

  ipcMain.handle('recording:start', () => {
    app.startRecording()
    return app.getState()
  })

  ipcMain.handle('recording:stop', () => {
    app.stopRecording()
    return app.getState()
  })

  ipcMain.handle('recording:list', () => app.listRecordings())

  ipcMain.handle('recording:play', (_event, file: unknown) => {
    if (typeof file !== 'string' || file.length === 0) {
      return { ok: false, reason: '无效的录像路径' }
    }
    return app.openRecording(file)
  })

  ipcMain.handle('recording:reveal', (_event, file: unknown) => {
    if (typeof file !== 'string' || file.length === 0) {
      return { ok: false, reason: '无效的录像路径' }
    }
    return app.revealRecording(file)
  })

  // 回放窗口自己的控制（播放/暂停、拖动进度）
  ipcMain.on('replay:toggle', () => app.toggleReplay())
  ipcMain.on('replay:ready', () => app.replayReady())
  ipcMain.on('replay:seek', (_event, ms: unknown) => {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return
    app.seekReplay(ms)
  })

  /* ---------------- 监考截图（M3） ---------------- */

  ipcMain.handle('screenshot:save', (_event, data: unknown) => {
    if (typeof data !== 'object' || data === null) {
      return { ok: false, reason: '参数错误' }
    }
    const deviceId = (data as { deviceId?: unknown }).deviceId
    if (typeof deviceId !== 'string' || deviceId.length === 0) {
      return { ok: false, reason: '参数错误' }
    }
    return app.saveScreenshot(deviceId)
  })
/* ---------------- 文件分发 / 作业收集（M4） ---------------- */

  ipcMain.handle('files:snapshot', () => app.getFilesSnapshot())

  /** 弹出文件选择框，返回绝对路径（渲染层只用于展示与再次提交） */
  ipcMain.handle('files:pick', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择要分发给学生机的文件',
      buttonLabel: '选择',
      properties: ['openFile', 'multiSelections'],
    })
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle('files:share', (_event, data: unknown) => {
    const payload = data as { paths?: unknown; title?: unknown; targets?: unknown } | null
    const paths = Array.isArray(payload?.paths)
      ? payload.paths.filter((item): item is string => typeof item === 'string')
      : []
    if (paths.length === 0) return { ok: false, reason: '还没有选择文件', sent: 0 }
    const targets = Array.isArray(payload?.targets)
      ? payload.targets.filter((item): item is string => typeof item === 'string')
      : []
    const title = typeof payload?.title === 'string' ? payload.title : ''
    return app.shareFiles(paths, title, targets)
  })

  ipcMain.handle('homework:start', (_event, data: unknown) => {
    const payload = data as { title?: unknown; targets?: unknown } | null
    const targets = Array.isArray(payload?.targets)
      ? payload.targets.filter((item): item is string => typeof item === 'string')
      : []
    const title = typeof payload?.title === 'string' ? payload.title : ''
    return app.startHomework(title, targets)
  })

  ipcMain.handle('homework:stop', () => app.stopHomework())

  ipcMain.handle('homework:reveal', (_event, dir: unknown) => {
    if (typeof dir !== 'string' || dir.length === 0) return { ok: false, reason: '无效的目录' }
    return app.revealHomework(dir)
  })
}

/**
 * 把输入事件转发给指定学生机。
 *
 * 未指定 deviceId 时不转发 —— 远程控制必须明确目标，
 * 避免误操作到全部机器。
 */
function routeToStudent(
  app: TeacherApp,
  data: unknown,
  type: 'input.mouse' | 'input.key' | 'input.text',
): void {
  if (typeof data !== 'object' || data === null) return
  const deviceId = (data as { deviceId?: unknown }).deviceId
  if (typeof deviceId !== 'string' || deviceId.length === 0) return
  app.sendToStudent(deviceId, type, data)
}
