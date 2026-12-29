@echo off
rem Opens the installed AstriCut, or the last build in this checkout.
for %%A in ("%LOCALAPPDATA%\Programs\AstriCut\AstriCut.exe" "%~dp0desktop-dist\win-unpacked\AstriCut.exe") do if exist %%A (
  start "" %%A
  exit /b 0
)
echo AstriCut is not built yet. Run build.cmd -Install
pause
exit /b 1
