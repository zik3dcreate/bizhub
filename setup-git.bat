@echo off
rem Local Git setup for this folder. It does not push anything.
cd /d "%~dp0" || goto fail
where git >nul 2>nul
if errorlevel 1 goto nogit
if exist ".git\" goto configure
git init -b main || goto fail

:configure
git config user.name "zik3dcreate" || goto fail
git config user.email "zik.3dcreate@gmail.com" || goto fail
git add -A -- . ":(exclude)setup-git.bat" || goto fail
git diff --cached --quiet
if not errorlevel 1 goto show
git commit -m "FEAT: Complete responsive business website and mock chat UI" || goto fail

:show
git branch -M main || goto fail
echo.
git log --oneline -n 5 || goto fail
git status --short
echo.
echo LOCAL SETUP COMPLETE. Nothing was pushed.
pause
exit /b 0

:nogit
echo Git is not installed. Install it from https://git-scm.com and run this again.

:fail
echo.
echo Setup did not finish. Copy the messages above and send them in the chat.
pause
exit /b 1
