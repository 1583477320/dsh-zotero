<#
.SYNOPSIS
dsh-zotero 一键安装（Windows）：构建并注册 Zotero 桥接 bundle。
dsh-zotero one-command install (Windows): builds and registers the Zotero bridge bundle.

.DESCRIPTION
本脚本是分发/回退用的便携安装器。若你正在使用 DeepSeek Harness，推荐改用插件管理器的
install_bundle 安装；本脚本执行的是手动 junction 回退路径。
This is a portable installer for distribution/fallback use. If you are using DeepSeek
Harness, the plugin manager's install_bundle is recommended; this script performs the
manual junction fallback path.

本文件故意使用带 BOM 的 UTF-8：Windows PowerShell 5.1 会把无 BOM 的脚本按系统 ANSI
代码页解码，导致中文变成乱码。
This file is intentionally UTF-8 with BOM: Windows PowerShell 5.1 decodes a BOM-less
script with the machine's ANSI codepage and turns Chinese into mojibake.
#>
$ErrorActionPreference = 'Stop'
# Invoke-WebRequest 等命令在 PowerShell 5.1 中绘制进度条时会慢一个数量级。
$ProgressPreference = 'SilentlyContinue'

# Windows PowerShell 使用控制台代码页；在非中文系统上会把中文消息变成问号。
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

function Write-Step {
  param([int]$Number, [string]$Zh, [string]$En)
  Write-Host ''
  Write-Host ("[{0}/3] {1}" -f $Number, $Zh)
  Write-Host ("      {0}" -f $En)
}

function Write-Pair {
  param([string]$Zh, [string]$En)
  Write-Host $Zh
  Write-Host ("   {0}" -f $En)
}

function Stop-Install {
  param([string]$Zh, [string]$En)
  Write-Host ''
  [Console]::Error.WriteLine("错误：$Zh")
  [Console]::Error.WriteLine("Error: $En")
  exit 1
}

function Test-Workspace {
  param([string]$Candidate)

  if (-not $Candidate) { return $false }
  foreach ($relative in @(
      'package.json',
      'pnpm-workspace.yaml',
      'bridge-zotero\package.json',
      'zotero-extension\package.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Candidate $relative) -PathType Leaf)) { return $false }
  }
  return $true
}

function Test-Command {
  param([string]$Name)
  return [bool](Get-Command -Name $Name -ErrorAction SilentlyContinue)
}

function Invoke-Quiet {
  <# Run a build/registration command and surface its output only when it fails. #>
  param(
    [Parameter(Mandatory = $true)][string]$WorkingDirectory,
    [Parameter(Mandatory = $true)][string]$Command,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [Parameter(Mandatory = $true)][string]$FailZh,
    [Parameter(Mandatory = $true)][string]$FailEn
  )

  Push-Location -LiteralPath $WorkingDirectory
  # PowerShell 7.3+ turns a native command's stderr into a terminating error while
  # $ErrorActionPreference is Stop; a non-zero exit code is the signal we actually want.
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $code = $null
  try {
    $output = & $Command @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousPreference
    Pop-Location
  }
  if ($code -ne 0) {
    foreach ($line in @($output)) { Write-Host $line }
    Stop-Install $FailZh $FailEn
  }
}

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  Stop-Install "install.ps1 仅用于 Windows。" "install.ps1 is for Windows only."
}

$Root = if ($PSScriptRoot) {
  (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
} else {
  $null
}
if (-not (Test-Workspace $Root)) {
  Stop-Install `
    "无法从脚本位置定位完整的 dsh-zotero 工作区；请在工作区的 scripts\install.ps1 中运行。" `
    "Could not locate a complete dsh-zotero workspace from the script location; run scripts\install.ps1 inside the workspace."
}

if (-not (Test-Command 'pnpm')) {
  Stop-Install "未找到 pnpm；请先启用 Corepack 或安装 pnpm。" "pnpm was not found; enable Corepack or install pnpm first."
}
if (-not (Test-Command 'node')) {
  Stop-Install "未找到 Node.js；请先安装受支持的 Node.js 版本。" "Node.js was not found; install a supported Node.js version first."
}

$NodeVersion = & node -p 'process.versions.node'
if ($LASTEXITCODE -ne 0) { Stop-Install "无法读取 Node.js 版本。" "Failed to read the Node.js version." }
if ([version]$NodeVersion -lt [version]'24.9.0') {
  Stop-Install "需要 Node.js 24.9.0 或更新版本。" "Node.js 24.9.0 or newer is required."
}

$BridgeDir = Join-Path $Root 'bridge-zotero'
$ZoteroExtDir = Join-Path $Root 'zotero-extension'
$DshHomeDir = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$ProfileName = if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { 'desktop' }
$ProfileDir = Join-Path (Join-Path $DshHomeDir 'profiles') $ProfileName
$ProfileManifest = Join-Path $ProfileDir 'package.json'

Write-Step 1 "构建 Zotero 桥接 bundle" "Build the Zotero bridge bundle"
Invoke-Quiet -WorkingDirectory $Root -Command 'pnpm' -Arguments @('install', '--frozen-lockfile') `
  -FailZh "依赖安装失败。" -FailEn "Dependency installation failed."
Invoke-Quiet -WorkingDirectory $Root -Command 'pnpm' -Arguments @('--filter', 'dsh-zotero-bridge', 'run', 'build') `
  -FailZh "桥接 bundle 构建失败。" -FailEn "The bridge bundle build failed."

Write-Step 2 "注册到本机 profile（手动 junction 回退）" "Register with the local profile (manual junction fallback)"
Write-Pair `
  "若你正在使用 DeepSeek Harness，推荐改用插件管理器的 install_bundle 安装；本脚本执行的是手动 junction 回退路径。" `
  "If you are using DeepSeek Harness, the plugin manager's install_bundle is recommended; this script performs the manual junction fallback path."

if (-not (Test-Path -LiteralPath $ProfileManifest -PathType Leaf)) {
  Stop-Install `
    "未找到 profile 清单 $ProfileManifest；请先初始化该 profile（例如运行 dsh plugin --profile $ProfileName install），然后重试。" `
    "Profile manifest $ProfileManifest was not found; initialize that profile first (for example, run dsh plugin --profile $ProfileName install), then retry."
}

# 用 profile 内的相对 junction，避免把含空格的绝对 Windows 路径写进 link: 规格。
$ProfileSourceLink = Join-Path $ProfileDir '.dsh-zotero-source'
$DesiredTarget = (Resolve-Path -LiteralPath $BridgeDir).ProviderPath
$ExistingLink = Get-Item -LiteralPath $ProfileSourceLink -Force -ErrorAction SilentlyContinue
if ($ExistingLink) {
  if (-not ($ExistingLink.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    Stop-Install `
      "$ProfileSourceLink 已存在且不是目录联接；请移动该路径后重试。" `
      "$ProfileSourceLink already exists and is not a directory junction; move it and retry."
  }
  $ExistingTargetRaw = if ($ExistingLink.Target) { @($ExistingLink.Target)[0] } else { '' }
  $ExistingTarget = if ($ExistingTargetRaw) {
    [System.IO.Path]::GetFullPath([string]$ExistingTargetRaw)
  } else {
    ''
  }
  if ($ExistingTarget -ne $DesiredTarget) {
    Remove-Item -LiteralPath $ProfileSourceLink -Force
    New-Item -ItemType Junction -Path $ProfileSourceLink -Target $DesiredTarget | Out-Null
  }
} else {
  New-Item -ItemType Junction -Path $ProfileSourceLink -Target $DesiredTarget | Out-Null
}

Invoke-Quiet -WorkingDirectory $ProfileDir -Command 'pnpm' `
  -Arguments @('add', '-w', 'link:./.dsh-zotero-source') `
  -FailZh "注册桥接 bundle 失败。" -FailEn "Registering the bridge bundle failed."

# 直接 pnpm 注册会绕过 dsh 的 bundle 清单更新；这里只补 dsh.profile.bundles。
$ProfileData = Get-Content -LiteralPath $ProfileManifest -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $ProfileData.dsh) {
  $ProfileData | Add-Member -NotePropertyName 'dsh' -NotePropertyValue ([pscustomobject]@{})
}
if (-not $ProfileData.dsh.profile) {
  $ProfileData.dsh | Add-Member -NotePropertyName 'profile' -NotePropertyValue ([pscustomobject]@{})
}
if ($null -eq $ProfileData.dsh.profile.bundles) {
  $ProfileData.dsh.profile | Add-Member -NotePropertyName 'bundles' -NotePropertyValue @()
}

$Bundles = @($ProfileData.dsh.profile.bundles)
if ($Bundles -notcontains 'dsh-zotero-bridge') {
  $Bundles += 'dsh-zotero-bridge'
  $ProfileData.dsh.profile.bundles = $Bundles
  $ProfileJson = ($ProfileData | ConvertTo-Json -Depth 50) + "`n"
  # 无 BOM，与 profile 现有 package.json 风格一致。
  [System.IO.File]::WriteAllText(
    $ProfileManifest,
    $ProfileJson,
    (New-Object System.Text.UTF8Encoding $false))
  Write-Pair "已将 dsh-zotero-bridge 追加到 dsh.profile.bundles。" "Added dsh-zotero-bridge to dsh.profile.bundles."
} else {
  Write-Pair "dsh.profile.bundles 中已存在 dsh-zotero-bridge，无需修改。" "dsh-zotero-bridge is already in dsh.profile.bundles; no change needed."
}

Write-Step 3 "完成并查看下一步" "Finish and review next steps"
$XpiPath = Join-Path $ZoteroExtDir 'dist\dsh-zotero.xpi'
Write-Pair "下一步：重启 DeepSeek Harness，使 profile 变更生效。" "Next: restart DeepSeek Harness so the profile change takes effect."
if (Test-Path -LiteralPath $XpiPath -PathType Leaf) {
  Write-Pair "然后在 Zotero 中安装已构建的扩展：$XpiPath" "Then install the built extension in Zotero: $XpiPath"
} else {
  Write-Pair "然后在 Zotero 中安装扩展：$XpiPath" "Then install the extension in Zotero: $XpiPath"
  Write-Pair "注意：该 XPI 由后续任务构建，当前可能尚不存在。" "Note: that XPI is built by a later task and may not exist yet."
}
Write-Pair "本脚本不会重启 DSH 或 Zotero，也不会安装 XPI。" "This script does not restart DSH or Zotero and does not install the XPI."
Write-Host ''
Write-Pair "安装完成。" "Installation finished."
