# Starts the full local stack on this machine (idempotent - skips what's up):
#   1. Redis (portable, vendor/redis)     - port 6379
#   2. MoneyPrinterTurbo API (python)     - port 8080
#   3. BullMQ upload worker               - processes the video-upload queue
#   4. Local API server (port 3001)       - POST /api/enqueue, GET /api/status
#   5. Publishing UI (port 3002)          - http://127.0.0.1:3002
#   6. Autopilot daemon                   - 5 Groq Reels/day, auto-scheduled
#   7. Quran autopilot daemon             - 3 Urdu text posts/day (Fussilat 41:19-25)
#
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\startLocal.ps1
# WebUI:  powershell -ExecutionPolicy Bypass -File scripts\startWebui.ps1

$root = Split-Path -Parent $PSScriptRoot

$env:MPT_API_URL       = "http://localhost:8080"
$env:MPT_TASKS_DIR     = "$root\vendor\MoneyPrinterTurbo\storage\tasks"
$env:REDIS_URL         = "redis://127.0.0.1:6379"
$env:UPLOAD_QUEUE_NAME = "video-upload"
$env:PATH              = "$root\vendor\ffmpeg\bin;$env:PATH"
$env:IMAGEIO_FFMPEG_EXE = "$root\vendor\ffmpeg\bin\ffmpeg.exe"

Set-Location $root

# --- 1. Redis ---
$redisRunning = & "$root\vendor\redis\redis-cli.exe" -p 6379 ping 2>$null
if ("$redisRunning".Trim() -eq "PONG") {
    Write-Host "[startLocal] Redis already running on 6379"
} else {
    Start-Process -FilePath "$root\vendor\redis\redis-server.exe" `
        -ArgumentList "--port", "6379", "--dir", "`"$root\vendor\redis-data`"" `
        -WindowStyle Minimized
    Start-Sleep -Seconds 1
    Write-Host "[startLocal] Redis started on 6379"
}

# --- 2. MoneyPrinterTurbo API ---
$mptRunning = $false
try {
    Invoke-WebRequest -Uri "http://localhost:8080/api/v1/tasks?page_size=1" -UseBasicParsing -TimeoutSec 3 | Out-Null
    $mptRunning = $true
} catch { }
if ($mptRunning) {
    Write-Host "[startLocal] MoneyPrinterTurbo already running on 8080"
} else {
    Start-Process -FilePath "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe" `
        -ArgumentList "main.py" `
        -WorkingDirectory "$root\vendor\MoneyPrinterTurbo" -WindowStyle Minimized
    Write-Host "[startLocal] MoneyPrinterTurbo starting on 8080 (cold start ~60s)"
}

# --- 3. Worker ---
$workerRunning = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'scripts[/\\]worker\.js' }
if ($workerRunning) {
    Write-Host "[startLocal] Worker already running (pid $($workerRunning.ProcessId -join ', '))"
} else {
    Start-Process -FilePath "node" -ArgumentList "scripts\worker.js" `
        -WorkingDirectory $root -WindowStyle Minimized
    Write-Host "[startLocal] Worker started"
}

# --- 4. Local API ---
$apiRunning = $false
try {
    Invoke-WebRequest -Uri "http://127.0.0.1:3001/healthz" -UseBasicParsing -TimeoutSec 3 | Out-Null
    $apiRunning = $true
} catch { }
if ($apiRunning) {
    Write-Host "[startLocal] API already running on 3001"
} else {
    Start-Process -FilePath "node" -ArgumentList "scripts\api.js" `
        -WorkingDirectory $root -WindowStyle Minimized
    Write-Host "[startLocal] API listening on http://127.0.0.1:3001"
}

# --- 5. Publishing UI ---
$uiRunning = $false
try {
    Invoke-WebRequest -Uri "http://127.0.0.1:3002/healthz" -UseBasicParsing -TimeoutSec 3 | Out-Null
    $uiRunning = $true
} catch { }
if ($uiRunning) {
    Write-Host "[startLocal] Publishing UI already running on 3002"
} else {
    Start-Process -FilePath "node" -ArgumentList "scripts\publishUi.js" `
        -WorkingDirectory $root -WindowStyle Minimized
    Write-Host "[startLocal] Publishing UI on http://127.0.0.1:3002"
}

# --- 6. Autopilot daemon ---
$autopilotRunning = @(Get-CimInstance Win32_Process -Filter "name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*scripts\autopilot.js*' }).Count -gt 0
if ($autopilotRunning) {
    Write-Host "[startLocal] Autopilot daemon already running"
} else {
    Start-Process -FilePath "node" -ArgumentList "scripts\autopilot.js" `
        -WorkingDirectory $root -WindowStyle Minimized
    Write-Host "[startLocal] Autopilot daemon started (5 Reels/day)"
}

# --- 7. Quran Tafheem text autopilot ---
$quranRunning = @(Get-CimInstance Win32_Process -Filter "name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*scripts\quranAutopilot.js*' }).Count -gt 0
if ($quranRunning) {
    Write-Host "[startLocal] Quran autopilot already running"
} else {
    Start-Process -FilePath "node" -ArgumentList "scripts\quranAutopilot.js" `
        -WorkingDirectory $root -WindowStyle Minimized
    Write-Host "[startLocal] Quran autopilot started (3 Urdu posts/day)"
}

Write-Host ""
Write-Host "[startLocal] Publishing UI: http://127.0.0.1:3002"
Write-Host ""
Write-Host "[startLocal] Enqueue a render+publish job (page id/token default to .env):"
Write-Host '  Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3001/api/enqueue -ContentType "application/json" -Body (ConvertTo-Json @{ topic="Deep sea creatures"; postType="reel" })'
