# The WSL variant: Polymux runs unchanged inside a WSL distro, and a Windows app shows it. Run from the
# repo root on Windows with a WSL 2 distro set up (the workflow does that). Checks what that app depends on:
# real tmux passes mux-check in there, Windows reaches the server on localhost, and whether sessions
# outlive the app's own wsl.exe process.
param([string]$Distro = 'Ubuntu-24.04', [int]$Port = 8799)
$failed = 0
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Check($name, $ok, $detail = '') { if ($ok) { "PASS  $name" } else { $script:failed++; "FAIL  $name  ->  $detail" } }
# -e, not --: that one runs the command through a second shell. tmux needs a UTF-8 locale, which a fresh distro may lack.
function Sh($cmd) { (wsl.exe -d $Distro -e bash -lc "export LANG=C.UTF-8; $cmd" 2>&1 | Out-String).Trim() }
function Get-Code($path) { try { (Invoke-WebRequest "http://localhost:$Port$path" -TimeoutSec 5 -UseBasicParsing).StatusCode } catch { "$($_.Exception.Message)" } }
function Until($f, $secs) { $end = (Get-Date).AddSeconds($secs); do { $v = & $f; if ($v) { return $v }; Start-Sleep 1 } while ((Get-Date) -lt $end); $null }

"info  $(Sh 'uname -r; . /etc/os-release; echo $PRETTY_NAME; tmux -V; node -v' | ForEach-Object { $_ -replace '\r?\n', ', ' })"
$mux = Sh 'cd ~/polymux && node scripts/mux-check.mjs'
Check 'mux-check passes inside WSL' ($mux -match 'all passed') (($mux -split "`n" | Select-String '^FAIL|failed') -join '; ')

# The app holds one wsl.exe open with the server as its child. A throwaway password: it only lives in this run.
$run = "cd ~/polymux && exec env LANG=C.UTF-8 PORT=$Port POLYMUX_BIND=127.0.0.1 POLYMUX_PASSWORD=wslcheck POLYMUX_SECRET=wslcheckwslcheckwslcheckwslcheck POLYMUX_TMUX_SOCKET=wslcheck POLYMUX_RESTORE=off POLYMUX_PUBLIK=off POLYMUX_UPDATE_CHECK=off POLYMUX_LAUNCH=bash node src/server.js"
$app = Start-Process wsl.exe -ArgumentList "-d $Distro -e bash -lc `"$run`"" -PassThru -WindowStyle Hidden -RedirectStandardOutput "$env:TEMP\wsl-out.txt" -RedirectStandardError "$env:TEMP\wsl-err.txt"
$up = Until { (Get-Code '/healthz') -eq 200 } 40
Check 'Windows reaches the server on localhost' $up "$(Get-Code '/healthz') | $(Get-Content "$env:TEMP\wsl-err.txt", "$env:TEMP\wsl-out.txt" -ErrorAction SilentlyContinue | Select-Object -Last 8)"
Check 'and gets the page' ((Get-Code '/') -eq 200) (Get-Code '/')

Sh 'tmux -L wslcheck new-session -d -s ccdeck-keep sleep 3600; tmux -L wslcheck set-option -s exit-empty off' | Out-Null
$boot = Sh 'cat /proc/sys/kernel/random/boot_id'
Stop-Process -Id $app.Id -Force
Check 'closing the app stops its server' (Until { (Get-Code '/healthz') -ne 200 } 20) 'still answering'
Start-Sleep 150 # WSL shuts an idle distro down after about 15 s, and its VM after 60 s
$alive = Sh 'tmux -L wslcheck has-session -t ccdeck-keep 2>/dev/null && echo yes || echo no'
Check 'a session is still running 150 s after the app closed' ($alive -eq 'yes') "gone; WSL $(if ((Sh 'cat /proc/sys/kernel/random/boot_id') -eq $boot) { 'kept running' } else { 'itself restarted' })"

if ($failed) { "`n$failed failed"; exit 1 } else { "`nall passed" }
