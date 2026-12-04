#!/bin/sh
# Two independent vsftpd listeners. Not `exec`: vsftpd as PID 1 would also reap the
# other listener's children and crash; run.sh starts the container with --init.
vsftpd /etc/vsftpd/implicit.conf &
vsftpd /etc/vsftpd/explicit.conf &
wait
