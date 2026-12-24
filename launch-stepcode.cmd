@echo off
setlocal
if not defined STEPCODE_INSTALL_DIR set "STEPCODE_INSTALL_DIR=%LOCALAPPDATA%\Programs\StepCode"
set "STEPCODE_WEB_PUBLIC_DIR=%USERPROFILE%\.stepcode\ui-mod\public"
set "STEPCODE_UI_MOD=open-browser"
start "" "%STEPCODE_INSTALL_DIR%\StepCode.exe" %*
