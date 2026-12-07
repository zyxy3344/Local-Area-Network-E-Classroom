import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QUALITY_PRESETS, type StudentDevice } from '@lanclass/shared'
import type { TeacherApp } from './teacherApp.js'

/**
 * 冒烟测试钩子。
 *
 * 仅在环境变量 `LANCLASS_SMOKE=1` 时启用：学生机接入后自动开始广播，
 * 并自动请求该机回传监考画面，从而在没有人工操作界面的情况下
 * 验证「教师画面 -> 学生机」与「学生机画面 -> 教师端」两条数据通路。
 *
 * 随后还会跑一遍 M3 的录制链路：录制几秒 -> 截图 -> 停止 -> 扫描录像文件，
 * 确认容器格式可写可读（回放窗口本身是 UI，自动化只校验到帧索引这一层）。
 *
 * 正常运行时这段逻辑完全不执行。
 */
export function attachSmokeHooks(app: TeacherApp): void {
  if (process.env['LANCLASS_SMOKE'] !== '1') return

  /**
   * 只认「本机拉起的那个学生端」。
   *
   * 机房里往往还有真实学生机在跑，它们断线重连时也会触发 `device-joined`，
   * 每来一次就把广播/录制/收作业的自动流程重跑一遍，帧率统计窗口被反复清零，
   * 测试就会莫名其妙地失败。开启后只处理来自回环地址的连接。
   */
  const localOnly = process.env['LANCLASS_SMOKE_LOCAL'] === '1'
  const isLocal = (remote: string): boolean =>
    !localOnly ||
    remote === '' ||
    remote === '127.0.0.1' ||
    remote === '::1' ||
    remote === '::ffff:127.0.0.1'

  app.on('device-joined', (device: StudentDevice, remote: string = '') => {
    if (!isLocal(remote)) {
      console.log(`[smoke] 忽略其它学生机: ${device.name} (${remote})`)
      return
    }
    console.log(`[smoke] 设备接入，3 秒后自动开始广播并请求监看: ${device.name}`)
    setTimeout(() => {
      app.startBroadcast({
        sourceId: null,
        profile: { ...QUALITY_PRESETS.detail },
        targets: [],
      })
      app.requestMonitor(device.id, 'detail')

      // 广播跑起来后再开始录制，录制复用广播已编码的帧
      setTimeout(() => {
        const started = app.startRecording()
        console.log(`[smoke] 开始录制: ${started.file ?? '失败'}`)
      }, 1500)

      setTimeout(() => {
        const status = app.recordingStatus()
        const shot = app.saveScreenshot(device.id)
        console.log(`[smoke] 截图: ${shot.ok ? shot.path : `失败 (${shot.reason})`}`)
        app.stopRecording()

        const list = app.listRecordings()
        const newest = list[0]
        const frames = newest?.frames ?? 0
        // 顺带验证回放窗口能打开（只到「窗口创建成功」这一层，播放本身靠肉眼）
        const replay = newest ? app.openRecording(newest.path) : { ok: false }
        console.log(`[smoke] 回放窗口: ${replay.ok}`)
        if (status.frames > 0 && frames > 0 && shot.ok) {
          console.log(
            `[smoke] 录制回放自检通过: ${frames} 帧 / ${newest?.durationMs ?? 0} ms / ${newest?.sizeBytes ?? 0} 字节`,
          )
        } else {
          console.log(
            `[smoke] 录制回放自检失败: 录制帧=${status.frames} 扫描帧=${frames} 截图=${shot.ok}`,
          )
        }
        app.stopBroadcast()

        // 再跑一轮广播：验证隐藏采集窗口复用 + 采集代际切换（停止后能正常再开）
        setTimeout(() => {
          app.startBroadcast({
            sourceId: null,
            profile: { ...QUALITY_PRESETS.detail },
            targets: [],
          })
          setTimeout(() => {
            const running = app.getState().broadcastActive
            app.stopBroadcast()
            console.log(`[smoke] 广播重启完成: 第二轮广播${running ? '已运行' : '未运行'}`)
          }, 8000)
        }, 2000)
      }, 7000)
    }, 3000)

    // M4：文件分发 + 作业收集（下载 → 学生回执 → 上传 → 教师落盘）
    setTimeout(() => {
      const sample = join(tmpdir(), 'lanclass-smoke-share.txt')
      try {
        writeFileSync(sample, `smoke share ${new Date().toISOString()}\n`)
      } catch (err) {
        console.error('[smoke] 生成分发文件失败:', err)
        return
      }
      const share = app.shareFiles([sample], '冒烟分发', [device.id])
      console.log(
        `[smoke] 文件分发: ${share.ok ? `已下发 ${share.sent} 台学生机` : `失败 (${share.reason})`}`,
      )

      setTimeout(() => {
        const homework = app.startHomework('冒烟作业', [device.id])
        console.log(
          `[smoke] 开始收作业: ${homework.ok ? `已通知 ${homework.sent} 台学生机` : `失败 (${homework.reason})`}`,
        )

        setTimeout(() => {
          const snapshot = app.getFilesSnapshot()
          const shareDone = snapshot.share?.done.length ?? 0
          const submissions = snapshot.collection?.submissions.length ?? 0
          const pass = shareDone >= 1 && submissions >= 1
          console.log(
            `[smoke] 文件与作业自检${pass ? '通过' : '失败'}: 分发完成=${shareDone} 台, 作业提交=${submissions} 份`,
          )
          app.stopHomework()
        }, 6000)
      }, 2000)
    }, 12_000)
  })

  // M5：终端命令下发 -> 学生执行 -> 结果回传（含中文输出编码校验）
  let commandSent = false
  app.on('device-joined', (device: StudentDevice, remote: string = '') => {
    if (commandSent || !isLocal(remote)) return
    commandSent = true
    setTimeout(() => {
      const result = app.execCommand(
        [device.id],
        'Write-Output "终端自检-通过"',
        10_000,
      )
      console.log(
        `[smoke] 终端命令下发: ${result.ok ? `已发往 ${result.sent} 台` : `失败 (${result.reason})`}`,
      )
    }, 21_000)
  })

  /**
   * 全班监看档（wall）验证。
   *
   * 默认不跑：它只是教师端多加一个低档位，协议没变，常规冒烟不需要覆盖；
   * 调档位（帧率/分辨率）时用 `LANCLASS_SMOKE_WALL=1 npm run smoke` 验一下
   * 「教师端下发 -> 学生机按新参数重启采集 -> 首帧分辨率对得上」。
   */
  if (process.env['LANCLASS_SMOKE_WALL'] === '1') {
    let wallRequested = false
    app.on('device-joined', (device: StudentDevice, remote: string = '') => {
      if (wallRequested || !isLocal(remote)) return
      wallRequested = true
      setTimeout(() => {
        app.requestMonitor(device.id, 'wall')
        console.log('[smoke] 全班监看档下发: wall')
        // 停掉，避免把学生机一直留在采集状态
        setTimeout(() => {
          app.stopMonitor(device.id)
          console.log('[smoke] 全班监看档已停止')
        }, 5000)
      }, 26_000)
    })
  }
}