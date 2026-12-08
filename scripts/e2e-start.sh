#!/usr/bin/env bash
# E2E テスト用に api / worker / web をビルド済みの成果物（dist / .next）から起動し、応答するまで待つ。
# 前提: pnpm build 済み・DB マイグレーション済み・リポジトリ直下に .env がある。
# API キーを .env に書かなければ Claude / YouTube は mock で動く。ログは tmp/e2e-logs/ に出す。
set -euo pipefail
cd "$(dirname "$0")/.."
LOGS="tmp/e2e-logs"
mkdir -p "$LOGS"

(cd apps/api && nohup node --env-file=../../.env dist/index.js >"../../$LOGS/api.log" 2>&1 &)
(cd apps/worker && nohup node --env-file=../../.env dist/index.js >"../../$LOGS/worker.log" 2>&1 &)
(cd apps/web && nohup pnpm start >"../../$LOGS/web.log" 2>&1 &)

wait_for() {
  local name=$1 url=$2
  for _ in $(seq 1 60); do
    if curl -fs -o /dev/null "$url"; then
      echo "$name: ready"
      return 0
    fi
    sleep 1
  done
  echo "$name did not start: $url" >&2
  tail -n 50 "$LOGS"/*.log >&2
  return 1
}
wait_for api http://localhost:4000/healthz
wait_for web http://localhost:3000/login
# worker は HTTP を持たないので、起動ログで確かめる
for _ in $(seq 1 30); do
  grep -q "\[worker\] started" "$LOGS/worker.log" 2>/dev/null && { echo "worker: ready"; exit 0; }
  sleep 1
done
echo "worker did not start" >&2
tail -n 50 "$LOGS/worker.log" >&2
exit 1
