# Starts the MoneyPrinterTurbo Streamlit WebUI (http://127.0.0.1:8501).
# Note: the WebUI is a second full Python process (~600-800 MB) beside the API
# server. On an 8 GB machine, close memory-heavy apps (browser tabs, etc.)
# before starting it, or it may fail to boot ("Thread failed to start").
#
# Usage: powershell -ExecutionPolicy Bypass -File scripts\startWebui.ps1

$root = Split-Path -Parent $PSScriptRoot
$env:PATH = "$root\vendor\ffmpeg\bin;$env:PATH"
# MoviePy resolves ffmpeg through imageio-ffmpeg, which rejects its own bundled
# Windows binary on this machine and only falls back to a system ffmpeg on PATH.
# Point it at the vendored build explicitly so imports never fail.
$env:IMAGEIO_FFMPEG_EXE = "$root\vendor\ffmpeg\bin\ffmpeg.exe"

Write-Host "[startWebui] launching WebUI on http://127.0.0.1:8501 ..."
& "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe" -m streamlit run `
    "$root\vendor\MoneyPrinterTurbo\webui\Main.py" `
    --server.address=127.0.0.1 --server.port=8501 `
    --browser.gatherUsageStats=False --server.showEmailPrompt=False `
    --logger.hideWelcomeMessage=True
