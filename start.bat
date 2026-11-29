@echo off
rem ASCII only on purpose (see update.bat). Messages are printed by server.js.
chcp 65001 >nul
cd /d "%~dp0"
title YouTube Chat Overlay
set "NODE=node"
if exist "%~dp0runtime\node.exe" set "NODE=%~dp0runtime\node.exe"
if not exist "%~dp0node_modules" call npm install --omit=dev
start "" http://localhost:3456/
"%NODE%" server.js
pause
