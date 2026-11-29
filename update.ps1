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
  & robocopy.exe @opts /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "copy" }
}
function Stop-WithError($step, $lines) {
  Write-Host ""
  Write-Host " 更新に失敗しました。（$step）" -ForegroundColor Red
  foreach ($l in $lines) { Write-Host "  ・$l" }
  Write-Host ""
  Write-Host " 確認してから、もう一度 update.bat を実行してください。"
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
  Wait-Enter "Enter キーで閉じます"
  exit 1
}

Write-Host "============================================"
Write-Host "  YouTube Chat Overlay を最新版に更新します"
Write-Host "============================================"
Write-Host ""

if (Test-Path -LiteralPath (Join-Path $here ".git")) {
  Write-Host " このフォルダは開発用のため、更新を中止しました。"
  Wait-Enter "Enter キーで閉じます"
  exit 1
}

$before = Read-Version $here
Write-Host " 今のバージョン: $(if ($before) { $before } else { '不明' })"
Write-Host ""
Write-Host " 先に、起動中の黒い窓（start.bat）を閉じてください。"
Write-Host " 今の設定（config.json）と視聴者の記録（viewers.json）はそのまま残ります。"
Wait-Enter "Enter キーを押すと更新を始めます"

# Updating under a running tool looks like it worked, but the old program keeps running.
while (Test-Running) {
  Write-Host ""
  Write-Host " ツールがまだ動いています。" -ForegroundColor Yellow
  Write-Host " 黒い窓（start.bat）をすべて閉じてください。"
  Wait-Enter "閉じたら Enter キーを押してください"
  Start-Sleep -Milliseconds 500
}

$net = @("インターネットにつながっているか", "セキュリティソフトがダウンロードを止めていないか")
try { New-Item -ItemType Directory -Path $work -Force | Out-Null } catch { Stop-WithError "作業用フォルダを作れない" @("PC の空き容量があるか") }

Write-Host ""
Write-Host "[1/3] ダウンロード中..."
$zip = Join-Path $work "latest.zip"
& curl.exe -L --fail --silent --show-error -o $zip $url
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $zip)) { Stop-WithError "ダウンロードできない" $net }

Write-Host "[2/3] 展開中..."
& tar.exe -xf $zip -C $work
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $src "server.js"))) { Stop-WithError "ダウンロードしたファイルを開けない" $net }
$after = Read-Version $src

Write-Host "[3/3] 上書き中..."
try {
  # update.bat is left for last: it is the batch file that is running right now
  Copy-Tree @($src, $here, "/E", "/XF", "update.bat", "config.json", "viewers*.json", "/XD", "node_modules", "public", "runtime")
  foreach ($d in "node_modules", "public", "runtime") { Copy-Tree @((Join-Path $src $d), (Join-Path $here $d), "/MIR") }
} catch {
  Stop-WithError "ファイルを上書きできない" @("start.bat の黒い窓をすべて閉じたか", "このフォルダのファイルを他のソフトで開いていないか")
}
try { Copy-Item -LiteralPath (Join-Path $src "update.bat") -Destination (Join-Path $here "update.bat") -Force } catch {}
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue

# Check the result instead of assuming it: the folder must now hold the downloaded version.
$now = Read-Version $here
if (-not $now -or $now -ne $after) {
  Stop-WithError "上書き後のバージョンが合わない（今: $now ／ 最新: $after）" @("start.bat の黒い窓をすべて閉じたか")
}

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
