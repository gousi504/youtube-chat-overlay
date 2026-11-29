@echo off
rem ASCII only on purpose. cmd.exe misreads batch files that contain Japanese text under
rem chcp 65001 (lines get cut in the middle). All messages are in update.ps1.
setlocal
cd /d "%~dp0"
title YouTube Chat Overlay - Update
if not exist "%~dp0update.ps1" goto :nops
rem Keep this on ONE line: update.ps1 replaces this file while it runs.
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" && exit /b 0 || exit /b 1
:nops
echo update.ps1 was not found in this folder.
echo Unzip the whole package first, then run update.bat from the unzipped folder.
pause
exit /b 1
