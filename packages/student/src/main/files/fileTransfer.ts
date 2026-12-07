import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { request } from 'node:http'
import { basename, extname, join } from 'node:path'
import { app } from 'electron'
import type { FileOfferData, HomeworkCollectData } from '@lanclass/shared'

/** 教师机地址（学生端只需要 IP + 控制端口，HTTP 与 whoami 同端口） */
export interface TeacherEndpointRef {
  ip: string
  port: number
}

/** 当前传输进度，面板上画一条进度条 */
export interface TransferProgress {
  direction: 'down' | 'up'
  label: string
  received: number
  total: number
}

/** 一次分发在本机的落地结果 */
export interface ReceiveResult {
  title: string
  dir: string
  count: number
  receivedAt: number
}

export interface UploadResult {
  ok: boolean
  uploaded: number
  reason?: string
}

function safeName(name: string): string {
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

/**
 * 学生端文件收发（M4）。
 *
 * 教师 -> 学生：按 `file.offer` 里的地址逐个下载，流式落到
 *   「文档\局域网电子教室\接收文件\<批次标题>\」
 * 学生 -> 教师：把选中的文件 POST 到 `homework.collect` 给的 uploadPath。
 *
 * 两条通路都走教师机 7001 的普通 HTTP，不占用控制通道的心跳与键鼠指令。
 */
export class FileTransfer {
  private busy = false

  constructor(
    private readonly hooks: {
      onProgress: (progress: TransferProgress | null) => void
      onReceived: (result: ReceiveResult) => void
    },
  ) {}

  /** 接收目录；冒烟测试用环境变量指到临时目录 */
  get receiveRoot(): string {
    return (
      process.env['LANCLASS_RECEIVE_DIR'] ??
      join(app.getPath('documents'), '局域网电子教室', '接收文件')
    )
  }

  get isBusy(): boolean {
    return this.busy
  }

  async receive(offer: FileOfferData, endpoint: TeacherEndpointRef): Promise<ReceiveResult> {
    if (this.busy) throw new Error('正在传输文件，请稍候')
    this.busy = true
    try {
      const dir = uniquePath(this.receiveRoot, `${safeName(offer.title)}-${localStamp()}`)
      mkdirSync(dir, { recursive: true })

      let count = 0
      for (const file of offer.files) {
        const target = uniquePath(dir, safeName(file.name))
        const temp = `${target}.part`
        this.hooks.onProgress({
          direction: 'down',
          label: file.name,
          received: 0,
          total: file.size,
        })
        try {
          await this.download(endpoint, file.path, temp, (received) => {
            this.hooks.onProgress({
              direction: 'down',
              label: file.name,
              received,
              total: file.size,
            })
          })
          renameSync(temp, target)
          count += 1
        } catch (err) {
          rmSync(temp, { force: true })
          throw new Error(
            `${file.name}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          )
        }
      }

      this.hooks.onProgress(null)
      const result: ReceiveResult = {
        title: offer.title,
        dir,
        count,
        receivedAt: Date.now(),
      }
      console.log(`[files] 已接收 ${count} 个文件: ${dir}`)
      this.hooks.onReceived(result)
      return result
    } finally {
      this.busy = false
    }
  }

  /**
   * 提交作业文件。
   *
   * 每次只传一个文件，失败就停：老师那一侧会按「学号-姓名」建目录，
   * 反复重试同一个坏文件没有意义，不如把错误直接显示给学生。
   */
  async upload(
    session: HomeworkCollectData,
    endpoint: TeacherEndpointRef,
    files: string[],
    identity: { id: string; studentNo: string; name: string },
  ): Promise<UploadResult> {
    if (this.busy) return { ok: false, uploaded: 0, reason: '正在传输文件，请稍候' }
    if (files.length === 0) return { ok: false, uploaded: 0, reason: '没有选择文件' }
    this.busy = true
    let uploaded = 0
    try {
      for (const file of files) {
        let size = 0
        try {
          size = statSync(file).size
        } catch {
          return { ok: false, uploaded, reason: `文件不存在: ${basename(file)}` }
        }
        if (size > session.maxBytes) {
          return {
            ok: false,
            uploaded,
            reason: `${basename(file)} 超过上限 ${Math.round(session.maxBytes / 1024 / 1024)} MB`,
          }
        }

        const label = basename(file)
        this.hooks.onProgress({ direction: 'up', label, received: 0, total: size })
        try {
          await this.post(endpoint, session, identity, file, size, (received) => {
            this.hooks.onProgress({ direction: 'up', label, received, total: size })
          })
          uploaded += 1
        } catch (err) {
          return {
            ok: false,
            uploaded,
            reason: `${label}: ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }
      this.hooks.onProgress(null)
      console.log(`[files] 已提交 ${uploaded} 个文件到教师机（${session.title}）`)
      return { ok: true, uploaded }
    } finally {
      this.busy = false
    }
  }

  private download(
    endpoint: TeacherEndpointRef,
    path: string,
    target: string,
    onProgress: (received: number) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve()
      }

      const req = request(
        { host: endpoint.ip, port: endpoint.port, path, method: 'GET' },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume()
            finish(new Error(`HTTP ${res.statusCode ?? '?'}`))
            return
          }
          const out = createWriteStream(target)
          let received = 0
          res.on('data', (chunk: Buffer) => {
            received += chunk.length
            onProgress(received)
          })
          res.on('error', (err) => {
            out.destroy()
            finish(err)
          })
          out.on('error', (err) => {
            res.destroy()
            finish(err)
          })
          out.on('finish', () => finish())
          res.pipe(out)
        },
      )
      req.setTimeout(60_000, () => {
        req.destroy(new Error('下载超时'))
      })
      req.on('error', (err) => finish(err))
      req.end()
    })
  }

  private post(
    endpoint: TeacherEndpointRef,
    session: HomeworkCollectData,
    identity: { id: string; studentNo: string; name: string },
    file: string,
    size: number,
    onProgress: (received: number) => void,
  ): Promise<void> {
    const url = new URL(session.uploadPath, `http://${endpoint.ip}:${endpoint.port}`)
    url.searchParams.set('deviceId', identity.id)
    url.searchParams.set('studentNo', identity.studentNo)
    url.searchParams.set('name', identity.name)
    url.searchParams.set('fileName', basename(file))

    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve()
      }

      const req = request(
        {
          host: endpoint.ip,
          port: endpoint.port,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': size,
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('error', (err) => finish(err))
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8')
            let parsed: { ok?: boolean; error?: string } = {}
            try {
              parsed = JSON.parse(body) as { ok?: boolean; error?: string }
            } catch {
              /* 非 JSON 响应：按状态码判断 */
            }
            if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300 && parsed.ok !== false) {
              finish()
            } else {
              finish(new Error(parsed.error ?? `HTTP ${res.statusCode ?? '?'}`))
            }
          })
        },
      )

      const input = createReadStream(file)
      let sent = 0
      input.on('data', (chunk: Buffer | string) => {
        sent += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        onProgress(sent)
      })
      input.on('error', (err) => {
        req.destroy()
        finish(err)
      })
      req.setTimeout(120_000, () => {
        req.destroy(new Error('上传超时'))
      })
      req.on('error', (err) => finish(err))
      input.pipe(req)
    })
  }
}