@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js from https://nodejs.org first. & pause & exit /b)
if not exist node_modules (echo Installing, one-time setup... & call npm install)
start "" http://localhost:3030
node server.js
pause
