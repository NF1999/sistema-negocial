@echo off
chcp 1252 >nul
setlocal
echo ============================================================
echo  Registrar atalho do Thunderbird para o Sistema Negocial
echo ============================================================
echo.

set "TB="
if exist "%ProgramFiles%\Mozilla Thunderbird\thunderbird.exe" set "TB=%ProgramFiles%\Mozilla Thunderbird\thunderbird.exe"
if not defined TB if exist "%ProgramFiles(x86)%\Mozilla Thunderbird\thunderbird.exe" set "TB=%ProgramFiles(x86)%\Mozilla Thunderbird\thunderbird.exe"
if not defined TB if exist "%LOCALAPPDATA%\Mozilla Thunderbird\thunderbird.exe" set "TB=%LOCALAPPDATA%\Mozilla Thunderbird\thunderbird.exe"
if not defined TB for /f "tokens=2,*" %%A in ('reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\thunderbird.exe" /ve 2^>nul ^| find "REG_SZ"') do set "TB=%%~B"
if not defined TB for /f "tokens=2,*" %%A in ('reg query "HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\thunderbird.exe" /ve 2^>nul ^| find "REG_SZ"') do set "TB=%%~B"

if not defined TB (
  echo Nao encontrei o Thunderbird neste computador.
  echo Instale pelo site https://www.thunderbird.net/pt-BR/ , configure
  echo as contas de e-mail e rode este arquivo de novo.
  echo.
  echo Se ele estiver instalado em outra pasta, edite este arquivo e
  echo coloque o caminho na linha "set TB=..." abaixo.
  echo.
  pause
  exit /b 1
)

echo Thunderbird encontrado em:
echo   %TB%
echo.

reg add "HKCU\Software\Classes\negocial-thunderbird" /ve /d "URL:Negocial Thunderbird" /f >nul
reg add "HKCU\Software\Classes\negocial-thunderbird" /v "URL Protocol" /d "" /f >nul
reg add "HKCU\Software\Classes\negocial-thunderbird\shell\open\command" /ve /d "\"%TB%\" -mail" /f >nul

echo Pronto! O icone de e-mail do sistema agora abre o Thunderbird
echo neste computador.
echo.
echo Agora: feche e reabra o navegador, recarregue o sistema
echo (Ctrl+F5) e clique no icone de e-mail. Na 1a vez o navegador
echo pergunta se pode abrir o Thunderbird - marque "Sempre permitir".
echo.
pause
