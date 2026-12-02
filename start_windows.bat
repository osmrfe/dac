@echo off
setlocal
cd /d "%~dp0"
title Market Desk V8 - indito

where py >nul 2>nul
if not errorlevel 1 (
    py -3 launch.py
    goto finish
)

where python >nul 2>nul
if not errorlevel 1 (
    python launch.py
    goto finish
)

echo HIBA: Nem talalhato Python 3.
echo Telepitsd a Python 3.10 vagy ujabb verziot innen: https://www.python.org/downloads/
echo A telepitesnel jelold be az Add Python to PATH opciot.

:finish
if errorlevel 1 (
    echo.
    echo A Market Desk nem indult el. Olvasd el a fenti hiba uzenetet.
    pause
)
endlocal
