import { randomBytes } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, extname, join } from 'node:path'
import { app } from 'electron'
import type {
  FileHubSnapshot,
  FileOfferData,
  FileOfferItem,
  FileShareProgress,
  FileStateData,
  HomeworkSession,
} from '@lanclass/shared'

/** 文件下载路径前缀：`/lanclass/files/<token>` */
const FILES_PREFIX = '/lanclass/files/'
/** 作业上传路径：`/lanclass/upload?session=<id>&...` */
const UPLOAD_PATH = '/lanclass/upload'
/** 单文件上限：200 MB（作业通常远小于这个数，防止误传整盘） */
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024
/** 分发链接保留 30 分钟，超时后不再提供下载 */
const SHARE_TTL_MS = 30 * 60 * 1000

interface ShareEntry {
  path: string
  name: string
  size: number
  createdAt: number
}

interface Batch {
  snapshot: FileShareProgress
  offer: FileOfferData
}

function safeName(name: string): string {
  // 去掉路径分隔符与 Windows 不允许的字符，避免学生端的文件名打到目录外
  const cleaned = basename(name)
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+$/, '')
    .trim()
  return cleaned.slice(0, 180) || '未命名'
}

function uniquePath(dir: string, name: string): string {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  let candidate = join(dir, name)
  let index = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem}(${index})${ext}`)
    index += 1
  }
  return candidate
}

function localStamp(): string {
  const date = new Date()
  const pad = (value: number): string => value.toString().padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/**
 * 文件分发与作业收集（教师端）。
 *
 * 为什么不走 WebSocket：作业文件动辄几 MB 到几十 MB，base64 塞进 JSON 会
 * 让控制通道 congestion 起来，键鼠指令全被堵在后面。这里复用 7001 端口上的
 * 普通 HTTP：
 *
 *   - 教师 -> 学生：`GET /lanclass/files/<token>`，学生流式落盘
 *   - 学生 -> 教师：`POST /lanclass/upload?...`，教师流式写盘
 *
 * 控制通道只传「有一批文件」「开始收作业」这类元数据，以及接收进度。
 * 这样文件多大都不会影响心跳和远程控制。
 */
export class FileHub {
  private readonly shares = new Map<string, ShareEntry>()
  private batch: Batch | null = null
  private session: HomeworkSession | null = null
  /** 当前收集会话的下发参数，重连的学生机要补发同一条 */
  private homeworkOffer: HomeworkData | null = null

  constructor(private readonly onChange: () => void) {}

  /** 作业保存根目录；冒烟测试用环境变量指到临时目录，避免污染文档目录 */
  private get homeworkRoot(): string {
    return (
      process.env['LANCLASS_HOMEWORK_DIR'] ?? join(app.getPath('documents'), '局域网电子教室', '作业')
    )
  }

  getSnapshot(): FileHubSnapshot {
    return {
      share: this.batch
        ? {
            ...this.batch.snapshot,
            targets: [...this.batch.snapshot.targets],
            done: [...this.batch.snapshot.done],
            failed: [...this.batch.snapshot.failed],
          }
        : null,
      collection: this.session
        ? {
            ...this.session,
            submissions: this.session.submissions.map((item) => ({ ...item })),
          }
        : null,
    }
  }

  /* ---------------------------------------------------------------- */
  /* 分发                                                              */
  /* ---------------------------------------------------------------- */

  /**
   * 把本地文件登记成可下载条目，并返回要下发给学生端的 `file.offer` 数据。
   *
   * 同名文件会保留原始文件名；下载 token 一次一换，避免被同网段其它设备猜路径。
   */
  createShare(paths: string[], title: string, targets: string[]): FileOfferData {
    this.pruneShares()

    const files: FileOfferItem[] = []
    let totalBytes = 0
    for (const path of paths) {
      try {
        const stat = statSync(path)
        if (!stat.isFile()) continue
        const token = randomBytes(12).toString('hex')
        this.shares.set(token, {
          path,
          name: basename(path),
          size: stat.size,
          createdAt: Date.now(),
        })
        files.push({
          id: token,
          name: basename(path),
          size: stat.size,
          path: `${FILES_PREFIX}${token}`,
        })
        totalBytes += stat.size
      } catch {
        /* 选中的文件被删了/没权限：跳过，不阻断其它文件 */
      }
    }
    if (files.length === 0) throw new Error('没有可发送的文件')

    const batchId = randomBytes(8).toString('hex')
    const offer: FileOfferData = {
      batchId,
      title: title || `教师文件-${localStamp()}`,
      files,
      totalBytes,
    }
    this.batch = {
      offer,
      snapshot: {
        batchId,
        title: offer.title,
        fileCount: files.length,
        totalBytes,
        targets: [...targets],
        done: [],
        failed: [],
        createdAt: Date.now(),
      },
    }
    this.onChange()
    return offer
  }

  /** 正在分发的批次（没有则 null），重连的学生机要补发同一条 */
  get activeBatch(): { offer: FileOfferData; targets: string[] } | null {
    if (!this.batch) return null
    return { offer: this.batch.offer, targets: [...this.batch.snapshot.targets] }
  }

  /** 学生回报下载结果：更新教师端「已完成 x/y」 */
  markShareState(deviceId: string, data: FileStateData): void {
    if (!this.batch || data.batchId !== this.batch.snapshot.batchId) return
    if (data.state === 'downloading') return
    const { done, failed } = this.batch.snapshot
    const target = data.state === 'done' ? done : failed
    const other = data.state === 'done' ? failed : done
    const otherIndex = other.indexOf(deviceId)
    if (otherIndex >= 0) other.splice(otherIndex, 1)
    if (!target.includes(deviceId)) target.push(deviceId)
    if (done.length + failed.length >= this.batch.snapshot.targets.length) {
      console.log(
        `[files] 分发完成: 成功 ${done.length} / 失败 ${failed.length} / 目标 ${this.batch.snapshot.targets.length}`,
      )
    }
    this.onChange()
  }

  private pruneShares(): void {
    const deadline = Date.now() - SHARE_TTL_MS
    for (const [token, entry] of this.shares) {
      if (entry.createdAt < deadline) this.shares.delete(token)
    }
  }

  /* ---------------------------------------------------------------- */
  /* 作业收集                                                          */
  /* ---------------------------------------------------------------- */

  startCollection(title: string, targets: string[]): { session: HomeworkSession; offer: HomeworkData } {
    this.stopCollection(false)
    const cleanTitle = safeName(title || `作业-${localStamp()}`)
    const dir = uniquePath(this.homeworkRoot, `${cleanTitle}-${localStamp()}`)
    mkdirSync(dir, { recursive: true })
    const sessionId = randomBytes(8).toString('hex')
    this.session = {
      sessionId,
      title: cleanTitle,
      dir,
      active: true,
      maxBytes: MAX_UPLOAD_BYTES,
      targets: [...targets],
      submissions: [],
      createdAt: Date.now(),
    }
    this.onChange()
    this.homeworkOffer = {
      sessionId,
      title: cleanTitle,
      uploadPath: `${UPLOAD_PATH}?session=${sessionId}`,
      maxBytes: MAX_UPLOAD_BYTES,
    }
    return {
      session: this.session,
      offer: this.homeworkOffer,
    }
  }

  /** 正在进行的作业收集（没有则 null），用于重连补发 */
  get activeHomework(): { session: HomeworkSession; offer: HomeworkData } | null {
    if (!this.session?.active || !this.homeworkOffer) return null
    return { session: this.session, offer: this.homeworkOffer }
  }

  stopCollection(notify = true): HomeworkSession | null {
    if (!this.session || !this.session.active) return this.session
    this.session.active = false
    this.homeworkOffer = null
    if (notify) this.onChange()
    return this.session
  }

  /* ---------------------------------------------------------------- */
  /* HTTP 路由                                                         */
  /* ---------------------------------------------------------------- */

  /** 返回 true 表示这次请求已经被文件模块处理 */
  handleHttp(req: IncomingMessage, res: ServerResponse): boolean {
    const url = new URL(req.url ?? '/', 'http://lanclass')

    if (req.method === 'GET' && url.pathname.startsWith(FILES_PREFIX)) {
      this.serveFile(url.pathname.slice(FILES_PREFIX.length), res)
      return true
    }

    if (req.method === 'POST' && url.pathname === UPLOAD_PATH) {
      void this.receiveUpload(req, res, url.searchParams)
      return true
    }

    return false
  }

  private serveFile(token: string, res: ServerResponse): void {
    const entry = this.shares.get(token)
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('file not found\n')
      return
    }
    let size: number
    try {
      size = statSync(entry.path).size
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('file removed\n')
      return
    }

    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': size,
      'cache-control': 'no-store',
      // 中文文件名：RFC 5987 形式，客户端不解析也不影响（学生端用 offer 里的名字）
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(entry.name)}`,
    })
    const stream = createReadStream(entry.path)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  }

  private async receiveUpload(
    req: IncomingMessage,
    res: ServerResponse,
    params: URLSearchParams,
  ): Promise<void> {
    const session = this.session
    const sessionId = params.get('session') ?? ''
    if (!session || session.sessionId !== sessionId) {
      json(res, 404, { ok: false, error: '收集会话不存在' })
      return
    }
    if (!session.active) {
      json(res, 409, { ok: false, error: '本次作业收集已结束' })
      return
    }

    const deviceId = (params.get('deviceId') ?? '').slice(0, 80) || 'unknown'
    const studentNo = (params.get('studentNo') ?? '').slice(0, 40)
    const studentName = (params.get('name') ?? '').slice(0, 80)
    const fileName = safeName(params.get('fileName') ?? 'file')
    const label = safeName(
      studentNo ? `${studentNo}-${studentName || deviceId}` : studentName || deviceId,
    )
    const dir = join(session.dir, label)
    const target = uniquePath(dir, fileName)
    const temp = `${target}.part`

    try {
      mkdirSync(dir, { recursive: true })
    } catch (err) {
      json(res, 500, { ok: false, error: `创建目录失败: ${String(err)}` })
      return
    }

    let size = 0
    let tooLarge = false
    const out = createWriteStream(temp)
    try {
      for await (const chunk of req) {
        const buffer = chunk as Buffer
        size += buffer.length
        if (size > session.maxBytes) {
          tooLarge = true
          break
        }
        if (!out.write(buffer)) await once(out, 'drain')
      }
      if (tooLarge) {
        out.destroy()
        rmSync(temp, { force: true })
        json(res, 413, { ok: false, error: `文件超过上限 ${session.maxBytes} 字节` })
        return
      }
      await new Promise<void>((resolve, reject) => {
        out.once('finish', resolve)
        out.once('error', reject)
        out.end()
      })
      renameSync(temp, target)
    } catch (err) {
      try {
        out.destroy()
      } catch {
        /* ignore */
      }
      rmSync(temp, { force: true })
      json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
      return
    }

    const submission = {
      deviceId,
      label,
      fileName: basename(target),
      size,
      receivedAt: Date.now(),
    }
    session.submissions.push(submission)
    console.log(
      `[files] 收到作业: device=${deviceId} ${submission.label}/${submission.fileName} ${size} 字节`,
    )
    this.onChange()
    json(res, 200, { ok: true, saved: target, size })
  }
}

/** 下发给学生端的作业收集参数 */
type HomeworkData = {
  sessionId: string
  title: string
  uploadPath: string
  maxBytes: number
}