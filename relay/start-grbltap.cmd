@echo off
setlocal
if /i "%~1"=="status" goto run
echo WARNING: Opening USB can spin the spindle. Switch off the VFD first.
choice /M "VFD off and other senders disconnected"
if errorlevel 2 exit /b 1
if errorlevel 1 goto run
exit /b 1
:run
"%~dp0relay\node.exe" "%~dp0relay\launch.cjs" %1
if errorlevel 1 echo Relay failed. Check the COM port and port 23.
pause
