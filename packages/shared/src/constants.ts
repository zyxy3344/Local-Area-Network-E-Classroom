/**
 * 全局常量：端口、超时、心跳节奏等。
 *
 * 端口约定（教师端全部为服务端，学生端零配置主动连接）：
 *   7001/TCP  控制通道   —— 指令、心跳、设备状态、文件分块
 *   7002/TCP  视频流通道 —— MJPEG 帧，独立于控制通道，避免大包造成队头阻塞
 *   7003/UDP  设备发现   —— 教师广播自身 IP，学生广播自身信息
 */
export const PROTOCOL_VERSION = 1

export const PORTS = {
  /** 控制通道（WebSocket） */
  CONTROL: 7001,
  /** 视频流通道（TCP + 自定义二进制帧） */
  STREAM: 7002,
  /** 设备发现（UDP 广播） */
  DISCOVERY: 7003,
} as const

export const PORT = {
  control: PORTS.CONTROL,
  stream: PORTS.STREAM,
  discovery: PORTS.DISCOVERY,
} as const

/** 心跳间隔：学生机每 3s 发一次 */
export const HEARTBEAT_INTERVAL_MS = 3000
/** 心跳超时：超过该时间未收到任何数据即判定掉线 */
export const HEARTBEAT_TIMEOUT_MS = 12_000
/** 断线重连退避序列（毫秒） */
export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000] as const
/** UDP 发现广播间隔 */
export const DISCOVERY_INTERVAL_MS = 2000
/** UDP 发现包的存活窗口 */
export const DISCOVERY_TIMEOUT_MS = 8000

/**
 * 教师端身份探测路径。
 *
 * 挂在控制通道（7001）同一个端口上的普通 HTTP 接口，返回一小段 JSON 说明
 * 「我是局域网电子教室教师端」。学生端在 UDP 广播不可用时靠扫描网段 +
 * 请求这个路径来认出教师机。
 */
export const TEACHER_BEACON_PATH = '/lanclass/whoami'

/** 单帧视频最大字节数（超过视为异常包并丢弃） */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024
/** 单个控制报文最大字节数 */
export const MAX_CONTROL_MESSAGE_BYTES = 1024 * 1024
/** 文件分块传输的单块大小 */
export const FILE_CHUNK_SIZE = 64 * 1024

/** 监考预览的默认画质档位 */
export const QUALITY_PRESETS = {
  /** 单机细看：画面铺满整块舞台时用 */
  detail: { width: 1280, height: 720, fps: 10, quality: 60 },
  /** 2~4 台并排：中等分辨率，带宽与清晰度折中 */
  monitor: { width: 960, height: 540, fps: 8, quality: 55 },
  /** 5 台以上小格子 */
  monitorGrid: { width: 640, height: 360, fps: 5, quality: 45 },
  /**
   * 「全班监看」缩略图墙：≤30 台。
   *
   * 网格里的画面只是用来「看谁在干什么」，不需要看清字，所以分辨率压得很低；
   * 30 台 × 3fps ≈ 90 帧/秒，教师机解码压力还在可控范围。
   */
  wall: { width: 480, height: 270, fps: 3, quality: 40 },
  /**
   * 「全班监看」缩略图墙：31~60 台。
   *
   * 再降一档，60 台 × 2fps ≈ 120 帧/秒；分辨率只够辨认窗口轮廓和异常画面，
   * 需要看清时点开某台切 `detail`。
   */
  wallLite: { width: 320, height: 180, fps: 2, quality: 35 },
  /**
   * 墙的「挂机档」：教师端窗口最小化/切到别的程序时用。
   *
   * 都没人看了，还要 2~3fps 持续解码纯属烧 CPU；降到 1fps 把开销压到最低。
   * 注意换档会重启学生机采集（约 0.3~0.8 秒黑屏），但只在窗口最小化/恢复时
   * 各发生一次，换来的是整段「没在看」的时间里省下的 CPU。
   */
  wallIdle: { width: 240, height: 135, fps: 1, quality: 30 },
  /** 极低带宽缩略图（保留给带宽特别紧张的场景） */
  grid: { width: 320, height: 240, fps: 2, quality: 30 },
  /** 高清（广播目标机） */
  high: { width: 1920, height: 1080, fps: 15, quality: 75 },
  /**
   * 远程接管：清晰度够看字，帧率优先。
   *
   * 接管时教师是在实时操作，10 fps 的观感就是「鼠标一卡一卡」；
   * 1080p 虽然更清楚，但学生机 JPEG 编码跟不上，反而掉帧更严重。
   * 1440×810 @ 24fps 在「看得清」和「跟得上」之间取的折中：
   * 单帧编码约 15~25 ms，普通机房机器能稳定跑满。
   * 指针本身由教师端本地光标即时反馈，不依赖这 24fps。
   */
  control: { width: 1440, height: 810, fps: 24, quality: 55 },
} as const

export type QualityPreset = keyof typeof QUALITY_PRESETS
