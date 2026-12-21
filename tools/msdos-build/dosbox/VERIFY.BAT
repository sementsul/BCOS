@echo off
rem ---------------------------------------------------------------------------
rem Checks that the build produced the three files a bootable image needs.
rem The root is detected the same way BUILD.BAT detects it.
rem ---------------------------------------------------------------------------
set BAKROOT=
for %%D in (C: D: Z: A:) do if exist %%D\src\tools\nmake.exe set BAKROOT=%%D
set MISSING=0

if "%BAKROOT%"=="" (
  echo MISSING: could not locate the source tree.
  exit /b 1
)

if not exist %BAKROOT%\bin\IO.SYS (
  echo MISSING: IO.SYS
  set MISSING=1
)
if not exist %BAKROOT%\bin\MSDOS.SYS (
  echo MISSING: MSDOS.SYS
  set MISSING=1
)
if not exist %BAKROOT%\bin\COMMAND.COM (
  echo MISSING: COMMAND.COM
  set MISSING=1
)
if not exist %BAKROOT%\bin\BOOT.SEC (
  echo MISSING: BOOT.SEC (boot sector)
  set MISSING=1
)

if %MISSING%==0 (
  echo All required files are present.
  dir %BAKROOT%\bin
) else (
  echo Some required files are missing.
)

exit /b %MISSING%
