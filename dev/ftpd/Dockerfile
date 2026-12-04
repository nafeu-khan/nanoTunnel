# Throwaway FTP/FTPS server for the live FTP tests (dev/ftpd/run.sh). vsftpd, user dev / password dev.
#   :21  plain FTP and explicit FTPS (AUTH TLS), passive ports 30000-30004
#   :990 implicit FTPS,                          passive ports 30005-30009
# The certificate is self-signed (CN nanotunnel-ftpd), so the app must ask before trusting it.
FROM alpine:3.20
RUN apk add --no-cache vsftpd openssl \
 && adduser -D -h /home/dev dev && echo 'dev:dev' | chpasswd \
 && openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=nanotunnel-ftpd \
      -keyout /etc/vsftpd/key.pem -out /etc/vsftpd/cert.pem 2>/dev/null \
 && mkdir -p /var/run/vsftpd/empty
COPY vsftpd.conf /etc/vsftpd/explicit.conf
COPY start.sh /start.sh
RUN sed -e 's/^listen_port=.*/listen_port=990/' -e 's/^pasv_min_port=.*/pasv_min_port=30005/' \
        -e 's/^pasv_max_port=.*/pasv_max_port=30009/' /etc/vsftpd/explicit.conf > /etc/vsftpd/implicit.conf \
 && echo 'implicit_ssl=YES' >> /etc/vsftpd/implicit.conf && chmod +x /start.sh
EXPOSE 21 990 30000-30009
CMD ["/start.sh"]
