//! FTPS certificate checks. Normal web-PKI validation (bundled Mozilla roots, the same
//! webpki roots reqwest uses here) first; a certificate that fails it is accepted only
//! if the user trusted its SHA-256 fingerprint for this host:port, once (memory, until
//! the app quits) or permanently (`ftps_trusted` in the app data folder, like known_hosts).
//! Otherwise the handshake fails and the fingerprint is reported so the UI can ask.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, RootCertStore, SignatureScheme};
use sha2::{Digest, Sha256};

/// `AB:CD:…` (64 hex digits), the format browsers and `openssl x509 -fingerprint -sha256` show.
pub fn fingerprint(der: &[u8]) -> String {
    Sha256::digest(der).iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":")
}

/// Trusted certificate fingerprints per `host:port`.
pub struct CertTrust {
    file: Option<PathBuf>,
    once: Mutex<HashSet<String>>,
}

fn key(host: &str, port: u16, fp: &str) -> String {
    format!("{}:{port} {fp}", host.to_ascii_lowercase())
}

impl CertTrust {
    /// `file`: where permanent trust is kept (`None`: memory only, for tests).
    pub fn new(file: Option<PathBuf>) -> Self {
        Self { file, once: Mutex::new(HashSet::new()) }
    }

    fn saved(&self) -> Vec<String> {
        let Some(f) = &self.file else { return Vec::new() };
        std::fs::read_to_string(f)
            .map(|s| s.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).map(String::from).collect())
            .unwrap_or_default()
    }

    /// Fingerprints trusted for this host:port.
    pub fn trusted(&self, host: &str, port: u16) -> Vec<String> {
        let prefix = format!("{}:{port} ", host.to_ascii_lowercase());
        let once = self.once.lock().unwrap().iter().cloned().collect::<Vec<_>>();
        once.into_iter()
            .chain(self.saved())
            .filter_map(|l| l.strip_prefix(&prefix).map(String::from))
            .collect()
    }

    /// Trusts `fp` for host:port; `permanent` also writes it to the trust file.
    pub fn trust(&self, host: &str, port: u16, fp: &str, permanent: bool) -> std::io::Result<()> {
        let k = key(host, port, fp);
        self.once.lock().unwrap().insert(k.clone());
        if let (true, Some(f)) = (permanent, &self.file) {
            if !self.saved().contains(&k) {
                if let Some(dir) = f.parent() {
                    std::fs::create_dir_all(dir)?;
                }
                use std::io::Write;
                let mut file = std::fs::OpenOptions::new().create(true).append(true).open(f)?;
                writeln!(file, "{k}")?;
            }
        }
        Ok(())
    }
}

/// What the last handshake rejected: fingerprint and why.
pub type Rejected = Arc<Mutex<Option<(String, String)>>>;

#[derive(Debug)]
struct Verifier {
    inner: Arc<WebPkiServerVerifier>,
    provider: Arc<CryptoProvider>,
    trusted: Vec<String>,
    rejected: Rejected,
}

impl ServerCertVerifier for Verifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        match self.inner.verify_server_cert(end_entity, intermediates, server_name, ocsp, now) {
            Ok(v) => Ok(v),
            Err(e) => {
                let fp = fingerprint(end_entity.as_ref());
                if self.trusted.contains(&fp) {
                    return Ok(ServerCertVerified::assertion());
                }
                *self.rejected.lock().unwrap() = Some((fp, e.to_string()));
                Err(e)
            }
        }
    }

    // The handshake signature is always checked, trusted fingerprint or not: it proves
    // the server holds the key of the certificate it showed.
    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// A TLS connector for one host:port. The same connector (and with it the TLS session
/// cache) is reused for the data connections, which servers like vsftpd require.
pub fn connector(trusted: Vec<String>, rejected: Rejected) -> Result<tokio_rustls::TlsConnector, String> {
    // Explicit provider: both aws-lc-rs and ring are compiled into rustls in this tree,
    // so there is no unambiguous process default.
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().cloned());
    let inner = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone()).build().map_err(|e| e.to_string())?;
    let verifier = Verifier { inner, provider: provider.clone(), trusted, rejected };
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    Ok(tokio_rustls::TlsConnector::from(Arc::new(config)))
}
