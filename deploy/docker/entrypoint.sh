#!/bin/sh
# コンテナのエントリポイント（DEPLOYMENT.md）。
# root で起動されたら（Proxmox VE の CT など）、/data と /cache の所有者を TTS_UID:TTS_GID に整えてから
# setpriv で非 root に落として exec する。非 root で起動されたら（docker run --user）そのまま exec する。
# 正常時は何も出さない。
set -eu

TTS_UID=${TTS_UID:-1000}
TTS_GID=${TTS_GID:-1000}

for pair in "TTS_UID=$TTS_UID" "TTS_GID=$TTS_GID"; do
  value=${pair#*=}
  case $value in
    '' | *[!0-9]*)
      echo "entrypoint: ${pair%%=*} must be a number (got '$value')" >&2
      exit 1
      ;;
  esac
  if [ "$value" -eq 0 ]; then
    echo "entrypoint: refusing to run as root; set ${pair%%=*} to a non-zero id" >&2
    exit 1
  fi
done

if [ "$(id -u)" != 0 ]; then
  exec "$@"
fi

for dir in "${TTS_DATA_DIR:-/data}" "${TTS_CACHE_DIR:-/cache}"; do
  mkdir -p "$dir"
  if [ "$(stat -c '%u:%g' "$dir")" != "$TTS_UID:$TTS_GID" ]; then
    # 書けないままなら /health/ready が 503 で理由を返すので、ここでは止めない
    if ! chown -R "$TTS_UID:$TTS_GID" "$dir" 2>/dev/null; then
      echo "entrypoint: could not change the owner of $dir; if it is a bind mount in an unprivileged CT, chown it on the host to 100000+uid" >&2
    fi
  fi
done

if [ "$TTS_UID" -eq 1000 ]; then
  HOME=/home/node
else
  HOME=/tmp
fi
export HOME

exec setpriv --reuid="$TTS_UID" --regid="$TTS_GID" --clear-groups -- "$@"
