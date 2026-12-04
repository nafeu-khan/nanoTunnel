#!/usr/bin/env bash
# Start the throwaway FTP/FTPS test server nanotunnel-ftpd on localhost (user dev, password dev):
#   127.0.0.1:2121  plain FTP + explicit FTPS (AUTH TLS)
#   127.0.0.1:2990  implicit FTPS
#   passive data ports 127.0.0.1:30000-30009
# Remove it with: docker rm -f nanotunnel-ftpd
set -euo pipefail
cd "$(dirname "$0")"
docker build -q -t nanotunnel-dev-ftpd . >/dev/null
docker rm -f nanotunnel-ftpd >/dev/null 2>&1 || true
docker run -d --init --name nanotunnel-ftpd -p 127.0.0.1:2121:21 -p 127.0.0.1:2990:990 \
  -p 127.0.0.1:30000-30009:30000-30009 nanotunnel-dev-ftpd >/dev/null
echo "ready: dev@127.0.0.1:2121 (ftp, explicit ftps) and :2990 (implicit ftps), password: dev"
