#!/usr/bin/env bash
# Create the Python 3.11 venv for the Pipecat speech service and install its
# requirements. Set PYTHON_BIN to choose the interpreter (3.11 recommended).
set -euo pipefail
cd "$(dirname "$0")/../voice-assistant/voice"

PY="${PYTHON_BIN:-python3}"
if [ ! -x .venv/bin/python ]; then
  echo "Creating venv with $PY ($($PY --version 2>&1))…"
  "$PY" -m venv .venv
fi
.venv/bin/pip install --upgrade pip -q
.venv/bin/pip install -r requirements.txt
echo "Voice environment ready: voice-assistant/voice/.venv"
echo "Start it with: npm run dev:voice  (or npm run dev for both services)"
