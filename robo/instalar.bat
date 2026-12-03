@echo off
REM Rode uma vez neste PC (precisa do Node.js instalado: https://nodejs.org).
cd /d "%~dp0"
call npm install
call npx playwright install chromium
if not exist logs mkdir logs
schtasks /Create /F /TN "Agente Minutador" /TR "\"%~dp0executar.bat\"" /SC DAILY /ST 13:00
echo.
echo Pronto. Agora copie .env.exemplo para .env, preencha as senhas e rode: npm run teste
pause
