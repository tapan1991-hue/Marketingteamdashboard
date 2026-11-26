#!/bin/bash
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Please install Node.js from https://nodejs.org first."; read; exit 1; }
[ -d node_modules ] || { echo "Installing, one-time setup..."; npm install; }
(sleep 3 && open http://localhost:3030) &
node server.js
