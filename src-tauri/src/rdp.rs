//! Remote Desktop (RDP) profiles: nanoTunnel doesn't draw the desktop itself
//! (that would add a large library); it opens the system's own RDP client, which
//! is fast and real-time:
//!   Windows: mstsc (always there) · macOS: Microsoft's Windows App (.rdp files)
//!   Linux: Remmina, else FreeRDP (sdl-freerdp3, xfreerdp3, xfreerdp).
//! With "Connect through" an SSH server, a local tunnel carries RDP over SSH so
//! port 3389 can stay closed to the network. The tunnel stops when the client
//! exits (Windows/Linux; macOS's `open` returns at once, so there it stays until
//! that SSH server disconnects or it is stopped in Tunnels).
//!
//! Passwords: mstsc, the Windows App and Remmina ask in their own windows.
//! FreeRDP has no password window, so the UI asks and the password goes to its
//! stdin (`/from-stdin`), never onto the command line.

use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::{session, AppState, CmdResult};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpClient {
    /// e.g. "mstsc", "remmina", "xfreerdp3"; None = no client found.
    pub name: Option<String>,
    /// The UI must ask for the password (FreeRDP).
    pub needs_password: bool,
    /// What to install when none is found.
    pub hint: String,
}

#[cfg(target_os = "linux")]
const LINUX_CLIENTS: &[&str] = &["remmina", "sdl-freerdp3", "xfreerdp3", "sdl-freerdp", "xfreerdp"];

#[cfg(target_os = "linux")]
fn which(bin: &str) -> Option<std::path::PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(bin)).find(|f| f.is_file()))
}

/// The RDP client nanoTunnel would use on this computer.
#[tauri::command]
pub fn rdp_client() -> RdpClient {
    #[cfg(target_os = "windows")]
    return RdpClient { name: Some("mstsc".into()), needs_password: false, hint: String::new() };
    #[cfg(target_os = "macos")]
    return RdpClient {
        name: Some("Windows App".into()),
        needs_password: false,
        hint: "Install Microsoft's \"Windows App\" (formerly Remote Desktop) from the App Store.".into(),
    };
    #[cfg(target_os = "linux")]
    {
        let name = LINUX_CLIENTS.iter().find(|b| which(b).is_some()).map(|b| b.to_string());
        let needs_password = name.as_deref().is_some_and(|n| n.contains("freerdp"));
        return RdpClient {
            name,
            needs_password,
            hint: "No Remote Desktop app found. Install Remmina (sudo apt install remmina remmina-plugin-rdp) or FreeRDP (sudo apt install freerdp3-x11).".into(),
        };
    }
    #[allow(unreachable_code)]
    RdpClient { name: None, needs_password: false, hint: "Install an RDP app (e.g. Microsoft's Windows App) and connect it to the address shown.".into() }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpOpened {
    /// Where the client connects: the tunnel ("127.0.0.1:33912") or host:port.
    pub address: String,
    /// The client that was started (None on Android: connect an RDP app yourself).
    pub client: Option<String>,
    /// Tunnel id when going through an SSH server.
    pub tunnel_id: Option<u64>,
}

/// A stable local port per profile (33890–34889), so the client's remembered
/// certificate/credentials stay valid across sessions; any free port if taken.
fn preferred_port(profile_id: &str) -> u16 {
    let h = profile_id.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3));
    33890 + (h % 1000) as u16
}

/// Open Remote Desktop to `host:port`, through the connected SSH server `via` if given.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn rdp_open(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    name: String,
    host: String,
    port: u16,
    user: String,
    via: Option<String>,
    password: Option<String>,
) -> CmdResult<RdpOpened> {
    let host = host.trim().to_string();
    if host.is_empty() || port == 0 || host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Enter the RDP host and port".into());
    }
    if user.chars().any(|c| c.is_control()) {
        return Err("The user name has invalid characters".into());
    }
    let (address, tunnel_id) = match via.as_deref().filter(|v| !v.is_empty()) {
        Some(via) => {
            let s = session(&state, via).map_err(|_| "Connect the SSH server it goes through first".to_string())?;
            let spec = |local_port| ssh_core::tunnel::TunnelSpec {
                kind: ssh_core::tunnel::TunnelKind::Local,
                bind_host: "127.0.0.1".into(),
                local_port,
                remote_host: host.clone(),
                remote_port: port,
                auto_start: false,
            };
            let t = match s.start_tunnel(spec(preferred_port(&profile_id))).await {
                Ok(t) => t,
                Err(_) => s.start_tunnel(spec(0)).await.map_err(|e| e.to_string())?,
            };
            let addr = format!("127.0.0.1:{}", t.local_addr().port());
            let id = state.next_term.fetch_add(1, Ordering::Relaxed);
            state.reg.lock().unwrap().tunnels.insert(id, (via.to_string(), t));
            (addr, Some(id))
        }
        None => (if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") }, None),
    };

    #[cfg(desktop)]
    {
        let r = launch::start(&app, &name, &address, &user, password.as_deref(), tunnel_id);
        match r {
            Ok(client) => Ok(RdpOpened { address, client: Some(client), tunnel_id }),
            Err(e) => {
                if let Some(id) = tunnel_id {
                    state.reg.lock().unwrap().tunnels.remove(&id);
                }
                Err(e)
            }
        }
    }
    #[cfg(mobile)]
    {
        let _ = (app, name, password);
        Ok(RdpOpened { address, client: None, tunnel_id })
    }
}

#[cfg(desktop)]
mod launch {
    use std::process::{Child, Command, Stdio};
    use std::time::Duration;

    use tauri::{AppHandle, Manager};

    use crate::AppState;

    /// When the client exits, stop its tunnel and remove its temporary .rdp file.
    fn watch(app: &AppHandle, mut child: Child, tunnel_id: Option<u64>, file: Option<std::path::PathBuf>) {
        let app = app.clone();
        std::thread::spawn(move || {
            let _ = child.wait();
            if let Some(f) = file {
                let _ = std::fs::remove_file(f);
            }
            if let Some(id) = tunnel_id {
                app.state::<AppState>().reg.lock().unwrap().tunnels.remove(&id);
            }
        });
    }

    /// A client that quits within ~2 s failed to start (bad host, missing plugin…): report its output.
    fn early_failure(child: &mut Child) -> Option<String> {
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(100));
            if let Ok(Some(status)) = child.try_wait() {
                if status.success() {
                    return None;
                }
                let mut err = String::new();
                if let Some(mut e) = child.stderr.take() {
                    use std::io::Read;
                    let _ = e.read_to_string(&mut err);
                }
                let tail: Vec<&str> = err.lines().filter(|l| !l.trim().is_empty()).rev().take(3).collect();
                let tail: Vec<&str> = tail.into_iter().rev().collect();
                return Some(format!("The Remote Desktop app stopped ({status}){}", if tail.is_empty() { String::new() } else { format!(": {}", tail.join(" · ")) }));
            }
        }
        None
    }

    /// .rdp file contents (Windows / macOS clients).
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub(crate) fn rdp_file(address: &str, user: &str) -> String {
        let mut s = format!("full address:s:{address}\r\nprompt for credentials:i:1\r\nscreen mode id:i:1\r\nsmart sizing:i:1\r\ndynamic resolution:i:1\r\n");
        if !user.is_empty() {
            s.push_str(&format!("username:s:{user}\r\n"));
        }
        s
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    fn temp_rdp(name: &str, address: &str, user: &str) -> Result<std::path::PathBuf, String> {
        let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).take(40).collect();
        let dir = std::env::temp_dir().join("nanotunnel-rdp");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let f = dir.join(format!("{}-{}.rdp", if safe.is_empty() { "server" } else { &safe }, std::process::id()));
        std::fs::write(&f, rdp_file(address, user)).map_err(|e| e.to_string())?;
        Ok(f)
    }

    pub fn start(app: &AppHandle, name: &str, address: &str, user: &str, password: Option<&str>, tunnel_id: Option<u64>) -> Result<String, String> {
        #[cfg(target_os = "windows")]
        {
            let _ = password;
            let f = temp_rdp(name, address, user)?;
            let mut child = Command::new("mstsc.exe").arg(&f).stderr(Stdio::piped()).spawn().map_err(|e| format!("Could not start Remote Desktop (mstsc): {e}"))?;
            if let Some(e) = early_failure(&mut child) {
                return Err(e);
            }
            watch(app, child, tunnel_id, Some(f));
            return Ok("Remote Desktop (mstsc)".into());
        }
        #[cfg(target_os = "macos")]
        {
            let _ = (password, tunnel_id, app);
            let f = temp_rdp(name, address, user)?;
            let out = Command::new("open").arg(&f).output().map_err(|e| e.to_string())?;
            if !out.status.success() {
                return Err("No app opens .rdp files. Install Microsoft's \"Windows App\" from the App Store.".into());
            }
            // `open` returns at once; the file is read by then. The tunnel stays until stopped.
            return Ok("Windows App".into());
        }
        #[cfg(target_os = "linux")]
        {
            let _ = name;
            let Some(bin) = super::LINUX_CLIENTS.iter().find(|b| super::which(b).is_some()) else {
                return Err(super::rdp_client().hint);
            };
            let mut cmd = Command::new(bin);
            cmd.stdout(Stdio::null()).stderr(Stdio::piped());
            if *bin == "remmina" {
                let u = if user.is_empty() { String::new() } else { format!("{}@", urlencode(user)) };
                cmd.arg("-c").arg(format!("rdp://{u}{address}"));
                cmd.stdin(Stdio::null());
            } else {
                cmd.arg(format!("/v:{address}"));
                if !user.is_empty() {
                    cmd.arg(format!("/u:{user}"));
                }
                // TOFU: remember the certificate on first use, refuse if it changes.
                cmd.args(["/dynamic-resolution", "+clipboard", "/cert:tofu", "/from-stdin:force"]);
                cmd.stdin(Stdio::piped());
            }
            let mut child = cmd.spawn().map_err(|e| format!("Could not start {bin}: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                use std::io::Write;
                // FreeRDP prompts on stdin for what is missing (domain, password).
                let _ = writeln!(stdin, "{}", password.unwrap_or_default());
            }
            if let Some(e) = early_failure(&mut child) {
                return Err(e);
            }
            // `remmina -c` hands over to an already running Remmina and exits at once,
            // so its tunnel can't follow the process: it stays until stopped in Tunnels.
            watch(app, child, if *bin == "remmina" { None } else { tunnel_id }, None);
            return Ok(bin.to_string());
        }
        #[allow(unreachable_code)]
        Err("Remote Desktop is not supported on this system".into())
    }

    #[cfg(target_os = "linux")]
    fn urlencode(s: &str) -> String {
        s.bytes()
            .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
            .collect()
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn rdp_file_has_address_and_user() {
            let f = super::rdp_file("127.0.0.1:33912", "CORP\\ana");
            assert!(f.contains("full address:s:127.0.0.1:33912\r\n"));
            assert!(f.contains("username:s:CORP\\ana\r\n"));
            assert!(!super::rdp_file("h:3389", "").contains("username"));
        }
        #[cfg(target_os = "linux")]
        #[test]
        fn remmina_user_is_encoded() {
            assert_eq!(super::urlencode("CORP\\ana b"), "CORP%5Cana%20b");
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn preferred_port_is_stable_and_in_range() {
        let p = super::preferred_port("abc");
        assert_eq!(p, super::preferred_port("abc"));
        assert!((33890..34890).contains(&p));
    }
}
