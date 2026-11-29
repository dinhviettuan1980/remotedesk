@echo off
:: RemoteDesk: stop Windows from locking / switching to the secure desktop,
:: which the agent cannot capture ("Couldn't get cursor info (error 5)").
:: Run once on the controlled PC: right-click -> Run as administrator.
net session >nul 2>&1 || (echo Can chay bang quyen Administrator (chuot phai - Run as administrator). & pause & exit /b 1)

set POL=HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System

echo [1] Khong tu khoa khi ranh (machine inactivity limit)
reg add "%POL%" /v InactivityTimeoutSecs /t REG_DWORD /d 0 /f >nul

echo [2] Hop UAC hien tren desktop thuong, khong sang man hinh bao mat
reg add "%POL%" /v PromptOnSecureDesktop /t REG_DWORD /d 0 /f >nul

echo [3] Tat screensaver va "On resume, display logon screen"
reg add "HKCU\Control Panel\Desktop" /v ScreenSaveActive /t REG_SZ /d 0 /f >nul
reg add "HKCU\Control Panel\Desktop" /v ScreenSaverIsSecure /t REG_SZ /d 0 /f >nul
reg add "HKCU\Control Panel\Desktop" /v ScreenSaveTimeOut /t REG_SZ /d 0 /f >nul
reg delete "HKCU\Software\Policies\Microsoft\Windows\Control Panel\Desktop" /v ScreenSaverIsSecure /f >nul 2>&1
reg delete "HKCU\Software\Policies\Microsoft\Windows\Control Panel\Desktop" /v ScreenSaveTimeOut /f >nul 2>&1

echo [4] Tat Dynamic Lock (khoa khi dien thoai Bluetooth di xa)
reg add "HKCU\Software\Microsoft\Windows NT\CurrentVersion\Winlogon" /v EnableGoodbye /t REG_DWORD /d 0 /f >nul

echo [5] "If you've been away" = Never; khong doi mat khau khi thuc day
reg add "HKCU\Control Panel\Desktop" /v DelayLockInterval /t REG_DWORD /d 0xFFFFFFFF /f >nul
powercfg /SETACVALUEINDEX SCHEME_CURRENT SUB_NONE CONSOLELOCK 0
powercfg /SETDCVALUEINDEX SCHEME_CURRENT SUB_NONE CONSOLELOCK 0

echo [6] Khong sleep / khong tat man hinh khi cam dien
powercfg /change standby-timeout-ac 0
powercfg /change monitor-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /SETACTIVE SCHEME_CURRENT

echo [7] Ghi log su kien khoa/mo khoa (Event 4800/4801) de biet ai/gi khoa may
auditpol /set /subcategory:"Other Logon/Logoff Events" /success:enable >nul

echo.
echo Xong. Neu may van tu khoa: may dang bi Group Policy cua cong ty/domain ep (gpresult /r).
pause
