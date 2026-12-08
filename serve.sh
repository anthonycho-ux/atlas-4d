#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
exec python3 wisdom_server.py --port 8814
