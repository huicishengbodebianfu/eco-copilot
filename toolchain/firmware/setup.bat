@echo off
setlocal enabledelayedexpansion
title nRF5 SDK 17.1.0 + S132 + armgcc 一键环境安装
rem ================= 常量 =================
set "BASE=%USERPROFILE%\Nordic"
set "SDK_VER=17.1.0"
set "SDK_ZIP=%BASE%\nRF5_SDK_%SDK_VER%_ddde560.zip"
set "SDK_DIR=%BASE%\nRF5_SDK_%SDK_VER%"
set "TC_ZIP=%BASE%\gcc-arm-none-eabi-10.3-2021.10-win32.zip"
set "TC_DIR=%BASE%\toolchain\gcc-arm-none-eabi-10.3-2021.10"
set "PYENV=%BASE%\pyenv"
rem 密钥目录：firmware/keys/（与 spec §4 目录结构、docs/操作指南.md 验证路径一致）
set "KEYS_DIR=%~dp0..\keys"
set "LOG=%USERPROFILE%\nrf_setup.log"
set "SDK_URL=https://developer.nordicsemi.com/nRF5_SDK/nRF5_SDK_v17.x.x/nRF5_SDK_17.1.0_ddde560.zip"
set "TC_URL=https://armkeil.blob.core.windows.net/developer/Files/downloads/gnu-rm/10.3-2021.10/gcc-arm-none-eabi-10.3-2021.10-win32.zip"
set "NRFCLI_PAGE=https://www.nordicsemi.com/Products/Development-tools/nrf-command-line-tools/download"
rem ============ 免管理员模式（安装基址为用户目录，全程无 UAC） ============
rem ================= 日志 =================
if exist "%LOG%" del /q "%LOG%"
call :step "开始一键安装，日志: %LOG%"

rem ================= Step 1: make（GnuWin32） =================
if exist "%ProgramFiles(x86)%\GnuWin32\bin\make.exe" ( call :skip "make 已安装，跳过" ) else (
  call :step "Step1: winget 安装 make (GnuWin32.Make)"
  winget install --id GnuWin32.Make --silent --accept-source-agreements --accept-package-agreements
  if !errorlevel! neq 0 ( call :fail "Step1 make 安装失败" & goto :done )
)
set "PATH=%ProgramFiles(x86)%\GnuWin32\bin;%PATH%"

rem ================= Step 2: 主机 gcc（WinLibs，PC 单测用） =================
rem 主机 gcc 仅用于 make test（PC 单测，非 M0 必需）；尽力而为，失败不阻塞
where gcc >nul 2>&1
if !errorlevel! equ 0 ( call :skip "主机 gcc 已安装，跳过" ) else (
  call :step "Step2: winget 安装主机 gcc (WinLibs.MCF.UCRT)"
  winget install --id BrechtSanders.WinLibs.MCF.UCRT --silent --accept-source-agreements --accept-package-agreements
  where gcc >nul 2>&1 || for /f "delims=" %%i in ('powershell -NoProfile -Command "(Get-Command gcc -ErrorAction SilentlyContinue).Source"') do set "PATH=%%~dpi;%PATH%"
  where gcc >nul 2>&1
  if !errorlevel! neq 0 ( call :warn "Step2 主机 gcc 未安装（make test 暂不可用，可稍后安装）" )
)

rem ================= Step 3: SDK 17.1.0 =================
if exist "%SDK_DIR%\components" ( call :skip "SDK 已存在，跳过下载" ) else (
  call :step "Step3: 下载 SDK %SDK_VER% (~126MB)"
  if not exist "%SDK_ZIP%" (
    curl -L --retry 3 -o "%SDK_ZIP%" "%SDK_URL%"
    if !errorlevel! neq 0 ( call :fail "SDK 下载失败" & goto :done )
  )
  call :step "Step3b: 解压 SDK"
  mkdir "%SDK_DIR%" >nul 2>&1
  tar -xf "%SDK_ZIP%" -C "%SDK_DIR%" --strip-components 1
  if !errorlevel! neq 0 ( call :fail "SDK 解压失败" & goto :done )
)

rem ================= Step 4: GNU Arm 10.3-2021.10 =================
if exist "%TC_DIR%\bin\arm-none-eabi-gcc.exe" ( call :skip "工具链已存在，跳过下载" ) else (
  call :step "Step4: 下载工具链 10.3-2021.10 (~191MB)"
  if not exist "%TC_ZIP%" (
    curl -L --retry 3 -o "%TC_ZIP%" "%TC_URL%"
    if !errorlevel! neq 0 ( call :fail "工具链下载失败" & goto :done )
  )
  call :step "Step4b: 解压工具链"
  mkdir "%TC_DIR%" >nul 2>&1
  tar -xf "%TC_ZIP%" -C "%BASE%\toolchain"
  if !errorlevel! neq 0 ( call :fail "工具链解压失败" & goto :done )
)
"%TC_DIR%\bin\arm-none-eabi-gcc.exe" --version | findstr /i "10.3" >nul || ( call :fail "工具链版本校验失败" & goto :done )

rem ================= Step 5: Python venv + nrfutil 6.1.3 =================
if exist "%PYENV%\Scripts\nrfutil.exe" ( call :skip "nrfutil 已安装，跳过" ) else (
  call :step "Step5: 建立 venv 并安装 nrfutil 6.1.3"
  rem nrfutil 6.1.3 需 Python <=3.9；本机默认 py -3=3.14 不兼容，改用 Python 3.9
  if not exist "%LOCALAPPDATA%\Programs\Python\Python39\python.exe" (
    winget install --id Python.Python.3.9 --silent --accept-source-agreements --accept-package-agreements
  )
  "%LOCALAPPDATA%\Programs\Python\Python39\python.exe" -m venv "%PYENV%"
  if !errorlevel! neq 0 ( call :fail "Step5 venv 创建失败" & goto :done )
  "%PYENV%\Scripts\pip.exe" install --quiet nrfutil==6.1.3
  if !errorlevel! neq 0 ( call :fail "nrfutil 安装失败" & goto :done )
  rem nrfutil 6.1.3 与 protobuf>=4 不兼容（Descriptors cannot be created directly）
  "%PYENV%\Scripts\pip.exe" install --quiet "protobuf==3.20.3"
  if !errorlevel! neq 0 ( call :fail "protobuf 版本钉扎失败" & goto :done )
)

rem ================= Step 6: nRF Command Line Tools =================
if exist "%ProgramFiles%\Nordic Semiconductor\nrf-command-line-tools\bin\nrfjprog.exe" ( call :skip "nrfjprog 已安装，跳过" ) else (
  call :step "Step6: nRF Command Line Tools（需联网下载官方安装包）"
  echo [INFO] 请从 %NRFCLI_PAGE% 下载最新版安装包（本脚本无法自动定位其直链时）...
  if exist "%BASE%\nrf-command-line-tools-setup.exe" (
    "%BASE%\nrf-command-line-tools-setup.exe" /S
    if !errorlevel! neq 0 ( call :warn "静默安装失败，请手动双击 %BASE%\nrf-command-line-tools-setup.exe" )
  ) else (
    call :warn "未找到安装包：请手动下载 %NRFCLI_PAGE% 后放置到 %BASE%\nrf-command-line-tools-setup.exe 再重跑本脚本"
  )
)

rem ================= Step 7: 冒烟验证（官方 blinky 编译） =================
call :step "Step7: 冒烟验证——编译官方 ble_app_blinky"
set "SMK=%BASE%\_smoke_blinky"
rmdir /s /q "%SMK%" >nul 2>&1
xcopy /s /e /q /i "%SDK_DIR%\examples\ble_peripheral\ble_app_blinky\pca10040\s132\armgcc" "%SMK%" >nul
pushd "%SMK%"
"C:\Program Files\Git\bin\bash.exe" -lc "make -j4 2>&1 | tail -20" > "%BASE%\_smoke.log" 2>&1
popd
dir /b "%SMK%\_build\*.hex" >nul 2>&1
if !errorlevel! equ 0 (
  call :ok "冒烟通过：blinky hex 已生成"
) else (
  call :fail "冒烟失败：blinky 未编译成功，见 %BASE%\_smoke.log"
  goto :done
)

rem ================= Step 8: DFU 密钥 =================
if exist "%KEYS_DIR%\private.key" ( call :skip "DFU 密钥已存在，跳过" ) else (
  call :step "Step8: 生成 DFU ECC 密钥对"
  mkdir "%KEYS_DIR%" >nul 2>&1
  rem nrfutil 6.x 语法：generate 仅位置参数；display 用 --key pk 输出公钥代码
  "%PYENV%\Scripts\nrfutil.exe" keys generate "%KEYS_DIR%\private.key"
  if !errorlevel! neq 0 ( call :fail "密钥生成失败" & goto :done )
  "%PYENV%\Scripts\nrfutil.exe" keys display "%KEYS_DIR%\private.key" --key pk --format code --out_file "%KEYS_DIR%\dfu_public_key.c"
  if exist "%KEYS_DIR%\dfu_public_key.c" ( call :ok "密钥已生成；请立即备份 %KEYS_DIR%\private.key" ) else ( call :fail "密钥生成失败" & goto :done )
)

call :ok "全部完成。可继续硬件烧录（见 docs/烧录手册.md）"
goto :done

:step
echo [%date% %time%] [..] %~1
echo [%date% %time%] [..] %~1>>"%LOG%"
exit /b 0
:ok
echo [%date% %time%] [OK] %~1
echo [%date% %time%] [OK] %~1>>"%LOG%"
exit /b 0
:skip
echo [%date% %time%] [SKIP] %~1
echo [%date% %time%] [SKIP] %~1>>"%LOG%"
exit /b 0
:warn
echo [%date% %time%] [WARN] %~1
echo [%date% %time%] [WARN] %~1>>"%LOG%"
exit /b 0
:fail
echo [%date% %time%] [FAIL] %~1
echo [%date% %time%] [FAIL] %~1>>"%LOG%"
exit /b 0

:done
echo.
echo 日志已保存: %LOG%
endlocal
