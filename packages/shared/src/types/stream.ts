/** 视频编码格式标识。mjpeg 为当前实现，h264 为预留位。 */
export type StreamCodecId = 'mjpeg' | 'h264'

/** 采集到的一帧画面 */
export interface CapturedFrame {
  width: number
  height: number
  /** 采集时刻（Date.now()） */
  timestamp: number
  /** 编码后的图像数据 */
  data: Uint8Array
}

/**
 * 流编解码器抽象。
 *
 * 上层（采集、推流、UI）只依赖这个接口，因此把 MJPEG 换成 H.264
 * 只需新增一个实现类并注册，传输层与界面代码都不用动。
 */
export interface StreamCodec {
  readonly id: StreamCodecId
  /** 编码一帧。实现方负责降采样等参数。 */
  encode(frame: CapturedFrame): Uint8Array
  /** 解码一帧；数据不完整时返回 null。 */
  decode(payload: Uint8Array): CapturedFrame | null
}

/** 画质档位参数 */
export interface QualityProfile {
  width: number
  height: number
  fps: number
  /** JPEG 质量 1-100 */
  quality: number
}
