import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

/**
 * 端到端冒烟测试。
 *
 * 依次启动教师端与学生端，验证：
 *   1. 教师端 7001 / 7002 / 7003 正常监听
 *   2. 学生机通过控制通道完成握手并出现在设备列表
 *   3. 学生机建立视频流连接
 *
 * 同机联调时 Windows 只会把 UDP 广播交给先绑定的那个套接字，
 * 因此这里用 LANCLASS_TEACHER=127.0.0.1 显式指定教师机地址。
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = join(root, 'node_modules', 'electron', 'dist', 'electron.exe')

const log = (message) => console.log(`[smoke] ${message}`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function probeTcp(port, host = '127.0.0.1', timeout = 1500) {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host })
    const done = (ok) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeout)
    socket.on('connect', () => done(true))
    socket.on('error', () => done(false))
    socket.on('timeout', () => done(false))
  })
}

const children = []

function launch(name, appDir, env = {}) {
  const child = spawn(electron, [join(root, 'packages', appDir)], {
    cwd: join(root, 'packages', appDir),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const lines = []
  const collect = (stream) => {
    stream.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) lines.push(`[${name}] ${line}`)
      }
    })
  }
  collect(child.stdout)
  collect(child.stderr)
  children.push({ name, child, lines })
  return lines
}

function cleanup() {
  for (const { child } of children) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
}

function fail(message, lines) {
  console.error(`[smoke] 失败: ${message}`)
  if (lines?.length) {
    console.error('--- 应用输出 ---')
    for (const line of lines.slice(-30)) console.error(line)
  }
  cleanup()
  process.exit(1)
}

async function main() {
  if (!existsSync(electron)) {
    console.error(`[smoke] 找不到 electron: ${electron}，请先执行 npm install && npm run build`)
    process.exit(1)
  }

  log('启动教师端...')
  const smokeFiles = join(tmpdir(), `lanclass-smoke-${process.pid}`)
  const logDir = join(smokeFiles, 'logs')
  const teacherLines = launch('teacher', 'teacher', {
    LANCLASS_SMOKE: '1',
    // 只认本机拉起的学生端：机房里真实学生机重连时会反复触发 device-joined
    LANCLASS_SMOKE_LOCAL: '1',
    // 可选：额外验证全班监看档（wall）的采集参数下发
    ...(process.env.LANCLASS_SMOKE_WALL ? { LANCLASS_SMOKE_WALL: process.env.LANCLASS_SMOKE_WALL } : {}),
    // 分发的作业别落到真实「文档」目录
    LANCLASS_HOMEWORK_DIR: join(smokeFiles, 'homework'),
    // 日志写到临时目录，别混进 %APPDATA%
    LANCLASS_LOG_DIR: logDir,
  })

  // 等待控制通道就绪
  let controlReady = false
  for (let i = 0; i < 30; i++) {
    if (await probeTcp(7001)) {
      controlReady = true
      break
    }
    await sleep(500)
  }
  if (!controlReady) fail('教师端 7001 未就绪', teacherLines)
  log('教师端控制通道 7001 已就绪')

  if (!(await probeTcp(7002))) fail('教师端 7002 未就绪', teacherLines)
  log('教师端视频流通道 7002 已就绪')

  log('启动学生端...')
  const studentLines = launch('student', 'student', {
    LANCLASS_TEACHER: '127.0.0.1',
    // 冒烟测试不启用防护层：否则开发机上会写注册表、装键盘钩子、把自己锁住
    LANCLASS_NO_PERSIST: '1',
    LANCLASS_NO_WATCHDOG: '1',
    LANCLASS_NO_GUARD: '1',
    // M4：收到收作业通知后自动生成并提交一个文件
    LANCLASS_SMOKE: '1',
    LANCLASS_RECEIVE_DIR: join(smokeFiles, 'receive'),
    LANCLASS_LOG_DIR: logDir,
  })

  // 等待学生机出现在设备列表
  let registered = false
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    if (teacherLines.some((line) => line.includes('学生机接入'))) {
      registered = true
      break
    }
  }
  if (!registered) fail('学生机未能在 20 秒内完成握手', [...teacherLines, ...studentLines])
  log('学生机握手成功，已加入设备列表')

  // 等待视频流连接建立
  let streamReady = false
  for (let i = 0; i < 20; i++) {
    await sleep(500)
    const lines = studentLines.join('\n')
    if (lines.includes('ECONNREFUSED') === false && (await probeTcp(7002))) {
      streamReady = true
      break
    }
  }
  if (!streamReady) fail('学生机视频流连接未建立', [...teacherLines, ...studentLines])
  log('视频流通道连接正常')

  // 等待教师端开始广播（由 LANCLASS_SMOKE 钩子自动触发）
  let broadcasting = false
  for (let i = 0; i < 30; i++) {
    await sleep(500)
    if (teacherLines.some((line) => line.includes('开始广播'))) {
      broadcasting = true
      break
    }
  }
  if (!broadcasting) fail('教师端未开始广播', [...teacherLines, ...studentLines])
  log('教师端广播已启动')

  // 通路 1：教师画面 -> 学生机
  let studentGotFrame = false
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    if (studentLines.some((line) => line.includes('收到教师广播画面'))) {
      studentGotFrame = true
      break
    }
  }
  if (!studentGotFrame) {
    fail('学生机未收到教师广播画面', [...teacherLines, ...studentLines])
  }

  // 收到帧 != 看得到：学生端必须先收到 cast.start 才会弹全屏遮罩，
  // 再把这个帧画到画布上。只检查前者会漏掉「有画面数据但屏幕上什么都没有」。
  let overlayPainted = false
  for (let i = 0; i < 20; i++) {
    await sleep(500)
    if (studentLines.some((line) => line.includes('广播画面已显示'))) {
      overlayPainted = true
      break
    }
  }
  if (!overlayPainted) {
    fail('学生端收到帧但没有把画面显示出来（缺少 cast.start 或遮罩未创建）', [
      ...teacherLines,
      ...studentLines,
    ])
  }
  log('通路 1 通过：教师画面 -> 学生机（遮罩已显示）')

  // 通路 2：学生机画面 -> 教师端
  let teacherGotFrame = false
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    if (teacherLines.some((line) => line.includes('收到学生机监考画面'))) {
      teacherGotFrame = true
      break
    }
  }
  if (!teacherGotFrame) {
    fail('教师端未收到学生机监考画面', [...teacherLines, ...studentLines])
  }
  log('通路 2 通过：学生机画面 -> 教师端')

  // 通路 3：录制 -> 录像文件 -> 帧索引（M3）
  let recordLine = null
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    recordLine = teacherLines.find((line) => line.includes('录制回放自检'))
    if (recordLine) break
  }
  if (!recordLine) fail('未等到录制自检结果', [...teacherLines, ...studentLines])
  if (recordLine.includes('失败')) fail(`录制自检未通过：${recordLine}`, [...teacherLines, ...studentLines])
  log('通路 3 通过：录制 -> 录像文件 -> 帧索引')

  // 回放窗口能否打开（播放节奏需要肉眼确认，这里只验证文件解析与窗口创建）
  let replayLine = null
  for (let i = 0; i < 20; i++) {
    replayLine = teacherLines.find((line) => line.includes('回放窗口:'))
    if (replayLine) break
    await sleep(500)
  }
  if (!replayLine || !replayLine.includes('true')) {
    fail(`回放窗口未能打开：${replayLine ?? '无输出'}`, [...teacherLines, ...studentLines])
  }
  log('通路 4 通过：录像文件可被回放窗口解析')

  // 渲染层连上主进程后推首帧，才算回放链路真正打通
  let replayReadyLine = null
  let replayFrameLine = false
  for (let i = 0; i < 20; i++) {
    replayReadyLine = teacherLines.find((line) => line.includes('回放窗口就绪'))
    replayFrameLine = teacherLines.some((line) => line.includes('首帧已推送'))
    if (replayReadyLine && replayFrameLine) break
    await sleep(500)
  }
  if (!replayReadyLine) fail('回放窗口渲染层未就绪（preload 或入口可能有问题）', [...teacherLines, ...studentLines])
  if (!replayFrameLine) fail('回放窗口未收到首帧', [...teacherLines, ...studentLines])
  log('通路 5 通过：回放窗口收到首帧')

  // 通路 6：广播重复启停 + 采集帧率达标
  // 采集窗口是复用的，第二次 start 走的是「已有窗口重新下发参数」这条路径，
  // 帧率统计同时能兜住「采集管线退化成 2 fps」这种回归。
  let restartLine = null
  for (let i = 0; i < 40; i++) {
    restartLine = teacherLines.find((line) => line.includes('广播重启完成'))
    if (restartLine) break
    await sleep(500)
  }
  if (!restartLine) fail('广播未能再次启动', [...teacherLines, ...studentLines])
  if (!restartLine.includes('已运行')) {
    fail(`第二轮广播未进入运行状态: ${restartLine}`, [...teacherLines, ...studentLines])
  }
  const fpsSamples = teacherLines
    .map((line) => /实际采集 ([\d.]+) fps/.exec(line))
    .filter(Boolean)
    .map((match) => Number(match[1]))
  // CI 的 runner 没有交互桌面，屏幕整段是静止的，getDisplayMedia 拿不到新帧，
  // 5 秒一档的帧率统计永远凑不满。这种环境只验证「能反复启停」，不判帧率；
  // 本地不设这个变量，仍然按 ≥5 fps 卡。
  const staticScreen = process.env.LANCLASS_SMOKE_STATIC_SCREEN === '1'
  if (fpsSamples.length < 2) {
    if (!staticScreen) {
      fail(`采集帧率统计不足两段: ${fpsSamples.join(', ')}`, [...teacherLines, ...studentLines])
    }
    log('通路 6 通过：广播可重复启停（静止桌面环境，跳过帧率采样）')
  } else {
    const slow = fpsSamples.filter((fps) => fps < 5)
    if (slow.length > 0) {
      fail(`采集帧率过低: ${fpsSamples.join(', ')} fps`, [...teacherLines, ...studentLines])
    }
    log(`通路 6 通过：广播可重复启停，采集帧率 ${fpsSamples.join(' / ')} fps`)
  }

  // 通路 7：文件分发 + 作业收集（M4）
  let m4Line = null
  for (let i = 0; i < 40; i++) {
    m4Line = teacherLines.find((line) => line.includes('文件与作业自检'))
    if (m4Line) break
    await sleep(500)
  }
  if (!m4Line) fail('未等到文件分发/作业收集自检结果', [...teacherLines, ...studentLines])
  if (m4Line.includes('失败')) fail(`文件与作业自检未通过：${m4Line}`, [...teacherLines, ...studentLines])
  if (!studentLines.some((line) => line.includes('已接收'))) {
    fail('学生端没有记录到接收文件', [...teacherLines, ...studentLines])
  }
  log('通路 7 通过：文件分发 -> 学生落盘 -> 作业上传 -> 教师落盘')

  // 通路 8：终端命令（M5）
  let cmdLine = null
  for (let i = 0; i < 40; i++) {
    cmdLine = teacherLines.find((line) => line.includes('[cmd] 命令结果:'))
    if (cmdLine) break
    await sleep(500)
  }
  if (!cmdLine) fail('终端命令未回传结果', [...teacherLines, ...studentLines])
  if (!cmdLine.includes('ok=true')) fail(`终端命令执行失败：${cmdLine}`, [...teacherLines, ...studentLines])
  // 中文输出能原样回来，说明学生端的 UTF-8 处理没退化成 GBK 乱码
  if (!cmdLine.includes('终端自检-通过')) {
    fail(`终端命令输出缺失或乱码：${cmdLine}`, [...teacherLines, ...studentLines])
  }
  if (!studentLines.some((line) => line.includes('[cmd] 命令完成'))) {
    fail('学生端没有记录命令完成日志', [...teacherLines, ...studentLines])
  }
  log('通路 8 通过：终端命令 -> 学生执行 -> 中文结果回传')

  // 通路 9：文件日志（M6）——打包后的学生端没有控制台，日志必须真的落盘
  let logOk = false
  for (let i = 0; i < 20; i++) {
    const files = existsSync(logDir) ? readdirSync(logDir) : []
    const teacherFile = files.find((name) => name.startsWith('teacher-') && name.endsWith('.log'))
    const studentFile = files.find((name) => name.startsWith('student-') && name.endsWith('.log'))
    if (teacherFile && studentFile) {
      const teacherLog = readFileSync(join(logDir, teacherFile), 'utf8')
      const studentLog = readFileSync(join(logDir, studentFile), 'utf8')
      // 教师端要有文件分发记录，学生端要有视频流与终端命令记录
      if (teacherLog.includes('[files]') && studentLog.includes('[stream]') && studentLog.includes('[cmd]')) {
        logOk = true
        break
      }
    }
    await sleep(500)
  }
  if (!logOk) fail(`文件日志未按预期落盘（${logDir}）`, [...teacherLines, ...studentLines])
  log(`通路 9 通过：文件日志落盘（${logDir}）`)

  /*
   * 通路 10（可选）：全班监看档。
   *
   * 学生端每次（重新）开始采集都会打一行「监考首帧: 宽x高」，
   * 因此只要看到 480x270 就说明 wall 档真的下发并生效了；教师端那一侧
   * 再确认「全班监看档下发」的日志已经出现，防止只测到单边。
   */
  if (process.env.LANCLASS_SMOKE_WALL === '1') {
    let wallLine = null
    let wallFrame = null
    for (let i = 0; i < 40; i++) {
      wallLine = teacherLines.find((line) => line.includes('全班监看档下发'))
      wallFrame = studentLines.find((line) => line.includes('监考首帧: 480x270'))
      if (wallLine && wallFrame) break
      await sleep(500)
    }
    if (!wallLine) fail('教师端未下发全班监看档', [...teacherLines, ...studentLines])
    if (!wallFrame) {
      fail('学生机没有按全班监看档采集（缺少 480x270 首帧）', [...teacherLines, ...studentLines])
    }
    log('通路 10 通过：全班监看档 wall 下发 -> 学生机按 480×270 采集')
  }

  log('冒烟测试全部通过 ✓')
  cleanup()
  process.exit(0)
}

process.on('SIGINT', () => {
  cleanup()
  process.exit(1)
})

main().catch((err) => fail(err?.message ?? String(err), []))
