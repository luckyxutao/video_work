@echo off
setlocal
chcp 65001 >nul

rem ---- settings ----
if not defined PORT set "PORT=8000"
if not defined VIDEO_WORK_MAX_CONCURRENCY set "VIDEO_WORK_MAX_CONCURRENCY=4"
set "FRONTEND_PORT=5173"

set "BACKEND_DIR=%~dp0backend"
set "FRONTEND_DIR=%~dp0frontend"
set "VENV_PY=%~dp0backend\.venv\Scripts\python.exe"

pushd "%BACKEND_DIR%"

echo [restart] Stopping old backend / frontend for this project ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$root = (Get-Location).Path; $front = Join-Path (Split-Path $root -Parent) 'frontend'; Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'python.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -match 'uvicorn' -and $_.CommandLine -match 'main:app') -or ($_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($front, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -match 'vite') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 1500"

rem ---- backend dependencies ----
if not exist "%VENV_PY%" (
    echo [setup] Creating backend virtual environment ...
    where py >nul 2>nul
    if errorlevel 1 (
        python -m venv "%BACKEND_DIR%\.venv"
    ) else (
        py -3 -m venv "%BACKEND_DIR%\.venv"
    )
    if errorlevel 1 goto :failed
    "%VENV_PY%" -m pip install -r requirements.txt --disable-pip-version-check
    if errorlevel 1 goto :failed
)

"%VENV_PY%" -c "import fastapi, uvicorn, yt_dlp, zhconv, httpx, multipart" >nul 2>nul
if errorlevel 1 (
    echo [setup] Installing missing backend dependencies ...
    "%VENV_PY%" -m pip install -r requirements.txt --disable-pip-version-check
    if errorlevel 1 goto :failed
)

rem ---- frontend dependencies ----
where npm >nul 2>nul
if errorlevel 1 (
    echo [error] npm was not found. Install Node.js first.
    goto :failed
)
if not exist "%FRONTEND_DIR%\node_modules" (
    echo [setup] Installing frontend dependencies ...
    pushd "%FRONTEND_DIR%"
    call npm install
    if errorlevel 1 (
        popd
        goto :failed
    )
    popd
)

rem ---- make sure ports are free ----
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 (
    echo [error] Backend port %PORT% is used by another program.
    echo         Stop it, or set PORT to another value.
    goto :failed
)
netstat -ano | findstr ":%FRONTEND_PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 (
    echo [error] Frontend port %FRONTEND_PORT% is used by another program.
    echo         Stop it first.
    goto :failed
)

set "VIDEO_WORK_API_PORT=%PORT%"

echo [start] Backend  : http://127.0.0.1:%PORT%  (max concurrency %VIDEO_WORK_MAX_CONCURRENCY%)
echo [start] Frontend : http://localhost:%FRONTEND_PORT%
echo         Close each tab to stop that service.
where wt >nul 2>nul
if errorlevel 1 (
    start "Video Work Backend" /d "%BACKEND_DIR%" "%VENV_PY%" -m uvicorn main:app --port %PORT%
    start "Video Work Frontend" /d "%FRONTEND_DIR%" cmd /c "npm run dev"
) else (
    wt new-tab --title "Video Work Backend" -d "%BACKEND_DIR%" "%VENV_PY%" -m uvicorn main:app --port %PORT% ; new-tab --title "Video Work Frontend" -d "%FRONTEND_DIR%" cmd /c "npm run dev"
)

rem ---- open browser once the frontend responds ----
start "" /b powershell -NoProfile -Command "$url = 'http://localhost:%FRONTEND_PORT%'; for ($i = 0; $i -lt 60; $i++) { try { $null = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 1; break } catch { Start-Sleep -Milliseconds 500 } }; Start-Process $url"

popd
exit /b 0

:failed
popd
echo.
echo [error] Startup aborted.
pause
exit /b 1
