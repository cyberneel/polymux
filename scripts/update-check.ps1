# Installing a new version, and uninstalling, while Polymux runs: usual for an app that lives in the tray.
# Needs $env:EXE (the installed app) and the installer in setup\. The app has been used before, so it starts by itself.
$failed = 0
function Check($name, $ok, $detail = '') { if ($ok) { "PASS  $name" } else { $script:failed++; "FAIL  $name  ->  $detail" } }
function Healthy { try { (Invoke-WebRequest http://127.0.0.1:18787/healthz -TimeoutSec 3 -UseBasicParsing).StatusCode -eq 200 } catch { $false } }
function Until($f, $secs) { $end = (Get-Date).AddSeconds($secs); do { if (& $f) { return $true }; Start-Sleep 1 } while ((Get-Date) -lt $end); $false }
$dir = Split-Path $env:EXE
$node = "$dir\payload\polymux\node.exe"
$tmux = Get-Item "$env:LOCALAPPDATA\com.cyberneel.polymux\mux-*\tmux.exe" | Select-Object -First 1
function Sessions { @(& $tmux -L ccdeck list-panes -a -F '#{session_name} #{pane_pid}') -join ', ' }

Start-Process $env:EXE
Check 'it starts' (Until { Healthy } 60)
$before = Sessions
Add-Content "$dir\payload\polymux\server\package.json" 'old'
$took = Measure-Command { $script:p = Start-Process (Get-Item setup\*-setup.exe) /S -PassThru -Wait }
Check "the installer replaces a running Polymux ($([int]$took.TotalSeconds) s)" ($p.ExitCode -eq 0) "exit code $($p.ExitCode)"
Check 'with the new files' (!((Get-Content "$dir\payload\polymux\server\package.json" -Raw) -match 'old\s*$'))
Check 'node.exe is whole' ((& $node -p 1) -eq '1')
Check "sessions keep running through it ($before)" ($before -and (Sessions) -eq $before) "now $(Sessions)"

Start-Process $env:EXE
Check 'the new one starts' (Until { Healthy } 60)
$took = Measure-Command { Start-Process "$dir\uninstall.exe" /S -Wait; $script:clean = Until { !(Test-Path $dir) } 60 }
Check "uninstalling leaves nothing behind ($([int]$took.TotalSeconds) s)" $clean "$((Get-ChildItem $dir -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 5).FullName)"
if ($failed) { "`n$failed failed"; exit 1 } else { "`nall passed" }
