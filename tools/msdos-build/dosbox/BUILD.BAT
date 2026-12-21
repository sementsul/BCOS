@echo off
rem ---------------------------------------------------------------------------
rem Builds MS-DOS 4.00 from the MIT licensed sources inside DOSBox.
rem
rem The source root is detected at run time, because the drive that reaches
rem the host directory depends on how DOSBox was started: a mounted drive
rem survives the boot, and Z: exists only in the DOSBox shell, not inside a
rem booted DOS.
rem
rem Everything is logged to the detected root, which is a real directory on
rem the host, so the build can be inspected without reading the window.
rem ---------------------------------------------------------------------------
set BAKROOT=
for %%D in (C: D: Z: A:) do if exist %%D\src\tools\nmake.exe set BAKROOT=%%D

if "%BAKROOT%"=="" (
  echo Could not locate the source tree on C:, D:, Z: or A:.
  echo C: and D: must be mounted with "mount c" / "mount d" before booting.
  pause > nul
  exit /b 1
)

set LOG=%BAKROOT%\BUILD.LOG
echo MS-DOS 4.00 build started > %LOG%
echo BAKROOT=%BAKROOT% >> %LOG%
%BAKROOT%
call %BAKROOT%\dosbox\SETENV.BAT >> %LOG% 2>&1
echo --- environment --- >> %LOG%
set >> %LOG%
dir %BAKROOT%\src\tools >> %LOG%
dir %BAKROOT%\src\lib >> %LOG%
dir %BAKROOT%\src\inc >> %LOG%
dir %BAKROOT%\src\messages >> %LOG%

echo.
echo === Building MS-DOS 4.00 ==========================================
echo --- nmake --- >> %LOG%
nmake >> %LOG% 2>&1
if errorlevel 1 goto :failed

echo.
echo === Collecting binaries ===========================================
if exist %BAKROOT%\bin md %BAKROOT%\bin
cpy %BAKROOT%\bin >> %LOG% 2>&1
if errorlevel 1 goto :failed

echo.
echo === Boot sector =================================================
echo --- boot artefacts --- >> %LOG%
dir %BAKROOT%\src\boot >> %LOG%
dir %BAKROOT%\src\inc\boot.inc >> %LOG%
if exist %BAKROOT%\src\boot\msboot.bin copy /y %BAKROOT%\src\boot\msboot.bin %BAKROOT%\bin\BOOT.SEC >> %LOG%
if exist %BAKROOT%\src\inc\boot.inc copy /y %BAKROOT%\src\inc\boot.inc %BAKROOT%\bin\BOOT.SEC >> %LOG%

echo.
echo === Result ========================================================
call %BAKROOT%\dosbox\VERIFY.BAT >> %LOG% 2>&1
echo.
echo Build finished. See BUILD.LOG in the work directory.
echo.
echo Press any key to close DOSBox.
pause > nul
exit

:failed
echo BUILD FAILED. See %LOG% >> %LOG%
echo.
echo BUILD FAILED. See BUILD.LOG in the work directory.
pause > nul
exit
