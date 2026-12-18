@echo off
chcp 65001 >nul
title Bookdeliver - Upload to GitHub
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0upload-to-github.ps1"
echo.
pause
