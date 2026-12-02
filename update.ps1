# YouTube Chat Overlay - updater (started by update.bat)
# Downloads the latest release zip and copies it over this folder.
# Kept: config.json (settings), viewers*.json (viewer ledger).
#
# This file must stay UTF-8 *with BOM*: Windows PowerShell 5.1 reads it as Shift-JIS otherwise.
# The Japanese messages live here and not in update.bat on purpose: cmd.exe misreads batch files
# that contain multi-byte text under "chcp 65001" (lines get cut in the middle and run as commands).

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "https://github.com/gousi504/youtube-chat-overlay/releases/latest/download/youtube-chat-overlay.zip"
$port = 3456
# for testing the updater itself against a local zip / another port
if ($env:YCO_UPDATE_URL) { $url = $env:YCO_UPDATE_URL }
if ($env:YCO_UPDATE_PORT) { $port = [int]$env:YCO_UPDATE_PORT }
$work = Join-Path $env:TEMP ("yco-update-" + [Guid]::NewGuid().ToString("N").Substring(0, 12))
$src = Join-Path $work "youtube-chat-overlay"

# update-log.txt (next to update.bat): what each step did, so that a failed update on someone
# else's PC can be diagnosed from one file. Never holds settings or viewer data.
$log = Join-Path $here "update-log.txt"
try { if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 300KB) { Remove-Item -LiteralPath $log -Force } } catch {}
# Logging must never be the reason an update fails.
function Write-Log($msg) {
  # The file gets sent to someone else: hide the Windows user name that sits inside folder paths.
  $msg = [regex]::Replace("$msg", '(?i)([\\/]Users[\\/])[^\\/\r\n]+', '$1***')
  try { Add-Content -LiteralPath $log -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg) -Encoding UTF8 } catch {}
}
function Show-LogHint {
  Write-Host ""
  Write-Host " くわしい記録: $log"
  Write-Host " 解決しないときは、このファイル（update-log.txt）を送ってください。"
}
# Runs curl / tar and puts what they said (their error text included) in the log.
# Exit code is left in $script:code (-1: the program could not be started at all).
function Invoke-Logged([string]$exe, [string[]]$params) {
  $ErrorActionPreference = "Continue" # PowerShell 5.1 turns stderr lines into errors under "Stop"
  $script:code = -1
  $all = @()
  try {
    # Let the program finish before looking at its output: cutting the pipeline short
    # (Select-Object -First) kills it midway and loses the real exit code.
    $all = & $exe @params 2>&1
    $script:code = $LASTEXITCODE
  } catch {
    $all = @("could not run: " + $_.Exception.Message)
  }
  Write-Log ("  $exe -> exit " + $script:code)
  Write-LogLines $all
}
function Write-LogLines($lines) {
  $keep = @($lines | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
  if (-not $keep.Count) { return }
  $text = ($keep | Select-Object -First 40) -join "`r`n      "
  if ($keep.Count -gt 40) { $text += "`r`n      ... (" + ($keep.Count - 40) + " more lines)" }
  Write-Log ("      " + $text)
}

function Wait-Enter($msg) { Write-Host ""; [void](Read-Host $msg) }
function Read-Version($dir) {
  $f = Join-Path $dir "version.txt"
  if (Test-Path -LiteralPath $f) { return ((Get-Content -LiteralPath $f -TotalCount 1) + "").Trim() }
  return ""
}
function Test-Running {
  # true while the tool (its local server) is still up
  $c = New-Object Net.Sockets.TcpClient
  try {
    $r = $c.BeginConnect("127.0.0.1", $port, $null, $null)
    $ok = $r.AsyncWaitHandle.WaitOne(700) -and $c.Connected
    return [bool]$ok
  } catch { return $false } finally { $c.Close() }
}
# robocopy: exit code 8 or more means something could not be copied
function Copy-Tree([string[]]$opts) {
  # with these switches robocopy only prints the files it could not copy, and why
  # (robocopy must run to the end before its output is trimmed: see Invoke-Logged)
  $all = & robocopy.exe @opts /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
  $rc = $LASTEXITCODE
  Write-Log ("  robocopy -> " + $opts[1] + " : exit " + $rc)
  Write-LogLines $all
  # 8 or more: something was not copied. Below 0 / no code at all: robocopy did not run properly.
  if ($null -eq $rc -or $rc -ge 8 -or $rc -lt 0) { throw "copy" }
}
function Stop-WithError($step, $lines) {
  Write-Log "FAILED: $step"
  Write-Host ""
  Write-Host " 更新に失敗しました。（$step）" -ForegroundColor Red
  foreach ($l in $lines) { Write-Host "  ・$l" }
  Write-Host ""
  Write-Host " 確認してから、もう一度 update.bat を実行してください。"
  Show-LogHint
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
  Wait-Enter "Enter キーで閉じます"
  exit 1
}
# Anything not foreseen above: say so and keep the window open (it used to just vanish).
trap {
  Write-Log ("UNEXPECTED ERROR: " + $_.Exception.Message)
  Write-Log ("  " + ($_.InvocationInfo.PositionMessage -replace "\r?\n", " | "))
  Write-Host ""
  Write-Host " 更新の途中で、想定外のエラーが起きました。" -ForegroundColor Red
  Write-Host "  $($_.Exception.Message)"
  Show-LogHint
  Write-Host ""
  try { [void](Read-Host "Enter キーで閉じます") } catch {}
  exit 1
}

Write-Log "===== update start ====="
Write-Log "folder: $here"
Write-Log ("windows: " + [Environment]::OSVersion.Version + " / powershell: " + $PSVersionTable.PSVersion)
Write-Log "from: $url"

Write-Host "============================================"
Write-Host "  YouTube Chat Overlay を最新版に更新します"
Write-Host "============================================"
Write-Host ""

if (Test-Path -LiteralPath (Join-Path $here ".git")) {
  Write-Log "stopped: development folder (.git found)"
  Write-Host " このフォルダは開発用のため、更新を中止しました。"
  Wait-Enter "Enter キーで閉じます"
  exit 1
}

$before = Read-Version $here
Write-Log "installed version: $before"
Write-Host " 今のバージョン: $(if ($before) { $before } else { '不明' })"
Write-Host ""
Write-Host " 先に、起動中の黒い窓（start.bat）を閉じてください。"
Write-Host " 今の設定（config.json）と視聴者の記録（viewers.json）はそのまま残ります。"
Wait-Enter "Enter キーを押すと更新を始めます"

# Updating under a running tool looks like it worked, but the old program keeps running.
while (Test-Running) {
  Write-Log "the tool is still running (port $port answers)"
  Write-Host ""
  Write-Host " ツールがまだ動いています。" -ForegroundColor Yellow
  Write-Host " 黒い窓（start.bat）をすべて閉じてください。"
  Wait-Enter "閉じたら Enter キーを押してください"
  Start-Sleep -Milliseconds 500
}

$net = @("インターネットにつながっているか", "セキュリティソフトがダウンロードを止めていないか")
try { New-Item -ItemType Directory -Path $work -Force | Out-Null } catch {
  Write-Log ("  work folder $work : " + $_.Exception.Message)
  Stop-WithError "作業用フォルダを作れない" @("PC の空き容量があるか")
}

Write-Host ""
Write-Host "[1/3] ダウンロード中..."
Write-Log "[1/3] download"
$zip = Join-Path $work "latest.zip"
Invoke-Logged "curl.exe" @("-L", "--fail", "--silent", "--show-error", "-o", $zip, "-w", "http=%{http_code} bytes=%{size_download}", $url)
if ($script:code -ne 0 -or -not (Test-Path -LiteralPath $zip)) { Stop-WithError "ダウンロードできない" $net }

Write-Host "[2/3] 展開中..."
Write-Log "[2/3] unpack"
Invoke-Logged "tar.exe" @("-xf", $zip, "-C", $work)
if ($script:code -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $src "server.js"))) { Stop-WithError "ダウンロードしたファイルを開けない" $net }
$after = Read-Version $src
Write-Log "downloaded version: $after"

Write-Host "[3/3] 上書き中..."
Write-Log "[3/3] copy"
try {
  # update.bat is left for last: it is the batch file that is running right now
  Copy-Tree @($src, $here, "/E", "/XF", "update.bat", "config.json", "viewers*.json", "/XD", "node_modules", "public", "runtime")
  foreach ($d in "node_modules", "public", "runtime") { Copy-Tree @((Join-Path $src $d), (Join-Path $here $d), "/MIR") }
} catch {
  Stop-WithError "ファイルを上書きできない" @("start.bat の黒い窓をすべて閉じたか", "このフォルダのファイルを他のソフトで開いていないか")
}
try { Copy-Item -LiteralPath (Join-Path $src "update.bat") -Destination (Join-Path $here "update.bat") -Force } catch { Write-Log ("  update.bat not replaced: " + $_.Exception.Message) }
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue

# Check the result instead of assuming it: the folder must now hold the downloaded version.
$now = Read-Version $here
if (-not $now -or $now -ne $after) {
  Stop-WithError "上書き後のバージョンが合わない（今: $now ／ 最新: $after）" @("start.bat の黒い窓をすべて閉じたか")
}
Write-Log "done: $before -> $now"

Write-Host ""
if ($before -and $before -eq $now) {
  Write-Host " すでに最新版でした（$now）。ファイルは入れ直しました。" -ForegroundColor Green
} else {
  Write-Host " 更新が完了しました: $(if ($before) { $before } else { '不明' }) → $now" -ForegroundColor Green
}
Write-Host ""
Write-Host " start.bat をダブルクリックして起動してください。"
Write-Host " OBS のコメント表示は、ブラウザソースのプロパティにある"
Write-Host " 「現在のページを再読み込み」を押すと新しい表示になります。"
Wait-Enter "Enter キーで閉じます"
exit 0
