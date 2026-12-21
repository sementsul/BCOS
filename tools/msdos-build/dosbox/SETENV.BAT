@echo off
rem ---------------------------------------------------------------------------
rem MS-DOS 4.00 build environment (MIT licensed sources).
rem
rem Adapted from upstream v4.0/src/SETENV.BAT. Upstream points LIB and
rem INCLUDE at src\tools\lib and src\tools\inc, but the actual directories
rem in the source tree are src\lib and src\inc, so the paths are corrected
rem here.
rem
rem The source root is detected at run time: the build can be reached through
rem any drive letter, because DOSBox only guarantees that Z: maps to the
rem directory it was started in.
rem ---------------------------------------------------------------------------
set BAKROOT=
for %%D in (Z: C: D: A:) do if exist %%D\src\tools\nmake.exe set BAKROOT=%%D
if "%BAKROOT%"=="" (
  echo Could not locate the source tree on Z:, C:, D: or A:
  exit /b 1
)
set CL=
set LINK=
set MASM=
set COUNTRY=usa-ms
set LIB=%BAKROOT%\src\lib
set INIT=%BAKROOT%\src
set INCLUDE=%BAKROOT%\src\inc
set PATH=%BAKROOT%\src\tools
cd %BAKROOT%\src
echo Using BAKROOT=%BAKROOT%
