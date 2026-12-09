#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then echo "Node.js مش متسطب. نزّله من https://nodejs.org وبعدين شغّل الملف ده تاني."; read -p "اضغط Enter"; exit 1; fi
node setup.js
