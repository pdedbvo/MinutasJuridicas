@echo off
REM Chamado pelo Agendador de Tarefas do Windows todo dia às 13h.
cd /d "%~dp0"
node minutador.mjs >> "logs\agendador.log" 2>&1
