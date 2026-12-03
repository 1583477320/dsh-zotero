<#
.SYNOPSIS
开发期一键重载 Zotero 扩展：自动升版本号 → 测试 → 构建 → distribution 安装 → 重启 Zotero。
Reload the Zotero extension after source edits: bump version, test, build, install via the
distribution route, and restart Zotero.

.DESCRIPTION
为什么需要这个脚本（本机已验证的硬约束）：
  1. distribution 安装要求新版本号**严格大于**已装版本，否则代码不会生效；
  2. 必须先删掉 prefs.js 里的 extensions.installedDistroAddon marker 行，否则分布副本被忽略；
  3. 装完要把暂存的 distribution 目录清掉，否则下次启动会重复安装。

用法（在仓库根目录执行）：
  pwsh scripts/reload-extension.ps1                 # 自动 patch 升版并完整重载
  pwsh scripts/reload-extension.ps1 -Version 0.4.0  # 指定版本号
  pwsh scripts/reload-extension.ps1 -NoTest         # 跳过测试（快速迭代）
  pwsh scripts/reload-extension.ps1 -BuildOnly      # 只构建不安装（检查产物）

若你改的是 bridge-zotero/（host-api.ts、protocol.ts、server.ts 等），本脚本不适用：
  pnpm --filter dsh-zotero-bridge run build 之后，在对话里说一句"桥接改了，重载"，
  由 agent 调用插件管理器 set_bundle 完成宿主侧热重载（Zotero 无需重启）。

本文件使用无 BOM UTF-8（PowerShell 7 / pwsh 正确解码；若用 powershell.exe 5.1 请加 BOM）。
#>
[CmdletBinding()]
param(
  [string]$Version,
  [switch]$NoTest,
  [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

# ---- 定位仓库根 -------------------------------------------------------------
$here = $PSScriptRoot
$root = Split-Path -Parent $here
$ext = Join-Path $root 'zotero-extension'
if (-not (Test-Path (Join-Path $ext 'manifest.json'))) {
  Write-Host "错误：找不到 $ext\manifest.json — 请从本仓库的 scripts\ 目录运行。" -ForegroundColor Red
  exit 1
}
Set-Location $root

$profile = 'C:\Users\xiaozhu\AppData\Roaming\Zotero\Zotero\Profiles\1hast4oa.default'
$profileExtensionsJson = Join-Path $profile 'extensions.json'
$profilePrefs = Join-Path $profile 'prefs.js'
$markerLine = 'user_pref("extensions.installedDistroAddon.dsh-zotero@yuelei.github.io", true);'

function Get-InstalledVersion {
  if (-not (Test-Path $profileExtensionsJson)) { return $null }
  try {
    $addons = (Get-Content $profileExtensionsJson -Raw -Encoding UTF8 | ConvertFrom-Json).addons
    $addon = $addons | Where-Object { $_.id -eq 'dsh-zotero@yuelei.github.io' } | Select-Object -First 1
    # Note: `return if (...) { } else { }` is NOT valid PowerShell — it
    # silently returns $null. Use an ordinary if statement.
    if ($addon) { return [string]$addon.version }
    return $null
  } catch { return $null }
}

function Get-ManifestVersion {
  $m = Get-Content (Join-Path $ext 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  return [string]$m.version
}

# 严格大于：返回比 $floor 高的最小 patch 版本（用于自动升版）
function Get-BumpedVersion([string]$floor) {
  if ($floor -match '^(\d+)\.(\d+)\.(\d+)') {
    return '{0}.{1}.{2}' -f [int]$Matches[1], [int]$Matches[2], ([int]$Matches[3] + 1)
  }
  return '0.3.0'
}

function Set-Version([string]$newVersion) {
  foreach ($rel in @('manifest.json', 'package.json', 'test\xpi.test.mjs')) {
    $path = Join-Path $ext $rel
    $text = Get-Content $path -Raw -Encoding UTF8
    # 兼容双引号（manifest/package）与单引号（测试里的期望串）
    $text = $text -replace '"\d+\.\d+\.\d+"', ('"' + $newVersion + '"')
    $text = $text -replace "'\d+\.\d+\.\d+'", ("'" + $newVersion + "'")
    [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding $false))
  }
  Write-Host "  版本号 → $newVersion" -ForegroundColor Cyan
}

function Test-ShippedSyntax {
  $files = @(
    'bootstrap.js', 'src\protocol.js', 'src\discovery.js', 'src\bridge-client.js',
    'src\panel-client.js', 'src\tools.js', 'src\context.js', 'src\menu.js',
    'src\panel-shell.js', 'src\panel-ui.js', 'scripts\build.mjs', 'scripts\check-protocol.mjs'
  )
  $failed = @()
  foreach ($f in $files) {
    $p = Join-Path $ext $f
    if (-not (Test-Path $p)) { $failed += $f; continue }
    & node --check $p 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { $failed += $f }
  }
  return $failed
}

# ---- 1. 版本号 --------------------------------------------------------------
$installed = Get-InstalledVersion
$manifest = Get-ManifestVersion
if ($Version) {
  $target = $Version
  if ($installed -and ([version]$target -le [version]$installed)) {
    Write-Host "错误：目标版本 $target 必须严格大于已装版本 $installed（distribution 门限制）。" -ForegroundColor Red
    exit 1
  }
} elseif ($installed -and ([version]$manifest -gt [version]$installed)) {
  $target = $manifest   # 手动已升版，沿用
} else {
  $target = Get-BumpedVersion $(if ($installed) { $installed } else { $manifest })
}
Write-Host ''
Write-Host '[1/5] 版本' -ForegroundColor Yellow
Write-Host "  已装=$installed  manifest=$manifest  本次=$target"
Set-Version $target

# ---- 2. 语法 + 测试 ---------------------------------------------------------
Write-Host ''
Write-Host '[2/5] 语法检查（12 个交付 JS）' -ForegroundColor Yellow
$bad = Test-ShippedSyntax
if ($bad.Count -gt 0) {
  Write-Host "  失败：$($bad -join ', ')" -ForegroundColor Red
  exit 1
}
Write-Host '  全部通过' -ForegroundColor Green

if (-not $NoTest) {
  Write-Host ''
  Write-Host '[3/5] 测试' -ForegroundColor Yellow
  Push-Location $ext
  & node --test --test-timeout=15000 test/*.test.mjs 2>&1 | ForEach-Object {
    if ($_ -match 'ℹ (tests|pass|fail)') { Write-Host "  $_" }
  }
  $testExit = $LASTEXITCODE
  Pop-Location
  if ($testExit -ne 0) {
    Write-Host "  测试失败（exit=$testExit），已中止，未安装。" -ForegroundColor Red
    exit 1
  }
} else {
  Write-Host ''
  Write-Host '[3/5] 测试（-NoTest 跳过）' -ForegroundColor DarkYellow
}

# ---- 4. 构建 ----------------------------------------------------------------
Write-Host ''
Write-Host '[4/5] 构建 XPI' -ForegroundColor Yellow
Push-Location $ext
& node scripts/build.mjs 2>&1 | ForEach-Object { if ($_ -match 'built dist|PASS|ERROR') { Write-Host "  $_" } }
$buildExit = $LASTEXITCODE
Pop-Location
if ($buildExit -ne 0) {
  Write-Host "  构建失败（exit=$buildExit）。" -ForegroundColor Red
  exit 1
}
$xpi = Join-Path $ext 'dist\dsh-zotero.xpi'
if (-not (Test-Path $xpi)) {
  Write-Host "  构建产物不存在：$xpi" -ForegroundColor Red
  exit 1
}
Write-Host "  产物 $((Get-Item $xpi).Length) 字节" -ForegroundColor Green

if ($BuildOnly) {
  Write-Host ''
  Write-Host "完成（-BuildOnly，未安装）：$xpi" -ForegroundColor Green
  exit 0
}

# ---- 5. distribution 安装 ---------------------------------------------------
Write-Host ''
Write-Host '[5/5] 安装并重启 Zotero' -ForegroundColor Yellow

# 5a. 优雅关闭
$main = Get-Process -Name zotero -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($main) {
  Write-Host '  关闭 Zotero…'
  [void]$main.CloseMainWindow()
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline -and (Get-Process -Name zotero -ErrorAction SilentlyContinue)) {
    Start-Sleep -Milliseconds 300
  }
}
if (Get-Process -Name zotero -ErrorAction SilentlyContinue) {
  Write-Host '  Zotero 未能在 30 秒内退出，请手动关闭后重试。' -ForegroundColor Red
  exit 1
}

# 5b. 删 marker 行
$prefs = Get-Content $profilePrefs -Raw -Encoding UTF8
$prefsAfter = $prefs -replace ([regex]::Escape($markerLine) + "`r?`n"), ''
if ($prefsAfter -eq $prefs) {
  # 没匹配到（可能行尾不同），至少确保 marker 不存在
  $prefsAfter = $prefs -replace ([regex]::Escape($markerLine)), ''
}
[System.IO.File]::WriteAllText($profilePrefs, $prefsAfter, (New-Object System.Text.UTF8Encoding $false))
if ($prefsAfter.Contains($markerLine)) {
  Write-Host '  无法移除 marker 行，中止。' -ForegroundColor Red
  exit 1
}
Write-Host '  marker 已移除'

# 5c. 暂存 distribution
$distDir = 'D:\Zotero\distribution\extensions'
Remove-Item 'D:\Zotero\distribution' -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $distDir -Force | Out-Null
Copy-Item $xpi (Join-Path $distDir 'dsh-zotero@yuelei.github.io.xpi') -Force

# 5d. 启动 Zotero
Write-Host '  启动 Zotero…'
Start-Process -FilePath 'D:\Zotero\zotero.exe'
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  $w = Get-Process -Name zotero -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($w) { break }
  Start-Sleep -Milliseconds 400
}
Start-Sleep -Seconds 10

# 5e. 校验
$nowInstalled = Get-InstalledVersion
$ok = $nowInstalled -eq $target
$active = $null
try {
  $addon = (Get-Content $profileExtensionsJson -Raw -Encoding UTF8 | ConvertFrom-Json).addons |
    Where-Object { $_.id -eq 'dsh-zotero@yuelei.github.io' } | Select-Object -First 1
  $active = [bool]$addon.active
} catch { }

# 5f. 清理 distribution（无论成功与否都清，避免下次启动重复安装）
Remove-Item 'D:\Zotero\distribution' -Recurse -Force -ErrorAction SilentlyContinue

Write-Host ''
if ($ok -and $active) {
  Write-Host "完成：已装 $nowInstalled（active=$active），distribution 已清理。" -ForegroundColor Green
} else {
  Write-Host "警告：校验未通过 — 期望 $target，实际 $nowInstalled，active=$active。" -ForegroundColor Red
  Write-Host '  请检查 Zotero 是否有崩溃弹窗，或查看 Help → Debug Output Logging。' -ForegroundColor Yellow
  exit 1
}
