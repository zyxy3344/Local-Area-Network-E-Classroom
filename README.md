# 局域网电子教室

[![CI](https://github.com/zyxy3344/Local-Area-Network-E-Classroom/actions/workflows/ci.yml/badge.svg)](https://github.com/zyxy3344/Local-Area-Network-E-Classroom/actions/workflows/ci.yml)

教师端主控台 + 学生端 Agent，用于同一局域网内完成屏幕广播、远程控制、监考与终端管理。

## 界面预览

**监看与广播**：左侧是学生机列表，右侧实时画面；广播期间这里显示的就是学生机收到的画面。

![教师端监看与广播](docs/images/teacher-monitor.png)

| 未选择学生机时的舞台 | 全班监看缩略图墙 |
| --- | --- |
| ![舞台占位提示](docs/images/teacher-idle.png) | ![全班监看缩略图墙](docs/images/teacher-wall.png) |

## 下载

学生端绿色包（zip，解压即用）与各版本更新说明见
[Releases](https://github.com/zyxy3344/Local-Area-Network-E-Classroom/releases)。
教师端也提供安装包与绿色版；想改代码或调试时，`git pull` 后 `npm start` 更直接。

## 组成

| 包 | 位置 | 说明 |
| --- | --- | --- |
| `@lanclass/shared` | `packages/shared` | 两端共用的协议定义、类型、帧编解码 |
| `@lanclass/teacher` | `packages/teacher` | 教师端 Electron 应用（主控台） |
| `@lanclass/student` | `packages/student` | 学生端 Electron 应用（托盘常驻 Agent） |

## 环境要求

- Node.js >= 20.19（开发用 24.x）
- Windows 10/11（键鼠注入依赖 `user32.dll`）

## 包管理器

本仓库以 **npm workspaces** 为主（`package.json` 的 `workspaces` 字段），
同时保留了 `pnpm-workspace.yaml`，两种方式都可用。

> 之所以以 npm 为主：本机 pnpm 在导入包时会反复报
> `EPERM: rename 'xxx_tmp_N' -> 'xxx'`（Windows 不允许 rename 覆盖已存在的目录），
> npm 直接解包 tarball 没有这个问题。

> **注意**：根目录 `.npmrc` 显式清空了 npm 代理并锁定 `registry.npmmirror.com`。
> 如果你的机器上有可用的代理，可以自行调整该文件。

## 常用命令

```bash
npm install            # 安装依赖
npm run dev            # 同时启动教师端与学生端（开发模式）
npm start              # 只用构建产物启动教师端（接近安装包行为）
npm run build          # 构建两个应用
npm run typecheck      # 类型检查
npm run lint           # ESLint
npm run smoke          # 端到端冒烟测试（自动起两端并验证图像通路）
npm run dist           # 打包成 Windows 安装包 + 绿色版
```

单独启动：

```bash
npm run dev --workspace=@lanclass/teacher
npm run dev --workspace=@lanclass/student
```

日常改代码**不用打包**，用上面两条 dev 命令即可：渲染层改动热更新，
主进程改动会自动重启。想跑「接近安装包」的行为（走 `out/` 里的构建产物，
不经过 Vite 开发服务器）用：

```bash
npm start --workspace=@lanclass/teacher   # = electron-vite build && electron .
```

> 运行前先关掉已开着的教师端/学生端，7001~7003 是独占端口。

## 持续集成与发布

- 推送到 `main`、提交 PR 或打 `v*` 标签，都会在 GitHub Actions 上跑一遍
  **类型检查 → Lint → 构建 → 冒烟测试**（`.github/workflows/ci.yml`）。
- 冒烟测试会在这台 Windows runner 上真的启动教师端与学生端、跑完 9 条通路；
  失败时在 Actions 页面的 Artifacts 里能下载 `smoke-logs`（日志文件是 UTF-8 BOM，
  中文不会乱码）。
- 仓库 `.npmrc` 锁定的是国内镜像，CI 里改用官方源（`--registry` + `--replace-registry-host`），
  并在缓存里保留 Electron 运行时，避免每次重新下载 110 MB。
- 发布新版本：`git tag v0.2.0 && git push origin v0.2.0`，然后在 GitHub
  「Releases → Draft a new release」里：
  - 点「Generate release notes」会按 `.github/release.yml` 的标签规则自动分组；
  - 或直接复制 `.github/RELEASE_NOTES_TEMPLATE.md` 手写（模板已包含升级说明、
    学生端是否要重装、验证清单与 SHA256 校验）。
- 学生端 zip 目前不在 CI 里构建（打包要 NSIS 与 100+ MB 运行时，耗时且容易受
  网络影响），仍按 `npm run dist` 在本机出包后手动上传。

## 端口

| 端口 | 协议 | 用途 |
| --- | --- | --- |
| 7001 | TCP / WebSocket + HTTP | 控制通道：指令、心跳、设备状态；同端口还提供 `/lanclass/whoami` 身份探测 |
| 7002 | TCP / 二进制帧 | 视频流通道：MJPEG 画面 |
| 7003 | UDP 广播 | 设备发现 |

教师端为服务端，学生端零配置主动连接。学生机按四步找教师机，任一成功即连：

1. 环境变量 `LANCLASS_TEACHER`（调试用）
2. 手动填写的地址
3. 上次连上的地址（自动记住）
4. **自动搜索**：先听 UDP 广播（7003），同时/失败后扫描本机所在网段的 7001，
   用 `GET /lanclass/whoami` 确认对方是不是教师端

第 4 步的 TCP 扫描是为了兜住「防火墙拦 UDP、交换机不转发广播、教师机多网卡」
这些真实机房常见问题——只要 7001 通，就一定能找到。学生端面板上有
「自动搜索教师机」按钮，会显示扫描进度。

详细协议见 [`docs/protocol.md`](docs/protocol.md)，部署步骤见 [`docs/deployment.md`](docs/deployment.md)，
测试步骤见 [`docs/testing.md`](docs/testing.md)。

## 当前进度

- [x] M0 工程基座（npm workspaces、electron-vite、electron-builder）
- [x] M1 设备发现、控制通道、屏幕广播、监考预览
- [x] M1+ 全班监看缩略图墙（一屏看全部在线机器，点开放大 / 双击接管）
- [x] M2 远程键鼠注入（koffi FFI）、教师端接管交互（接管时学生端广播遮罩自动让位）
- [x] M2 考试锁定模式（全屏置顶遮罩 + `DisableTaskMgr` 策略禁用任务管理器）
- [x] M2+ 学生端防脱离（多屏遮罩、键盘钩子、退出拦截、托盘退出需密码、看门狗拉起、`--unlock` 应急解锁）
- [x] M2+ 断联保护锁（联系不上教师机超过 2 分钟自动锁定，教师端恢复后自动解除）
- [x] M3 广播录制与回放（`.lcrec` 容器）、监考截图
- [x] M3+ 学生端自动搜索教师机（UDP 广播 + TCP 网段扫描双通道，连不上会自愈）
- [x] M4 作业与文件管理（教师分发文件、学生提交作业，复用 7001 端口 HTTP 直传）
- [x] M5 终端管理（远程 PowerShell 命令、常用信息查询、打开网页、远程注销/重启/关机（带倒计时））
- [x] M6 交付与日志（文件日志 + 自动清理、页面/托盘入口、开机自启说明）

## 开发备忘（踩过的坑）

1. **pnpm 在本机无法完成安装**：导入包时 `rename tmp -> dest` 报 EPERM，
   根因是 Windows 不允许 rename 覆盖已存在的目录，而 pnpm 的清理步骤在含中文的路径下会静默失败。
   改用 npm workspaces 规避。`scripts/clean.mjs` 也因此改成手写递归删除
   （`fs.rmSync({recursive:true})` 同样会出现「文件删了目录还在」）。

2. **同机联调时 UDP 自动发现失效**：Windows 下两个套接字绑定同一 UDP 端口时，
   只有先绑定者能收到数据报，所以同机的教师端与学生端互相发现不到。
   跨机器部署没有这个问题。现在学生端会自动扫到 `127.0.0.1`，不必再设环境变量；
   想跳过搜索仍可用：
   ```bash
   set LANCLASS_TEACHER=127.0.0.1
   ```
   或在学生端面板里手动填写教师机地址。

3. **koffi 3.x 的函数绑定用四参数形式**：
   `user32.func('__stdcall', 'SetCursorPos', 'bool', ['int32_t', 'int32_t'])`。
   把调用约定写进原型字符串（`'__stdcall bool SetCursorPos(...)'`）会报
   `Unknown or invalid type name '__stdcall'`。

4. **koffi 是 N-API 预编译二进制**，无需本地编译，也不必为 Electron 做 ABI 重编译；
   但打包时必须 `asarUnpack` 放行 `@koromix/koffi-win32-x64`，否则运行时 `dlopen` 失败。
   **注意**：electron-builder 的匹配器不认 `**/node_modules/xxx/**`（匹配时用的相对路径不是从
   `node_modules` 起算），写成那样会静默匹配不到、`resources/app.asar.unpacked` 为空，
   打包照样成功，但学生机上启动就崩。可用写法是 `**/koffi-win32-x64/**` 或 `**/*.node`。
   验证时记得看 `resources/app.asar.unpacked`（带 `app.` 前缀），不是 `resources/asar.unpacked`。

5. **Electron 的 postinstall 可能静默失败**（`dist` 目录建好但没有可执行文件）。
   `scripts/postinstall.mjs` 会强制重跑一次并指定国内镜像。

6. **回放窗口的 `did-finish-load` 不等于渲染层就绪**：那时 React 的 effect 还没执行，
   preload 暴露的 `onReplayFrame` 等监听器尚未注册，主进程立刻推的元信息与首帧会全部丢失
   （表现为时长 `00:00`、画面空白）。改成渲染层挂好监听后发 `replay:ready`，
   主进程收到才推数据。`npm run smoke` 的「通路 5」就是在守这条。

7. **屏幕采集不能用主进程 `desktopCapturer.getSources()` 轮询**：
   每次调用都要重建缩略图，实测 400~500 ms/次（320×240 也一样），
   于是无论把 fps 配成多少，实际只有约 **2 fps**，广播看起来「卡」。
   现在改成隐藏渲染进程页面里的
   `getDisplayMedia` → `MediaStreamTrackProcessor` → `OffscreenCanvas` → JPEG → IPC，
   720p 实测能跑满配置的 10 fps（1080p 编码约 24 ms/帧）。
   两个连带坑：
   - 隐藏窗口会被节流，**别用 `setInterval` 当节拍**（100 ms 定时器实际约 120 ms，
     10 fps 目标只跑到 8.4）；改成「来一帧判一次」按间隔丢帧。
   - 要按 30 fps 申请采集轨，再用目标间隔丢帧。直接按目标帧率申请时，
     采集轨自带抖动，同样的间隔去筛会漏掉约三成帧（10 fps 只跑到 7.6）。
   - 隐藏窗口还开着时 `window-all-closed` 不会触发，主窗口关闭时要显式 `app.quit()`。

8. **采集日志里的 `[broadcast] 实际采集 X fps`** 是排查「卡不卡」的第一手证据：
   它会区分「采集端慢」和「网络挤」——采集帧率达标就说明瓶颈在别处。

9. **防火墙自检不能调 `Get-NetFirewallRule`**：普通权限下它直接「拒绝访问」，
   所以自检脚本改成直接读注册表里的规则缓存
   （`HKLM\SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules`），
   一次读出一千多条规则的 `Dir/Action/Protocol/LPort/App/Profile/Active` 再自己匹配。
   两个坑：
   - 规则字段用 `|` 分隔、键值用 `=` 连接，`Profile`/`LPort` 可能重复出现，要合并成逗号列表。
   - `Get-ItemProperty` 拿到的 `PSObject.Properties` 里值不是字符串，要 `[string]` 转一次；
     千级规则下用 `List<object>` 而不是 `+=`（后者是平方复杂度）。
   实测整次自检约 3.5~4 s，是异步跑的，不挡启动。
   放行本身必须走 `Start-Process -Verb RunAs` 提权，三条规则塞进同一个提权进程，
   否则会连弹三个 UAC。

10. **`EventEmitter` 的 `error` 事件没有监听器时会直接 throw**：
    视频流客户端（学生端）在 socket 出错时 `emit('error')`，一开始没人监听，
    结果教师端一重置连接，学生端就弹「A JavaScript error occurred in the main process」。
    两条一起改才稳：
    - 构造函数里挂一个兜底监听器（`this.on('error', () => {})`），业务侧再挂自己的处理；
    - `connect()` 里先拆旧 socket 再建新的。否则同一 deviceId 会有两条连接，
      教师端关掉旧的那条，本机就收到一个莫名其妙的 `ECONNRESET`。
    另外两个主进程都加了 `process.on('uncaughtException')` 兜底：
    记日志后继续跑，避免课堂上弹出一个必须手点的模态框。

## 监考与全班监看

- 左侧点「查看」单看某台；右侧「全班监看（N 台）」把**所有在线学生机**铺成一屏缩略图墙，
  按学号排序，掉线机器灰罩标「已离线」。单击放大某一台，双击或点「接管」直接控制。
- 墙是手动开关，平时学生机完全不采集屏幕；退出墙模式时所有采集立刻停止。
- 档位按台数自动选：≤30 台 `480×270 @ 3fps`，31~60 台 `320×180 @ 2fps`，
  教师端窗口最小化时降到 `1fps`；墙里点开的那台切 `1280×720 @ 10fps`，接管切 `1440×810 @ 24fps`。
- 广播期间墙自动暂停（学生机画面就是广播内容），广播结束自动恢复。
- 教师端每 10 秒在控制台打一行 `[monitor] 监考帧 N fps · M 台 · 平均 K KB/帧`，现场调档看这行。
- 性能保护：主进程把监考帧按 50 ms 合并后一次 IPC；渲染层只解码视口内的格子，
  并按显示尺寸解码；采集指令按 30 ms 错峰下发，避免几十台同时 `getDisplayMedia`。

## 录像与截图

- 广播时点「录制」即可录制本次广播，停止广播会自动结束录制。
- 录像存于 `%TEMP%\lanclass-recordings`（单文件 `.lcrec`，体积/时长上限 300 MB / 15 分钟）。
- 「录像库」按钮可列出本机录像，直接回放或在资源管理器中定位。
- 监考网格里每台机器都有「截图」，存到 `图片\局域网电子教室\截图`，文件名带学号与时间。
- 容器格式与实现取舍见 [`docs/recording-format.md`](docs/recording-format.md)。

## 文件与作业

- 教师端右上角「📁 文件与作业」：
  - 「分发文件」选文件后发给所有在线学生机；左侧勾选学生机时只发给选中的机器。
  - 「收集作业」开始后，学生端面板会出现「选择文件并提交」。
- 文件不走 WebSocket：下载/上传复用教师机 7001 端口的普通 HTTP，控制通道只传元数据和回执，
  几十 MB 的作业不会把心跳和远程控制堵住。
- 学生机接收目录：`文档\局域网电子教室\接收文件\<批次名>-<时间戳>\`
- 教师机作业目录：`文档\局域网电子教室\作业\<作业名>-<时间戳>\<学号-姓名>\`
- 协议细节见 [`docs/protocol.md`](docs/protocol.md) 第 4 节。

## 终端管理

- 教师端右上角「⌨ 终端」：对选中的学生机（未勾选时= 所有在线学生机）执行 PowerShell 命令。
- 命令用 `-EncodedCommand`（UTF-16LE + base64）下发，中文、引号、换行都不需要转义；
  输出编码固定为 UTF-8，中文不会变成 GBK 乱码。
- 常用信息按钮：系统信息、磁盘空间、IP 配置、前 10 进程。
- 打开网页：输入网址（可省略 `https://`），在目标学生机上用**默认浏览器**打开；只接受 http / https。
- 电源按钮：注销、重启、关机、取消关机。重启/关机支持**倒计时**（默认 60 秒，0 = 立即），
  学生机会显示 Windows 自带倒计时提示，倒计时期间可用「取消关机」撤销。
- 单条命令超时 1~60 秒（默认 15 秒），超时会被杀掉并返回原因；输出上限 64 KB，超出标记「已截断」。
- 命令以**学生账户权限**运行、不提权，需要管理员的命令会以非 0 退出码失败。

## 日志

两端都会把控制台输出同时写入日志文件（打包后的学生端没有控制台，只能靠文件排障）：

| 端 | 位置 | 打开方式 |
| --- | --- | --- |
| 教师端 | `%APPDATA%\LanClassTeacher\logs\teacher-*.log` | 页脚「日志目录」 |
| 学生端 | `%APPDATA%\LanClassStudent\logs\student-*.log` | 托盘右键 / 面板「打开日志目录」 |
| 学生端看门狗 | 同目录 `watchdog-*.log` | 同上 |

- 按进程分文件，行格式 `时间 级别 [pid] 内容`，UTF-8 带 BOM（记事本直接打开中文正常）。
- 每 500ms 成批写盘；保留 14 天、最多 40 个文件；单文件 8 MB 上限。
- 需要统一收集时用 `LANCLASS_LOG_DIR` 覆盖目录。
- 细节见 [`docs/deployment.md`](docs/deployment.md) 第五节。

## 开机自启

- 学生端在打包版（安装版 / 绿色 zip）首次启动时会自动注册开机自启（`setLoginItemSettings`），
  开发模式不注册。
- 绿色 zip 解压后**不要移动位置**：自启记录的是当前 exe 路径，移动后需重新启动一次让它更新。
- 教师端不注册开机自启，由老师按需手动启动。
