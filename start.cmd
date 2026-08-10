@echo off
where node >nul 2>nul || (echo Install Node.js 20+ from https://nodejs.org/ and run start.cmd again.& exit /b 1)
where npm >nul 2>nul || (echo npm is missing. Reinstall Node.js with npm included.& exit /b 1)
if not exist node_modules call npm install || exit /b 1
call npm run build || exit /b 1
echo Opening http://127.0.0.1:8787
start "" http://127.0.0.1:8787
npm start
