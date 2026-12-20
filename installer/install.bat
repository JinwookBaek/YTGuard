@echo off
setlocal EnableExtensions
chcp 65001 >nul

echo ============================================================================
echo   YTGuard - 자녀 노트북(Microsoft Edge) 원클릭 설치 및 정책 적용 도구
echo ============================================================================
echo.

:: 1. 관리자 권한 확인
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [오류] 이 파일은 반드시 "관리자 권한으로 실행"해야 합니다.
    echo        install.bat 파일을 우클릭 -^> [관리자 권한으로 실행]을 눌러 주세요.
    echo.
    pause
    exit /b 1
)

set "SCRIPT_DIR=%~dp0"
set "SRC_EXT=%SCRIPT_DIR%..\extension"
set "TARGET_ROOT=C:\ProgramData\YTGuard"
set "TARGET_EXT=%TARGET_ROOT%\extension"
set "LOCK_REG=%SCRIPT_DIR%edge_lock.reg"

if not exist "%SRC_EXT%\manifest.json" (
    echo [오류] extension 폴더를 찾을 수 없습니다: "%SRC_EXT%"
    echo        프로젝트 전체 폴더 구조를 유지한 상태에서 실행해 주세요.
    pause
    exit /b 1
)

:: 2. config.js 설정 여부 사전 점검
findstr /C:"YOUR_TELEGRAM_BOT_TOKEN" "%SRC_EXT%\config.js" >nul 2>&1
if %errorlevel% equ 0 (
    echo [주의] extension\config.js에 아직 기본값^(YOUR_TELEGRAM_BOT_TOKEN^)이 남아 있습니다!
    echo        Telegram 봇 토큰과 Notion 토큰을 먼저 입력한 뒤 설치하는 것을 권장합니다.
    echo.
    set /p "CONTINUE_YN=그래도 지금 계속 설치할까요? (Y/N): "
    if /I not "%CONTINUE_YN%"=="Y" (
        echo 설치를 취소했습니다. config.js 수정 후 다시 실행해 주세요.
        pause
        exit /b 0
    )
    echo.
)

:: 3. 확장 프로그램 파일 복사
echo [1/3] 확장 프로그램 파일을 "%TARGET_EXT%" 경로로 복사 중...
if not exist "%TARGET_ROOT%" mkdir "%TARGET_ROOT%"
if exist "%TARGET_EXT%" rmdir /S /Q "%TARGET_EXT%"
xcopy "%SRC_EXT%" "%TARGET_EXT%" /E /I /Y /Q >nul
if %errorlevel% neq 0 (
    echo [오류] 파일 복사에 실패했습니다.
    pause
    exit /b 1
)
echo       -^> 복사 완료!

:: 4. NTFS 권한 보호 (관리자만 수정 가능, 표준 사용자 자녀 계정은 읽기 전용)
echo [2/3] 자녀 계정의 파일 수정/삭제 방지를 위한 폴더 권한 설정 중...
icacls "%TARGET_ROOT%" /inheritance:r >nul
icacls "%TARGET_ROOT%" /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" >nul
if %errorlevel% neq 0 (
    echo [경고] 폴더 권한 설정 중 일부 오류가 발생했습니다. 수동 확인이 필요할 수 있습니다.
) else (
    echo       -^> 권한 설정 완료! ^(관리자: 모든 권한 / 일반 사용자: 읽기 전용^)
)

:: 5. Edge 잠금 레지스트리 정책 적용 (한글 경로 오류 방지를 위해 영문 경로로 복사 후 적용)
echo [3/3] Microsoft Edge 우회 방지 레지스트리 정책 적용 중...
copy /Y "%LOCK_REG%" "%TARGET_ROOT%\edge_lock_tmp.reg" >nul
reg import "%TARGET_ROOT%\edge_lock_tmp.reg" >nul 2>&1
if %errorlevel% neq 0 (
    regedit /s "%TARGET_ROOT%\edge_lock_tmp.reg"
)
del /F /Q "%TARGET_ROOT%\edge_lock_tmp.reg" >nul 2>&1
echo       -^> 레지스트리 적용 완료!

echo.
echo ============================================================================
echo   설치가 완료되었습니다! 아래 순서대로 Edge에 확장 프로그램을 등록해 주세요.
echo ============================================================================
echo.
echo [필수 마무리 단계]
echo   1. 실행 중인 Microsoft Edge 창을 모두 완전히 닫았다가 다시 엽니다.
echo   2. 주소창에 edge://extensions 입력 후 이동합니다.
echo   3. 왼쪽 메뉴에서 [개발자 모드]를 켭니다.
echo   4. [압축 풀린 파일 로드]를 클릭하고 아래 경로를 선택합니다:
echo      %TARGET_EXT%
echo   5. 주소창에 edge://policy 를 입력해 정책이 정상 적용되었는지 확인합니다.
echo.
echo [참고: ExtensionInstallForcelist 강제 설치 안내]
echo   - 로컬 폴더(압축 풀린 확장)는 Windows 정책으로 강제 설치할 수 없습니다.
echo   - 자녀가 확장을 끄지 못하게 강제 설치하려면, 추후 Edge Add-ons 스토어에
echo     비공개(Hidden/Unlisted) 등록 후 스토어 확장 ID를 아래 레지스트리에 등록하세요:
echo     HKLM\SOFTWARE\Policies\Microsoft\Edge\ExtensionInstallForcelist
echo     값 예시: 1 = "<확장ID>;https://edge.microsoft.com/extensionwebstorebase/v1/crx"
echo   - 자세한 내용은 README.md를 참고하세요.
echo.
echo [정책 원상복구 방법]
echo   - installer\edge_unlock.reg 파일을 관리자 권한으로 실행 후 Edge를 재시작하세요.
echo.
pause
endlocal
