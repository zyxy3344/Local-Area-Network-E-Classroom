import { BrowserWindow, Menu, app, shell } from 'electron'
import { logger } from './logging.js'
import { registerIpc } from './ipc.js'
import { rendererPath, resolvePreloadPath } from './paths.js'
import { attachSmokeHooks } from './smokeHooks.js'
import { TeacherApp } from './teacherApp.js'

/**
 * 主进程兜底。
 *
 * 默认情况下 Electron 会为任何未捕获异常弹一个模态框「A JavaScript error occurred
 * in the main process」，上课时这个框会挡住整个界面、而且必须手动点确定。
 * 网络抖动一类的异常已经在下层逐个处理了，这里只作为最后一道防线：
 * 记日志、继续运行，别让一个连接错误把整节课卡住。
 */
process.on('uncaughtException', (err) => {
  console.error('[fatal] 未捕获异常（已记录并继续运行）:', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] 未处理的 Promise 拒绝（已记录并继续运行）:', reason)
})

const teacherApp = new TeacherApp()
let mainWindow: BrowserWindow | null = null

function focusMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0d1117',
    title: '局域网电子教室 · 教师端',
    webPreferences: {
      preload: resolvePreloadPath(),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => {
    mainWindow = null
    // 采集用的隐藏窗口还开着时 window-all-closed 不会触发，
    // 这里显式退出，让 before-quit 里的清理流程统一收尾
    if (process.platform !== 'darwin') app.quit()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (devServerUrl) {
    await mainWindow.loadURL(devServerUrl)
  } else {
    await mainWindow.loadFile(rendererPath('index.html'))
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', focusMainWindow)

  void app.whenReady().then(async () => {
    // 打包版不需要菜单栏；开发期保留默认菜单（重载 / DevTools）
    if (app.isPackaged) Menu.setApplicationMenu(null)

    console.log(`[teacher] 版本 ${app.getVersion()}，日志目录 ${logger.dir}`)

    try {
      await teacherApp.start()
    } catch (err) {
      console.error('[teacher] 启动失败:', err)
    }

    registerIpc(teacherApp)
    attachSmokeHooks(teacherApp)
    await createWindow()
    teacherApp.attachWindow(mainWindow)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow()
    })
  })

  app.on('window-all-closed', () => {
    // 统一走 before-quit：那里先给在线学生机发解除锁定，再关服务
    if (process.platform !== 'darwin') app.quit()
  })

  let quitting = false
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    teacherApp.shutdown(() => {
      // 等 shutdown 里的「解除锁定 / 关闭端口」日志也写进去再退出
      logger.flush()
      app.quit()
    })
  })
}
