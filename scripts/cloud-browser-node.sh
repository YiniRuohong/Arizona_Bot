#!/usr/bin/env bash
# Manage an isolated remote Chromium CDP node for Alma Cloud Browser.
# Usage:
#   scripts/cloud-browser-node.sh start [--port 9222] [--bind 127.0.0.1] [--profile /tmp/alma-cloud-node]
#   scripts/cloud-browser-node.sh stop  [--port 9222] [--profile /tmp/alma-cloud-node]
#   scripts/cloud-browser-node.sh status [--port 9222]
#   scripts/cloud-browser-node.sh logs  [--profile /tmp/alma-cloud-node]
set -euo pipefail

cmd="${1:-status}"
shift || true

PORT=9222
BIND="127.0.0.1"
PROFILE="/tmp/alma-cloud-node"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --port) PORT="$2"; shift 2 ;;
        --bind) BIND="$2"; shift 2 ;;
        --profile) PROFILE="$2"; shift 2 ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
done

PID_FILE="${PROFILE}.pid"
LOG_FILE="${PROFILE}.log"

find_chrome() {
    for bin in "${ALMA_CLOUD_BROWSER_EXECUTABLE:-}" google-chrome google-chrome-stable chromium chromium-browser; do
        [[ -n "$bin" ]] && command -v "$bin" >/dev/null 2>&1 && { command -v "$bin"; return 0; }
    done
    return 1
}

case "$cmd" in
    start)
        if curl -sf "http://${BIND}:${PORT}/json/version" >/dev/null 2>&1; then
            echo "Cloud Browser CDP node already running on http://${BIND}:${PORT}"
            curl -sf "http://${BIND}:${PORT}/json/version"
            exit 0
        fi
        CHROME="$(find_chrome)" || { echo "No Chrome/Chromium binary found." >&2; exit 1; }
        mkdir -p "$PROFILE"
        chmod 700 "$PROFILE"
        setsid "$CHROME" \
            --headless=new \
            --no-sandbox \
            --disable-gpu \
            --disable-dev-shm-usage \
            --remote-debugging-address="$BIND" \
            --remote-debugging-port="$PORT" \
            --user-data-dir="$PROFILE" \
            about:blank >"$LOG_FILE" 2>&1 </dev/null &
        echo $! >"$PID_FILE"
        for _ in $(seq 1 20); do
            if curl -sf "http://${BIND}:${PORT}/json/version" >/dev/null 2>&1; then
                curl -sf "http://${BIND}:${PORT}/json/version"
                exit 0
            fi
            sleep 0.25
        done
        echo "CDP node failed to start. Check $LOG_FILE" >&2
        exit 1
        ;;
    stop)
        if [[ -f "$PID_FILE" ]]; then
            pid="$(cat "$PID_FILE" 2>/dev/null || true)"
            if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
                kill "$pid" 2>/dev/null || true
            fi
            rm -f "$PID_FILE"
        fi
        echo "Stopped Cloud Browser CDP node (port ${PORT})."
        ;;
    status)
        if curl -sf "http://${BIND}:${PORT}/json/version"; then
            exit 0
        fi
        echo "Cloud Browser CDP node is not reachable on http://${BIND}:${PORT}" >&2
        exit 1
        ;;
    logs)
        tail -n 60 "$LOG_FILE" 2>/dev/null || echo "No log file at $LOG_FILE"
        ;;
    *)
        echo "Usage: $0 {start|stop|status|logs} [--port 9222] [--bind 127.0.0.1] [--profile /tmp/alma-cloud-node]" >&2
        exit 2
        ;;
esac
