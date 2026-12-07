import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 需要放行的端口：控制通道、视频流通道（TCP），设备发现（UDP） */
const PORTS = {
  control: 7001,
  stream: 7002,
  discovery: 7003,
} as const

export interface FirewallStatus {
  /** 检测是否成功（非 Windows、PowerShell 不可用时会失败） */
  checked: boolean
  /** Windows 防火墙是否在启用状态（关掉时下面两项恒为 true） */
  firewallEnabled: boolean
  /** 7001/7002 是否已有生效的入站放行规则 */
  portsAllowed: boolean
  /** 7003/UDP 是否放行；只影响 UDP 自动发现，不影响连接 */
  discoveryAllowed: boolean
  /** 是否已经存在针对本程序 exe 的放行规则（点过 Windows 弹窗） */
  appRuleFound: boolean
  /** 检测失败时的原因 */
  reason?: string
}

/**
 * 读取防火墙规则的 PowerShell 脚本。
 *
 * 为什么用 PowerShell 而不是 `Get-NetFirewallRule`：
 * 后者在**非管理员**下直接「拒绝访问」，而读注册表里的规则缓存不需要提权，
 * 这样教师端可以在普通权限下就判断出「学生机连不上是因为没放行」。
 *
 * 输出只有 ASCII（几个布尔值），避免中文规则名在 stdout 编码上出岔子。
 */
const INSPECT_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$keyPath = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules'
$appPath = $env:LANCLASS_FW_APP

$profiles = @()
foreach ($p in (Get-NetConnectionProfile)) { $profiles += $p.NetworkCategory }
if ($profiles.Count -eq 0) { $profiles = @('Domain', 'Private', 'Public') }

# 防火墙整个关掉时不需要任何规则；否则会把「防火墙已关闭」误报成「没放行」
$policyRoot = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy'
$storeOf = @{ Domain = 'DomainProfile'; Private = 'StandardProfile'; Public = 'PublicProfile' }
$firewallEnabled = $false
foreach ($name in $profiles) {
  $store = $storeOf[[string]$name]
  if (-not $store) { $store = 'StandardProfile' }
  $enabled = (Get-ItemProperty -Path "$policyRoot\\$store" -Name EnableFirewall).EnableFirewall
  if ($enabled -ne 0) { $firewallEnabled = $true }
}

# 一千多条规则里只挑入站规则解析；用 List 而不是 +=，后者在千级规模下是平方复杂度
$rules = New-Object System.Collections.Generic.List[object]
$item = Get-ItemProperty -Path $keyPath
foreach ($prop in $item.PSObject.Properties) {
  $raw = [string]$prop.Value
  if ($raw.IndexOf('Dir=In') -lt 0) { continue }
  if ($raw.IndexOf('Action=') -lt 0) { continue }
  $fields = @{}
  foreach ($part in ($raw -split '\\|')) {
    $idx = $part.IndexOf('=')
    if ($idx -lt 1) { continue }
    $k = $part.Substring(0, $idx)
    $v = $part.Substring($idx + 1)
    if ($fields.ContainsKey($k)) { $fields[$k] = $fields[$k] + ',' + $v } else { $fields[$k] = $v }
  }
  $rules.Add($fields)
}

function Profile-Applies($f) {
  if (-not $f.ContainsKey('Profile')) { return $true }
  foreach ($name in ($f['Profile'] -split ',')) {
    if ($profiles -contains $name) { return $true }
  }
  return $false
}

function Port-Included($value, $port) {
  if (-not $value) { return $true }
  if ($value -eq 'Any' -or $value -eq 'LocalPort') { return $true }
  foreach ($seg in ($value -split ',')) {
    if ($seg -match '^(\\d+)-(\\d+)$') {
      if ($port -ge [int]$Matches[1] -and $port -le [int]$Matches[2]) { return $true }
    } elseif ($seg -match '^\\d+$') {
      if ([int]$seg -eq $port) { return $true }
    }
  }
  return $false
}

function Rule-Matches($f, $proto, $port, $action) {
  if ($f['Dir'] -ne 'In') { return $false }
  if ($f['Active'] -ne 'TRUE') { return $false }
  if ($f['Action'] -ne $action) { return $false }
  if (-not (Profile-Applies $f)) { return $false }
  $ruleProto = $f['Protocol']
  if ($ruleProto -and $ruleProto -ne '256' -and [int]$ruleProto -ne $proto) { return $false }
  # 程序规则：命中本程序就视为覆盖所有端口
  if ($f['App'] -and $appPath) {
    $ruleApp = [string]$f['App']
    if ($ruleApp -ne 'System' -and $ruleApp -ne '') {
      $expanded = [System.Environment]::ExpandEnvironmentVariables($ruleApp).Trim()
      if ($expanded -ieq $appPath) { return $true }
    }
  }
  if (-not $f.ContainsKey('LPort')) { return $false }
  return (Port-Included $f['LPort'] $port)
}

function Port-Covered($proto, $port) {
  foreach ($f in $rules) {
    if (Rule-Matches $f $proto $port 'Block') { return $false }
  }
  foreach ($f in $rules) {
    if (Rule-Matches $f $proto $port 'Allow') { return $true }
  }
  return $false
}

function App-Rule-Found() {
  if (-not $appPath) { return $false }
  foreach ($f in $rules) {
    if ($f['Dir'] -ne 'In') { continue }
    if ($f['Active'] -ne 'TRUE') { continue }
    if ($f['Action'] -ne 'Allow') { continue }
    if (-not (Profile-Applies $f)) { continue }
    $ruleApp = [string]$f['App']
    if (-not $ruleApp -or $ruleApp -eq 'System') { continue }
    $expanded = [System.Environment]::ExpandEnvironmentVariables($ruleApp).Trim()
    if ($expanded -ieq $appPath) { return $true }
  }
  return $false
}

$result = @{
  firewallEnabled  = $firewallEnabled
  portsAllowed     = ((-not $firewallEnabled) -or ((Port-Covered 6 ${PORTS.control}) -and (Port-Covered 6 ${PORTS.stream})))
  discoveryAllowed = ((-not $firewallEnabled) -or (Port-Covered 17 ${PORTS.discovery}))
  appRuleFound     = (App-Rule-Found)
  ruleCount        = $rules.Count
}
$result | ConvertTo-Json -Compress
`

/** 放行脚本：先删同名旧规则再加，保证重复点也不会出现「规则已存在」 */
const APPLY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$names = @('LanClass Control', 'LanClass Stream', 'LanClass Discovery')
foreach ($name in $names) {
  netsh advfirewall firewall delete rule name="$name" | Out-Null
}
netsh advfirewall firewall add rule name="LanClass Control" dir=in action=allow protocol=TCP localport=${PORTS.control} | Out-Null
netsh advfirewall firewall add rule name="LanClass Stream" dir=in action=allow protocol=TCP localport=${PORTS.stream} | Out-Null
netsh advfirewall firewall add rule name="LanClass Discovery" dir=in action=allow protocol=UDP localport=${PORTS.discovery} | Out-Null
`

/** 用 UTF-16LE + Base64 传给 PowerShell，避免中文路径在命令行编码上出问题 */
function encodeScript(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

async function runPowerShell(script: string, timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeScript(script)],
    {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LANCLASS_FW_APP: process.execPath },
    },
  )
  return stdout.trim()
}

/**
 * 检查 7001/7002 是否已被防火墙放行。
 *
 * 学生机连不上教师机的头号原因就是这个：Windows 防火墙默认阻止入站，
 * 而回环流量不过防火墙，所以教师机自己访问 7001 永远是通的，
 * 本机测不出问题——必须在学生机上看 `Test-NetConnection` 才知道。
 */
export async function inspectFirewall(): Promise<FirewallStatus> {
  if (process.platform !== 'win32') {
    return {
      checked: false,
      firewallEnabled: false,
      portsAllowed: true,
      discoveryAllowed: true,
      appRuleFound: false,
    }
  }
  try {
    const raw = await runPowerShell(INSPECT_SCRIPT, 20000)
    const parsed = JSON.parse(raw) as {
      firewallEnabled?: boolean
      portsAllowed?: boolean
      discoveryAllowed?: boolean
      appRuleFound?: boolean
    }
    return {
      checked: true,
      firewallEnabled: parsed.firewallEnabled === true,
      portsAllowed: parsed.portsAllowed === true,
      discoveryAllowed: parsed.discoveryAllowed === true,
      appRuleFound: parsed.appRuleFound === true,
    }
  } catch (err) {
    return {
      checked: false,
      firewallEnabled: false,
      portsAllowed: true,
      discoveryAllowed: true,
      appRuleFound: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * 弹一次 UAC，把 7001/7002/7003 一次性放行。
 *
 * 三条规则必须放在**同一个**提权进程里做，否则会连弹三个 UAC 窗口。
 */
export async function openFirewallPorts(): Promise<{ ok: boolean; status: FirewallStatus; reason?: string }> {
  const before = await inspectFirewall()
  if (!before.checked) {
    return { ok: false, status: before, reason: before.reason ?? '无法读取防火墙规则' }
  }
  if (before.portsAllowed) {
    return { ok: true, status: before }
  }

  const launch = [
    'Start-Process',
    '-FilePath powershell.exe',
    '-Verb RunAs',
    '-Wait',
    '-WindowStyle Hidden',
    `-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encodeScript(APPLY_SCRIPT)}'`,
  ].join(' ')

  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launch], {
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // 用户在 UAC 上点了「否」时 PowerShell 报的是「操作已被用户取消」
    const cancelled = /canceled|cancelled|cancell?ed|拒绝|取消|denied/i.test(message)
    return {
      ok: false,
      status: before,
      reason: cancelled ? '已取消管理员授权，端口未放行' : message,
    }
  }

  const after = await inspectFirewall()
  if (after.portsAllowed) return { ok: true, status: after }
  return {
    ok: false,
    status: after,
    reason: '命令已执行，但规则未生效（可能被第三方安全软件拦截，例如 360 的流量防火墙）',
  }
}