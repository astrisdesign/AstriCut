@echo off
rem Shapeoko 5 Pro GRBL emulator for gSender, loopback only. Close this window or press Ctrl+C to stop.
title grblsim 127.0.0.1:23
cd /d "%~dp0"
"C:\Program Files\nodejs\node.exe" grblsim.js --port 23 %*
