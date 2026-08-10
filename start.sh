#!/usr/bin/env bash
set -e
command -v node >/dev/null || { echo "Install Node.js 20+ (Arch: sudo pacman -S nodejs npm)"; exit 1; }
command -v npm >/dev/null || { echo "Install npm (Arch: sudo pacman -S npm)"; exit 1; }
[ -d node_modules ] || npm install
npm run build
echo "Open http://127.0.0.1:8787"
npm start
