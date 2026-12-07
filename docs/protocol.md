# 局域网电子教室 · 协议规范

协议版本：`1`（`PROTOCOL_VERSION`）

两端角色：**教师端 = 服务端**，**学生端 = 客户端**。

```
┌──────────────┐   7001/TCP (WebSocket)   ┌──────────────┐
│   学生端      │ ─────────────────────────▶ │   教师端      │
│  ControlClient│ ◀───────────────────────── │ ControlServer │
└──────┬───────┘                           └──────┬───────┘
       │                                          │
       │  7002/TCP (二进制帧, 双向)                  │
       └──────────────────────────────────────────▶│
                                                  ┌──────────────┐
                                                  │   学生端 B    │
                                                  └──────────────┘
```

---

## 1. 控制通道（7001 / WebSocket）

教师端监听 `0.0.0.0:7001`，学生端主动连接 `ws://<teacher-ip>:7001`。

所有消息都是 UTF-8 JSON 文本帧，统一信封：

```jsonc
{
  "v": 1,        // 协议版本
  "t": "ping",   // 消息类型
  "id": "uuid",  // 消息 ID
  "ts": 1733000000000, // 发送时间戳
  "data": {}     // 业务数据
}
```

### 握手流程

```
学生端                                教师端
  │  hello { identity, screen }  ────▶ │
  │                                     │  注册设备 -> 状态 online
  │  welcome { identity, screen } ◀─── │
  │                                     │
  │  ping / pong  每 5 秒往返            │
```

`identity` 字段：

```jsonc
{
  "id": "student-a1b2c3d4",   // 首次运行生成后持久化
  "name": "机位-07",
  "hostname": "PC-07",
  "role": "student",
  "ip": "192.168.1.107",
  "os": "10.0.19045  x64",
  "version": "0.1.0"
}
```

### 消息类型总表

| 类型 | 方向 | 说明 |
| --- | --- | --- |
| `hello` | 学生 → 教师 | 握手，携带身份与屏幕信息 |
| `welcome` | 教师 → 学生 | 握手确认，返回教师身份 |
| `ping` / `pong` | 双向 | 心跳，间隔 5 秒 |
| `bye` | 双向 | 主动断开 |
| `error` | 双向 | 错误信息 |
| `device.info` | 教师 → 学生 | 单个设备状态 |
| `device.list` | 教师 → 学生 | 设备列表 |
| `device.online` / `device.offline` | 教师 → 学生 | 上下线通知 |
| `cast.start` | 教师 → 学生 | 开始屏幕广播 |
| `cast.stop` | 教师 → 学生 | 停止广播 |
| `cast.state` | 教师 → 学生 | 广播状态 |
| `monitor.request` | 教师 → 学生 | 请求回传监考画面 |
| `monitor.stop` | 教师 → 学生 | 停止回传 |
| `monitor.state` | 教师 → 学生 | 监考状态 |
| `input.mouse` | 教师 → 学生 | 鼠标事件（M2） |
| `input.key` | 教师 → 学生 | 键盘事件（M2） |
| `input.text` | 教师 → 学生 | 文本输入（M2） |
| `fs.list` / `fs.list.result` | 教师 ↔ 学生 | 目录浏览（预留，当前版本未使用） |
| `file.offer` / `file.state` | 教师 ↔ 学生 | 文件分发：先下发元数据，再走 7001 的 HTTP 下载 |
| `homework.collect` / `homework.stop` | 教师 → 学生 | 开始 / 结束收集作业 |
| `cmd.exec` / `cmd.result` | 教师 → 学生 | 终端命令（M5，结果异步回传） |
| `lock.mode` / `lock.state` | 教师 ↔ 学生 | 考试锁定（M2） |
| `control.takeover` | 教师 → 学生 | 接管/交还键鼠，接管期间学生端隐藏广播遮罩 |

### 掉线判定

- 教师端每 5 秒对所有连接发 WebSocket ping，未回 pong 的连接立即 terminate。
- 学生端每 5 秒发应用层 `ping`，教师端回 `pong`。
- 教师端另有 12 秒无数据判定，置设备状态为 `offline`。
- 学生端断线后按 `1s → 2s → 4s → 8s → 15s` 指数退避重连。

### 终端命令（M5）

```jsonc
// cmd.exec（教师 → 学生）
{ "requestId": "a1b2c3d4e5f6", "command": "Get-Process | Select-Object -First 5", "timeoutMs": 15000 }

// cmd.result（学生 → 教师）
{
  "requestId": "a1b2c3d4e5f6", "ok": true, "exitCode": 0, "durationMs": 420,
  "output": "…", "error": null, "truncated": false
}
```

- 学生端用 `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand <base64>`
  执行；`-EncodedCommand` 走 UTF-16LE + base64，中文、引号、换行都不需要转义。
- 脚本前缀固定三句：`$ProgressPreference='SilentlyContinue'`（关掉写进 stderr 的 CLIXML 进度）、
  `$OutputEncoding` 与 `[Console]::OutputEncoding` 设为 UTF-8。不设的话中文系统的重定向输出是 GBK，
  教师端会看到乱码。
- `timeoutMs` 由教师端限制在 1~60 秒，默认 15 秒；超时会杀掉进程并返回
  `error: 命令执行超时`。
- `output` 最多 64 KB，超出截断并置 `truncated: true`；命令文本最多 2000 字符。
- 命令以**学生账户权限**运行，不提权。需要管理员的命令会以非 0 退出码失败，
  失败原因在 `error` 里。
- `requestId` 由教师端生成，用于把多台机器的结果对回同一次下发；教师端按
  `deviceId + requestId` 展示结果。

教师端的几个「一键操作」本质就是拼好的脚本，协议层不新增消息：

| 操作 | 实际命令 |
| --- | --- |
| 打开网页 | `Start-Process 'https://example.com/'`（只允许 http/https，单引号转义） |
| 关机（倒计时 60 秒） | `shutdown /s /t 60 /c "老师要求：60 秒后关机，请及时保存"` |
| 重启（倒计时 60 秒） | `shutdown /r /t 60 /c "老师要求：60 秒后重启，请及时保存"` |
| 注销 | `shutdown /l` |
| 取消关机 | `shutdown /a` |

`/t` 的倒计时由 Windows 自己弹窗显示；`/c` 是提示文案（最长 512 字符，中文正常）。
倒计时期间再下发 `shutdown /a` 可撤销。

---

## 2. 视频流通道（7002 / TCP）

**独立于控制通道**，避免几百 KB 的画面包把控制指令堵在后面造成键鼠卡顿。

### 连接与握手

学生端连接教师端 `7002` 后，先发一行 JSON 握手（以 `\n` 结尾）：

```json
{"magic":"LANCLASS-STREAM/1","role":"student","deviceId":"student-a1b2c3d4"}
```

教师端据此把该 TCP 连接与对应设备绑定。

> **实现注意**：解析握手时不能假定结尾的 `\n` 一定还在。
> TCP 收包会把分隔符切到别的包里，若解析器找不到换行符就直接判失败，
> 教师端会销毁连接，学生端进入「连上 -> 被断开 -> 重连」的循环，
> 表现为广播画面完全收不到。`parseStreamHandshake` 因此对
> 带/不带换行符两种形态都做兼容。

### 方向约定

连接本身是双向的，**方向即区分帧类型**，因此帧头里不需要流 ID：

- 教师 → 学生：广播画面，所有目标学生收到的是同一份数据
- 学生 → 教师：该学生的监考画面

### 屏幕采集管线（决定实际帧率）

```
getDisplayMedia（视频轨，采集 30 fps）
  → MediaStreamTrackProcessor 取帧
  → 按目标帧间隔丢帧（不补帧）
  → OffscreenCanvas.drawImage + convertToBlob(jpeg)
  → IPC 交给主进程 → 7002
```

- 采集跑在隐藏的渲染进程页面（教师端 `capture.html`，学生端 `capture.html`），
  主进程只负责组帧、分发和统计帧率。学生端「监考 / 接管」只采**主屏**。
- **不能用主进程 `desktopCapturer.getSources()` 轮询**：每次调用都要重建缩略图，
  实测 470~530 ms/次（哪怕只要 320×240，1080p 也一样），硬顶约 **2 fps**——
  这正是早期版本「广播一顿一顿」和学生屏「看不清」的根因。
- 采集轨固定按 30 fps 请求，目标帧率由渲染层丢帧实现。不能用 `setInterval` 做节拍：
  隐藏窗口会被 Chromium 节流，100 ms 定时器实际约 120 ms（目标 10 fps 只跑到 8.4）。
- 编码开销参考：1280×720 约 18 ms/帧、1920×1080 约 24 ms/帧、960×540 约 9 ms/帧。
- 帧率基准（同一台机器实测）：720p@10 稳定 10.0 fps，单帧约 50 KB → 每台学生机约 500 KB/s。

### 帧格式

```
偏移  长度  字段
0     1     type         0x01 = JPEG, 0x02 = H264（预留）
1     2     flags        bit0 = 关键帧
3     4     width
7     4     height
11    4     payloadLength
15    N     payload
```

全部为小端序。帧头固定 15 字节，单帧 payload 上限 8 MB。

因为 TCP 是字节流，一次 `read` 未必对应一帧，接收端必须用 `FrameAssembler` 累积还原。

### 画质档位

| 档位 | 分辨率 | 帧率 | JPEG 质量 | 用途 |
| --- | --- | --- | --- | --- |
| `grid` | 320×240 | 2 fps | 30 | 极低带宽缩略图（保留） |
| `wall` | 480×270 | 3 fps | 40 | 全班监看墙（≤30 台） |
| `wallLite` | 320×180 | 2 fps | 35 | 全班监看墙（31~60 台） |
| `wallIdle` | 240×135 | 1 fps | 30 | 全班监看墙（教师端窗口不可见） |
| `monitorGrid` | 640×360 | 5 fps | 45 | 5 台以上监看 |
| `monitor` | 960×540 | 8 fps | 55 | 2~4 台监看 |
| `detail` | 1280×720 | 10 fps | 60 | 单机细看 |
| `control` | 1440×810 | 24 fps | 55 | 远程接管（帧率优先） |
| `high` | 1920×1080 | 15 fps | 75 | 广播目标机 |

> 监看档位由教师端按当前监看数量自动选择：单机 `detail`（接管时 `control`），
> 2~4 台 `monitor`，5 台以上 `monitorGrid`。30 台全部监看时整机回传约
> 25 KB/帧 × 5 fps × 30 ≈ 3.7 MB/s，千兆局域网无压力。
>
> 「全班监看」是另一条路径：所有在线学生机统一用墙档回传，≤30 台选 `wall`、
> 31~60 台自动降到 `wallLite`，教师端窗口最小化时降到 `wallIdle`。墙里点开
> 某台会切 `detail`，接管切 `control`。多个采集指令会以 30 ms 间隔错峰下发，
> 避免几十台机器同时打开 `getDisplayMedia` 让教师机瞬间卡一下。
>
> `control` 档额外带 `cursor: never`：接管时画面不画学生机指针，教师端用
> 本地光标即时跟随，避免「画面里 24fps 的指针 + 真实指针」叠成拖影。

---

## 3. 设备发现（7003 / UDP 广播）

教师端与学生端都监听 7003，并每 2 秒广播一次自身信息（UTF-8 JSON）。

```jsonc
{
  "magic": "LANCLASS/1",
  "role": "teacher",          // 或 "student"
  "id": "...", "name": "...", "hostname": "...", "ip": "192.168.1.10",
  "port": 7001,              // 该角色的控制通道端口
  "os": "...", "version": "0.1.0",
  "screen": { "width": 1920, "height": 1080, "scaleFactor": 1 },
  "studentNo": "20260001", "seat": "07", "group": "A",
  "ts": 1733000000000
}
```

学生机收到 `role === "teacher"` 的包即认为发现了教师机，据此连接。
教师机收到 `role === "student"` 的包则用于在界面上提前显示离线学生。

### 广播目标

教师端不只发 `255.255.255.255`，还会给每块网卡算一个**定向广播地址**
（例如 `192.168.1.255`）各发一份。机房教师机常见「有线 + 无线 + VMware 虚拟网卡」
共存，只发全局广播时数据报只会从默认网卡出去，另一网段的学生机就收不到。

`cast.start` 支持只发给指定学生机：教师端对每条连接单独 `send`，
`cast.stop` 同理。广播进行中改目标时，只给**被移出名单**的机器补发 `cast.stop`
（之前是「全部在线」时无法精确枚举，改为对全体发一次 `cast.stop` 再给新目标发 `cast.start`），
因此保留在名单里的学生机画面不会中断。

### 兜底：TCP 网段扫描（学生端）

UDP 广播在很多真实机房里不可用：Windows 防火墙默认拦入站 UDP、
交换机不转发广播、教师机多网段…… 但「连得上」的硬前提是 7001/TCP 通，
所以学生端在发现不到教师机时会**扫本机所在网段**：

```
GET http://<每个候选 IP>:7001/lanclass/whoami
```

教师端在控制通道的**同一个端口**上挂了极简 HTTP 服务，命中时返回：

```json
{ "app": "lanclass", "role": "teacher", "proto": 1,
  "name": "TEACHER-PC", "hostname": "teacher-pc", "version": "0.1.0", "port": 7001 }
```

除文件分发 / 作业上传（见第 4 节）外，其它路径一律 404，避免被误判成普通 Web 服务。探测用 HTTP 而不是直接开 WebSocket，
是因为失败代价低（一个 SYN 加几十字节响应），不会在教师端留下半开连接。

扫描细节：

- 默认并发 96，单地址超时 400 ms，/24 网段最差约 1.3 秒扫完
- 候选地址按「离本机由近到远」排序，教师机常见的 `.1` / `.2` / `.10` 会在前几十个命中
- 虚拟网卡（VMware / Hyper-V / WSL / VPN）排在真实网卡之后；`169.254.x.x` 直接跳过
- 学生端记住上次连上的地址，下次启动先试它

> 同机联调时教师端与学生端会争用同一个 UDP 端口，
> 此时自动搜索会命中 `127.0.0.1`，无需再手动填地址。

---

## 4. 文件与作业（7001 / HTTP，M4）

作业文件不走 WebSocket：几十 MB 的 base64 塞进 JSON 会把心跳和键鼠指令堵在后面。
两条大流量通路复用教师端 7001 端口上的普通 HTTP，控制通道只传元数据与回执。

| 方法 | 路径 | 方向 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/lanclass/files/<token>` | 学生 ← 教师 | 下载分发文件；token 每次分发随机生成，30 分钟后失效 |
| `POST` | `/lanclass/upload?session=<id>&deviceId=…&studentNo=…&name=…&fileName=…` | 学生 → 教师 | 上传作业；教师按「学号-姓名」建目录 |

### 控制消息

| 类型 | 方向 | 说明 |
| --- | --- | --- |
| `file.offer` | 教师 → 学生 | 一批待下载文件：`batchId`、`title`、`files[{id,name,size,path}]`、`totalBytes` |
| `file.state` | 学生 → 教师 | 下载结果：`state=done/failed`，附 `received`/`total`/`dir` 或 `error` |
| `homework.collect` | 教师 → 学生 | 开始收作业：`sessionId`、`title`、`uploadPath`、`maxBytes`（200 MB） |
| `homework.stop` | 教师 → 学生 | 结束收作业 |

细节：

- 学生端保存到 `文档\局域网电子教室\接收文件\<批次标题>-<时间戳>\`，重名自动加 `(1)`。
- 教师端保存到 `文档\局域网电子教室\作业\<作业名>-<时间戳>\<学号-姓名>\`。
- 断线重连后，教师端在 `hello` 处理里补发仍在有效期内的 `file.offer` 和仍在进行的
  `homework.collect`；学生端收到新的 `welcome` 时先清空旧作业状态，避免显示过期入口。
- 上传超过 `maxBytes` 返回 413；收集结束后再上传返回 409。
- 文件名在两端都会清洗（去路径分隔符与 Windows 非法字符），避免 `../` 打到目录外。

---

## 5. 编解码器抽象

`StreamCodec` 接口（`packages/shared/src/types/stream.ts`）把采集、推流、渲染解耦：

```ts
interface StreamCodec {
  readonly id: 'mjpeg' | 'h264'
  encode(frame: CapturedFrame): Uint8Array
  decode(payload: Uint8Array): CapturedFrame | null
}
```

当前实现为 MJPEG（Electron `nativeImage.toJPEG`）。
将来接入 H.264 只需新增实现类并在帧头写入 `type = 0x02`，传输层与界面代码无需改动。

---

## 6. 安全说明

当前版本**未加密也未鉴权**，仅适用于可信的校园内网。如需在非受控网络使用，建议后续补充：

1. 控制通道与流通道可选 TLS（自签证书 + 指纹校验）。
2. 教师端生成一次性配对码，学生机首次连接时输入。
3. 报文增加 HMAC 校验，防止同网段其他设备伪造指令。
