import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { lookupKey } from '@lanclass/shared'
import { frameStore, type FrameData } from '../stores/frameStore'

interface Props {
  deviceId: string
  label: string
  meta?: string
  /** 开启后该画面可接收教师端键鼠操作并转发给学生机 */
  interactive?: boolean
  /** 点击「截图」时回调（把该机当前画面存成本地 JPG） */
  onScreenshot?: () => void
  /** 墙模式：单击放大这一台 */
  onSelect?: () => void
  /** 墙模式：双击接管这一台 */
  onTakeover?: () => void
  /** 紧凑模式（全班监看墙）：标签更小、不显示截图按钮 */
  compact?: boolean
  /** 学生机已离线：画面上盖一层灰罩，并禁用「接管」 */
  dimmed?: boolean
  /** 还没收到第一帧时显示的占位文案 */
  emptyHint?: string | null
}

type Point = { x: number; y: number }
type MouseButtonName = 'left' | 'right' | 'middle'

/** 移动量小于这个阈值就不发：省掉静止时的无意义报文 */
const MOVE_EPSILON = 0.0008

/**
 * 全局同时解码数上限。
 *
 * 全班监看时 60 台同时来帧，如果每帧都立刻 `createImageBitmap`，
 * 教师机 CPU 会在瞬间被打满、界面反而更卡。超出上限的帧直接丢弃，
 * 等下一帧（墙档 2~3fps，最多 500ms）再试——反正墙上看不出这一帧。
 */
const MAX_PARALLEL_DECODES = 6
let activeDecodes = 0

/**
 * 单台学生机的画面画布。
 *
 * 画面按 contain 方式绘制（保持学生机分辨率比例），
 * 因此需要记录实际绘制区域，把鼠标坐标换算成学生机的归一化坐标。
 *
 * 接管交互的几个关键点（都是「用起来卡」的直接来源）：
 *   - 鼠标**不需要按住**才移动：只要处于接管状态，移动就实时转发；
 *     鼠标移动用 rAF 合并成每帧一条，避免一秒钟上百条报文把控制通道塞满。
 *   - 按下时对画布做 pointer capture：拖到画布外再松手也能收到 up，
 *     否则学生机的鼠标会一直处于「按住」状态（拖拽/选中卡死）。
 *   - 失焦、切走窗口、取消接管时统一补发 keyup / mouseup，
 *     避免学生机上残留按下的键（打字时突然全是 Shift）。
 */
export function DeviceCanvas({
  deviceId,
  label,
  meta,
  interactive = false,
  onScreenshot,
  onSelect,
  onTakeover,
  compact = false,
  dimmed = false,
  emptyHint,
}: Props): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const latestRef = useRef<FrameData | null>(null)
  const paintingRef = useRef(false)
  const pendingRef = useRef(false)
  /** 格子不在可视区域内时不解码，滚回视野再补一帧 */
  const visibleRef = useRef(true)
  const drawnRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null)
  /** 是否已经画出过至少一帧，用于「等待画面」占位 */
  const paintedRef = useRef(false)
  const [painted, setPainted] = useState(false)
  /** 正在按下的鼠标键，用于失焦时补发 up */
  const pressedButtons = useRef(new Set<MouseButtonName>())
  /** 正在按下的键（vk -> 扫描码），用于失焦时补发 keyup */
  const pressedKeys = useRef(new Map<number, { vk: number; sc: number }>())
  const moveFrame = useRef<number | null>(null)
  const pendingMove = useRef<Point | null>(null)
  const lastSent = useRef<Point | null>(null)
  const [active, setActive] = useState(false)

  /* ---------------------------------------------------------------- */
  /* 画面绘制                                                          */
  /* ---------------------------------------------------------------- */

  const paint = useCallback(async () => {
    if (paintingRef.current) {
      pendingRef.current = true
      return
    }
    // 窗口不可见时不解码：省 CPU 的是教师机，墙的帧照样存着，切回来立刻能画
    if (document.hidden) {
      pendingRef.current = true
      return
    }
    // 不可视的格子（滚动出视野）只保留最新帧，回到视野时再画
    if (!visibleRef.current) {
      pendingRef.current = true
      return
    }
    // 解码并发已满时直接放弃这一帧，等下一帧再试，避免忙循环
    if (activeDecodes >= MAX_PARALLEL_DECODES) return
    paintingRef.current = true
    pendingRef.current = false
    activeDecodes += 1
    try {
      const frame = latestRef.current
      const canvas = canvasRef.current
      if (!frame || !canvas) return

      /**
       * 后备缓冲尺寸 = 画布显示尺寸 × 缩放系数。
       *
       * 缩放系数取 devicePixelRatio 与「画面原始分辨率 / 显示尺寸」的较小值：
       * 4K 屏上把 1600×900 的帧放大到 3000+ 像素再画一遍纯属浪费，
       * 按原始分辨率绘制、让浏览器放大反而更快也更省 GPU。
       */
      const rect = canvas.getBoundingClientRect()
      if (rect.width >= 1 && rect.height >= 1) {
        const scale = Math.min(
          window.devicePixelRatio || 1,
          frame.width / rect.width,
          frame.height / rect.height,
        )
        const width = Math.max(1, Math.round(rect.width * scale))
        const height = Math.max(1, Math.round(rect.height * scale))
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
      }

      /**
       * 解码时就缩到实际显示尺寸。
       *
       * 墙里 60 台每格只有一两百像素宽，先把 480×270 解成全尺寸再缩是纯浪费；
       * `resizeWidth/Height` 让浏览器在解码阶段就缩放，省内存也省 CPU。
       */
      const fit = Math.min(canvas.width / frame.width, canvas.height / frame.height)
      const drawWidth = Math.max(1, Math.round(frame.width * fit))
      const drawHeight = Math.max(1, Math.round(frame.height * fit))
      const blob = new Blob([frame.jpeg as BlobPart], { type: 'image/jpeg' })
      const bitmap = await createImageBitmap(blob, {
        resizeWidth: drawWidth,
        resizeHeight: drawHeight,
        resizeQuality: 'low',
      })
      const ctx = canvas.getContext('2d')
      if (ctx) {
        // 按 contain 方式居中绘制，记录实际绘制区域供坐标换算
        const x = (canvas.width - drawWidth) / 2
        const y = (canvas.height - drawHeight) / 2
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        ctx.drawImage(bitmap, x, y, drawWidth, drawHeight)
        drawnRef.current = { x, y, w: drawWidth, h: drawHeight }
        if (!paintedRef.current) {
          paintedRef.current = true
          setPainted(true)
        }
      }
      bitmap.close()
    } catch {
      /* 单帧失败忽略，下一帧会重试 */
    } finally {
      activeDecodes -= 1
      paintingRef.current = false
      if (pendingRef.current) {
        pendingRef.current = false
        void paint()
      }
    }
  }, [])

  // 只有可见的格子才解码：一屏放不下 60 台时，滚动出视野的机器不占 CPU
  useEffect(() => {
    const element = containerRef.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (!entry) return
        visibleRef.current = entry.isIntersecting
        if (entry.isIntersecting) void paint()
      },
      { rootMargin: '160px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [paint])

  useEffect(() => {
    const unsubscribe = frameStore.subscribe(deviceId, (frame) => {
      latestRef.current = frame
      void paint()
    })
    const existing = frameStore.get(deviceId)
    if (existing) {
      latestRef.current = existing
      void paint()
    }
    return unsubscribe
  }, [deviceId, paint])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const observer = new ResizeObserver(() => void paint())
    observer.observe(canvas)
    void paint()
    return () => observer.disconnect()
  }, [paint])

  /* ---------------------------------------------------------------- */
  /* 坐标换算                                                          */
  /* ---------------------------------------------------------------- */

  const toNormalized = useCallback((clientX: number, clientY: number): Point | null => {
    const canvas = canvasRef.current
    const drawn = drawnRef.current
    if (!canvas || !drawn) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    const px = ((clientX - rect.left) / rect.width) * canvas.width
    const py = ((clientY - rect.top) / rect.height) * canvas.height
    if (px < drawn.x || px > drawn.x + drawn.w || py < drawn.y || py > drawn.y + drawn.h) {
      return null
    }
    return {
      x: (px - drawn.x) / drawn.w,
      y: (py - drawn.y) / drawn.h,
    }
  }, [])

  /* ---------------------------------------------------------------- */
  /* 鼠标                                                              */
  /* ---------------------------------------------------------------- */

  const sendMouse = useCallback(
    (data: {
      x: number
      y: number
      button: MouseButtonName
      action: 'move' | 'down' | 'up' | 'wheel'
      delta?: number
    }) => {
      window.lanclass.sendMouse({ deviceId, ...data })
    },
    [deviceId],
  )

  const flushMove = useCallback(() => {
    moveFrame.current = null
    const point = pendingMove.current
    pendingMove.current = null
    if (!point) return
    const last = lastSent.current
    if (last && Math.abs(last.x - point.x) < MOVE_EPSILON && Math.abs(last.y - point.y) < MOVE_EPSILON) {
      return
    }
    lastSent.current = point
    sendMouse({ x: point.x, y: point.y, button: 'left', action: 'move' })
  }, [sendMouse])

  /** 合并到下一帧再发：一帧最多一条 move，既跟手又不刷屏 */
  const queueMove = useCallback(
    (point: Point) => {
      pendingMove.current = point
      if (moveFrame.current !== null) return
      moveFrame.current = window.requestAnimationFrame(flushMove)
    },
    [flushMove],
  )

  const cancelQueuedMove = useCallback(() => {
    if (moveFrame.current !== null) {
      window.cancelAnimationFrame(moveFrame.current)
      moveFrame.current = null
    }
    pendingMove.current = null
  }, [])

  /** 释放所有按下的鼠标键（在最后已知位置补发 up） */
  const releaseButtons = useCallback(() => {
    if (pressedButtons.current.size === 0) return
    const point = lastSent.current ?? { x: 0, y: 0 }
    for (const button of pressedButtons.current) {
      sendMouse({ x: point.x, y: point.y, button, action: 'up' })
    }
    pressedButtons.current.clear()
    setActive(false)
  }, [sendMouse])

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (!interactive) return
      const point = toNormalized(event.clientX, event.clientY)
      if (!point) return
      event.preventDefault()
      // 键盘事件只发给获得焦点的元素：点一下画面就能直接打字
      event.currentTarget.focus()
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        /* 某些环境不支持捕获，退化为普通事件 */
      }
      const button: MouseButtonName =
        event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left'
      pressedButtons.current.add(button)
      setActive(true)
      lastSent.current = point
      cancelQueuedMove()
      sendMouse({ x: point.x, y: point.y, button, action: 'down' })
    },
    [cancelQueuedMove, interactive, sendMouse, toNormalized],
  )

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (!interactive) return
      const point = toNormalized(event.clientX, event.clientY)
      if (!point) return
      queueMove(point)
    },
    [interactive, queueMove, toNormalized],
  )

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (!interactive) return
      const button: MouseButtonName =
        event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left'
      if (!pressedButtons.current.has(button)) return
      event.preventDefault()
      const point =
        toNormalized(event.clientX, event.clientY) ?? lastSent.current ?? { x: 0, y: 0 }
      pressedButtons.current.delete(button)
      if (pressedButtons.current.size === 0) setActive(false)
      lastSent.current = point
      cancelQueuedMove()
      sendMouse({ x: point.x, y: point.y, button, action: 'up' })
    },
    [cancelQueuedMove, interactive, sendMouse, toNormalized],
  )

  const handleWheel = useCallback(
    (event: React.WheelEvent<HTMLCanvasElement>) => {
      if (!interactive) return
      const point = toNormalized(event.clientX, event.clientY)
      if (!point) return
      event.preventDefault()
      // deltaMode: 0=像素 1=行 2=页 —— 不换算的话触控板和鼠标滚起来快慢差十倍
      const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1
      const delta = Math.max(-1200, Math.min(1200, Math.round(-event.deltaY * unit)))
      if (delta === 0) return
      sendMouse({ x: point.x, y: point.y, button: 'left', action: 'wheel', delta })
    },
    [interactive, sendMouse, toNormalized],
  )

  /* ---------------------------------------------------------------- */
  /* 键盘                                                              */
  /* ---------------------------------------------------------------- */

  const modifiers = (event: React.KeyboardEvent<HTMLCanvasElement>): Record<string, boolean> => ({
    shift: event.shiftKey,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    win: event.metaKey,
  })

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLCanvasElement>) => {
      if (!interactive) return
      const key = lookupKey(event.code)
      if (!key) return
      event.preventDefault()
      // 按住不放时浏览器会连发 keydown，这里原样转发，学生机才能连续删字
      pressedKeys.current.set(key.vk, { vk: key.vk, sc: key.sc })
      window.lanclass.sendKey({
        deviceId,
        vk: key.vk,
        sc: key.sc,
        action: 'down',
        ...modifiers(event),
      })
    },
    [deviceId, interactive],
  )

  const handleKeyUp = useCallback(
    (event: React.KeyboardEvent<HTMLCanvasElement>) => {
      if (!interactive) return
      const key = lookupKey(event.code)
      if (!key) return
      event.preventDefault()
      pressedKeys.current.delete(key.vk)
      window.lanclass.sendKey({
        deviceId,
        vk: key.vk,
        sc: key.sc,
        action: 'up',
        ...modifiers(event),
      })
    },
    [deviceId, interactive],
  )

  /** 失焦/切换接管时把还按着的键全部补发 up，避免学生机「粘键」 */
  const releaseKeys = useCallback(() => {
    for (const key of pressedKeys.current.values()) {
      window.lanclass.sendKey({
        deviceId,
        vk: key.vk,
        sc: key.sc,
        action: 'up',
        shift: false,
        ctrl: false,
        alt: false,
        win: false,
      })
    }
    pressedKeys.current.clear()
  }, [deviceId])

  const releaseAll = useCallback(() => {
    cancelQueuedMove()
    releaseButtons()
    releaseKeys()
  }, [cancelQueuedMove, releaseButtons, releaseKeys])

  // 开始接管时自动聚焦画布；结束接管/切走窗口时把按下的键鼠都松开
  useEffect(() => {
    if (interactive) {
      canvasRef.current?.focus()
      return
    }
    releaseAll()
  }, [interactive, releaseAll])

  useEffect(() => {
    const onBlur = (): void => releaseAll()
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [releaseAll])

  // 卸载（比如老师关掉这台机器的查看）时同样要松开，避免学生机残留按键
  useEffect(() => {
    return () => {
      releaseAll()
      lastSent.current = null
    }
  }, [releaseAll])

  return (
    <div
      ref={containerRef}
      className={`device-canvas${compact ? ' device-canvas--compact' : ''}${
        onSelect ? ' device-canvas--clickable' : ''
      }${dimmed ? ' device-canvas--dimmed' : ''}`}
      onContextMenu={(event) => event.preventDefault()}
      onClick={onSelect && !interactive ? () => onSelect() : undefined}
      onDoubleClick={onTakeover && !interactive && !dimmed ? () => onTakeover() : undefined}
    >
      <canvas
        ref={canvasRef}
        width={640}
        height={360}
        tabIndex={interactive ? 0 : -1}
        className={interactive ? 'is-interactive' : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => releaseButtons()}
        onLostPointerCapture={() => releaseButtons()}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onContextMenu={(event) => event.preventDefault()}
      />
      {/* 还没收到第一帧时的占位：墙里 60 台会有几台开机慢或采集失败 */}
      {emptyHint && !painted ? <div className="device-canvas__hint">{emptyHint}</div> : null}
      <div className="device-canvas__label">
        <span className="device-canvas__name">{label}</span>
        {meta && !compact ? <span className="device-canvas__meta">{meta}</span> : null}
        {onTakeover && !interactive && !dimmed ? (
          <button
            type="button"
            className="device-canvas__shot"
            title="接管这一台（也可以双击画面）"
            onClick={(event) => {
              // 别把点击冒泡给格子的「放大」，否则一点就顺手切了视图
              event.stopPropagation()
              onTakeover()
            }}
          >
            接管
          </button>
        ) : null}
        {onScreenshot ? (
          <button
            type="button"
            className="device-canvas__shot"
            title="保存该机当前画面为图片"
            onClick={onScreenshot}
          >
            截图
          </button>
        ) : null}
      </div>
      {interactive ? (
        <div className={`device-canvas__badge${active ? ' is-active' : ''}`}>
          {active ? '操作中' : '接管中'}
        </div>
      ) : null}
    </div>
  )
}