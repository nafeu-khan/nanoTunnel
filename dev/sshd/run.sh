#!/usr/bin/env bash
# Start two dev servers on localhost: :2222 (with SFTP) and :2223 (without SFTP).
set -euo pipefail
cd "$(dirname "$0")"
docker build -q -t nanotunnel-dev-sshd . >/dev/null
docker rm -f nanotunnel-sshd-a nanotunnel-sshd-b >/dev/null 2>&1 || true
docker run -d --name nanotunnel-sshd-a -p 127.0.0.1:2222:22 nanotunnel-dev-sshd >/dev/null
docker run -d --name nanotunnel-sshd-b -e NO_SFTP=1 -p 127.0.0.1:2223:22 nanotunnel-dev-sshd >/dev/null
echo "ready: dev@127.0.0.1:2222 (sftp) and dev@127.0.0.1:2223 (no sftp), password: dev"
