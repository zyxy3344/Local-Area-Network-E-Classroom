import type { CaptureCommandPayload } from '../../preload/index'

/**
 * 学生机屏幕采集工作页（隐藏窗口，不展示给用户）。
 *
 * 为什么采集要放在渲染进程：
 *   主进程 `desktopCapturer.getSources()` 每次调用都要重建缩略图，实测每次
 *   约 470~530 ms —— 不管要 320×240 还是 1920×1080 都一样，硬顶约 2 fps。
 *   教师端「查看学生桌面」因此一直又糊又卡。改成 `getDisplayMedia` 拿一条
 *   持续视频轨后，帧由采集后端直接推送，720p / 1080p 都能跑满设定帧率。
 *
 * 为什么不用定时器取帧：
 *   隐藏窗口会被 Chromium 节流 `setInterval`。这里改成「来一帧判一次」：
 *   视频轨本身就是节拍源，按目标间隔丢多余帧即可。
 */

/* Chromium 已实现 MediaStreamTrackProcessor，但 TS 的 DOM 类型库还没带上 */
interface MediaStreamTrackProcessorInit {
  track: MediaStreamTrack
  maxBufferSize?: number
}
declare class MediaStreamTrackProcessor<T = VideoFrame> {
  constructor(init: MediaStreamTrackProcessorInit)
  readonly readable: ReadableStream<T>
}

/** 每次 start/stop 递增，用来丢弃上一轮还没完成的异步操作 */
let generation = 0
let running = false
let stream: MediaStream | null = null
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null
let encoding = false
let canvas: OffscreenCanvas | null = null
let context: OffscreenCanvasRenderingContext2D | null = null
let maxWidth = 1280
let maxHeight = 720
let jpegQuality = 0.6
/** 目标帧间隔（毫秒），按它丢帧 */
let frameInterval = 100

function fitSize(
  sourceWidth: number,
  sourceHeight: number,
  limitWidth: number,
  limitHeight: number,
): { width: number; height: number } {
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return { width: limitWidth, height: limitHeight }
  }
  // 保持画面比例，缩放到不超过目标框（与原先 thumbnailSize 的语义一致）
  const scale = Math.min(limitWidth / sourceWidth, limitHeight / sourceHeight)
  return {
    width: Math.max(2, Math.round(sourceWidth * scale)),
    height: Math.max(2, Math.round(sourceHeight * scale)),
  }
}

/**
 * 同步拆掉当前采集。
 *
 * 必须同步：`start()` 会先 stop 再立刻发起新的 getDisplayMedia，
 * 如果这里 `await`，两轮操作会交叉，旧的一轮可能把新的视频轨停掉。
 */
function teardown(): void {
  running = false
  const current = reader
  reader = null
  if (current) {
    current.cancel().catch(() => {
      /* 已经结束的流再取消会抛，忽略 */
    })
  }
  if (stream) {
    for (const track of stream.getTracks()) track.stop()
    stream = null
  }
  // 分辨率/画质可能变了，画布下次重建
  canvas = null
  context = null
}

async function start(command: CaptureCommandPayload): Promise<void> {
  const token = ++generation
  teardown()
  maxWidth = Math.max(16, Math.round(command.width))
  maxHeight = Math.max(16, Math.round(command.height))
  jpegQuality = Math.min(1, Math.max(0.1, command.quality / 100))
  frameInterval = 1000 / Math.max(1, command.fps)

  let media: MediaStream
  try {
    /**
     * `cursor` 是 Chromium 对屏幕采集的扩展约束（不在标准 TS 类型里）：
     * 远程接管时关掉指针，教师端用自己的光标即时跟随，避免画面里那个
     * 20fps 的指针残影和真实指针叠在一起，看起来「抖 + 拖影」。
     */
    const video: MediaTrackConstraints & { cursor?: 'always' | 'never' } = {
      // 抓哪块屏由主进程的 setDisplayMediaRequestHandler 决定（学生机主屏）。
      // 采集帧率要高于目标帧率：采集轨本身带抖动，按相同间隔筛会漏帧。
      frameRate: { ideal: 30, max: 60 },
      cursor: command.cursor === 'never' ? 'never' : 'always',
    }
    media = await navigator.mediaDevices.getDisplayMedia({ video, audio: false })
  } catch (err) {
    if (token === generation) {
      window.lanclass.captureFailed(
        `getDisplayMedia 失败: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return
  }

  // 等待期间采集已经被停掉/重启，这条流直接丢弃
  if (token !== generation) {
    for (const track of media.getTracks()) track.stop()
    return
  }

  running = true
  stream = media
  const track = media.getVideoTracks()[0]
  track.addEventListener('ended', () => {
    if (token === generation && running) {
      window.lanclass.captureFailed('屏幕共享被系统结束')
    }
  })

  const processor = new MediaStreamTrackProcessor({ track })
  reader = processor.readable.getReader()
  const current = reader
  void pumpFrames(current, token)

  window.lanclass.captureReady()
}

/**
 * 取帧循环：按目标间隔决定「这一帧编码还是丢掉」。
 *
 * 编码是异步的，正在编码时到达的帧一律丢弃——宁可少一帧，
 * 也不要为了补齐帧率把延迟堆起来。
 */
async function pumpFrames(
  current: ReadableStreamDefaultReader<VideoFrame>,
  token: number,
): Promise<void> {
  let lastSent = 0
  while (running && token === generation) {
    let result: ReadableStreamReadResult<VideoFrame>
    try {
      result = await current.read()
    } catch {
      break
    }
    if (result.done) break
    const frame = result.value
    if (!frame) continue

    const now = performance.now()
    if (encoding || now - lastSent < frameInterval - 2) {
      frame.close()
      continue
    }
    lastSent = now
    void encodeFrame(frame, token)
  }
}

async function encodeFrame(frame: VideoFrame, token: number): Promise<void> {
  encoding = true
  try {
    if (!canvas || !context) {
      const size = fitSize(frame.displayWidth, frame.displayHeight, maxWidth, maxHeight)
      canvas = new OffscreenCanvas(size.width, size.height)
      context = canvas.getContext('2d', { alpha: false })
    }
    if (!canvas || !context) return
    context.drawImage(frame, 0, 0, canvas.width, canvas.height)
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQuality })
    const jpeg = await blob.arrayBuffer()
    if (running && token === generation) {
      window.lanclass.captureFrame({ jpeg, width: canvas.width, height: canvas.height })
    }
  } catch (err) {
    if (token === generation) {
      window.lanclass.captureFailed(
        `JPEG 编码失败: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  } finally {
    frame.close()
    encoding = false
  }
}

function stop(): void {
  // 递增代际：正在 await getDisplayMedia 的那一轮回来后会自行丢弃
  generation += 1
  teardown()
}

window.lanclass.onCaptureStart((command) => {
  void start(command)
})

window.lanclass.onCaptureStop(() => {
  stop()
})