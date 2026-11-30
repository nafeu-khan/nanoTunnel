# Throwaway OpenSSH server for local development and overhead tests.
# Login: dev / dev  (never expose this container beyond localhost)
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server procps && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd && useradd -m -s /bin/bash dev && echo 'dev:dev' | chpasswd
EXPOSE 22
# NO_SFTP=1 removes the sftp subsystem to exercise the exec-loop fallback.
CMD ["sh", "-c", "[ \"$NO_SFTP\" = 1 ] && sed -i '/^Subsystem/d' /etc/ssh/sshd_config; exec /usr/sbin/sshd -D -e"]
