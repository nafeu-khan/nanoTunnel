//! Simple browser for a server's web services that aren't reachable from outside
//! (firewall, bound to localhost): an SSH local forward plus a window on it.
//!
//! The window is the system webview (nothing bundled), has no access to the app's
//! commands (capabilities only cover "main"), keeps no cookies or storage after it
//! closes (incognito), and its menu offers Back/Forward/Reload, the webview's own
//! developer tools (Console, Network, Elements) and "Open in system browser".
//! Closing the window stops its tunnel. On Android, where apps have one window,
//! the phone's browser opens the tunnel instead.

use std::sync::atomic::Ordering;

use ssh_core::tunnel::{TunnelKind, TunnelSpec};
use tauri::{AppHandle, State};

use crate::{session, AppState, CmdResult};

/// What the user typed: `3000`, `localhost:8080/admin`, `http://10.0.0.5:9000`,
/// `https://127.0.0.1:8443/`. Host defaults to 127.0.0.1 (as seen from the server).
#[derive(Debug, PartialEq)]
pub(crate) struct Target {
    pub https: bool,
    pub host: String,
    pub port: u16,
    /// Starts with `/`.
    pub path: String,
}

pub(crate) fn parse_target(input: &str) -> Result<Target, String> {
    let s = input.trim();
    let bad = || format!("Enter a port or address, e.g. 3000 or localhost:8080/admin (got {s:?})");
    if s.is_empty() || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(bad());
    }
    let (https, rest) = match s.split_once("://") {
        Some((sch, r)) if sch.eq_ignore_ascii_case("http") => (false, r),
        Some((sch, r)) if sch.eq_ignore_ascii_case("https") => (true, r),
        Some(_) => return Err("Only http:// and https:// addresses can be opened".into()),
        None => (false, s),
    };
    let (hostport, path) = match rest.find(['/', '?', '#']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    let path = if path.starts_with('/') { path.to_string() } else { format!("/{path}") };
    let default_port = if https { 443 } else { 80 };
    // [v6]:port, host:port, a bare port, or a bare host.
    let (host, port) = if let Some(r) = hostport.strip_prefix('[') {
        let (h, after) = r.split_once(']').ok_or_else(bad)?;
        let p = match after.strip_prefix(':') {
            Some(p) => p.parse().map_err(|_| bad())?,
            None if after.is_empty() => default_port,
            None => return Err(bad()),
        };
        (h.to_string(), p)
    } else if let Ok(p) = hostport.parse::<u16>() {
        ("127.0.0.1".to_string(), p)
    } else if let Some((h, p)) = hostport.rsplit_once(':') {
        (h.to_string(), p.parse().map_err(|_| bad())?)
    } else {
        (hostport.to_string(), default_port)
    };
    let host = if host.is_empty() || host.eq_ignore_ascii_case("localhost") { "127.0.0.1".to_string() } else { host };
    if port == 0 || !host.chars().all(|c| c.is_ascii_alphanumeric() || ".-_:".contains(c)) {
        return Err(bad());
    }
    Ok(Target { https, host, port, path })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserOpened {
    /// The page's address on this computer (through the tunnel).
    pub url: String,
    pub tunnel_id: u64,
    /// false on Android: the UI opens `url` in the system browser instead.
    pub window: bool,
}

/// Forward to `target` from the server and open it. The local port is the
/// remote one when free (so apps that redirect to their own port keep working),
/// otherwise any free port.
#[tauri::command]
pub async fn browser_open(
    app: AppHandle,
    state: State<'_, AppState>,
    server_id: String,
    server_name: String,
    target: String,
) -> CmdResult<BrowserOpened> {
    let t = parse_target(&target)?;
    let s = session(&state, &server_id)?;
    let spec = |local_port| TunnelSpec {
        kind: TunnelKind::Local,
        bind_host: "127.0.0.1".into(),
        local_port,
        remote_host: t.host.clone(),
        remote_port: t.port,
        auto_start: false,
    };
    let tunnel = match s.start_tunnel(spec(if t.port >= 1024 { t.port } else { 0 })).await {
        Ok(x) => x,
        Err(_) => s.start_tunnel(spec(0)).await.map_err(|e| e.to_string())?,
    };
    let local_port = tunnel.local_addr().port();
    let url = format!("{}://127.0.0.1:{local_port}{}", if t.https { "https" } else { "http" }, t.path);
    let id = state.next_term.fetch_add(1, Ordering::Relaxed);
    state.reg.lock().unwrap().tunnels.insert(id, (server_id, tunnel));

    #[cfg(desktop)]
    {
        let host = if t.host == "127.0.0.1" { "localhost".to_string() } else { t.host.clone() };
        let title = format!("{server_name} · {host}:{}", t.port);
        if let Err(e) = desktop::open_window(&app, id, &url, &title) {
            state.reg.lock().unwrap().tunnels.remove(&id);
            return Err(e);
        }
        Ok(BrowserOpened { url, tunnel_id: id, window: true })
    }
    #[cfg(mobile)]
    {
        let _ = (app, server_name);
        Ok(BrowserOpened { url, tunnel_id: id, window: false })
    }
}

#[cfg(desktop)]
mod desktop {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
    use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
    use tauri_plugin_opener::OpenerExt;

    use crate::AppState;

    pub fn open_window(app: &AppHandle, tunnel_id: u64, url: &str, title: &str) -> Result<(), String> {
        let start: Url = url.parse().map_err(|e| format!("bad address: {e}"))?;
        let label = format!("browser-{tunnel_id}");
        let item = |id: &str, text: &str, accel: &str| MenuItemBuilder::with_id(id, text).accelerator(accel).build(app);
        let page = SubmenuBuilder::new(app, "Page")
            .item(&item("back", "Back", "Alt+Left").map_err(|e| e.to_string())?)
            .item(&item("forward", "Forward", "Alt+Right").map_err(|e| e.to_string())?)
            .item(&item("reload", "Reload", "CmdOrCtrl+R").map_err(|e| e.to_string())?)
            .item(&item("home", "Start page", "Alt+Home").map_err(|e| e.to_string())?)
            .separator()
            .item(&item("devtools", "Developer tools", "F12").map_err(|e| e.to_string())?)
            .item(&item("system", "Open in system browser", "CmdOrCtrl+Shift+O").map_err(|e| e.to_string())?)
            .separator()
            .item(&item("close", "Close", "CmdOrCtrl+W").map_err(|e| e.to_string())?)
            .build()
            .map_err(|e| e.to_string())?;
        let menu = MenuBuilder::new(app).item(&page).build().map_err(|e| e.to_string())?;

        let home = start.clone();
        let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(start))
            .title(title)
            .inner_size(1100.0, 780.0)
            .incognito(true)
            .devtools(true)
            .menu(menu)
            // A web page: never let it navigate the window to app or local files.
            .on_navigation(|u| matches!(u.scheme(), "http" | "https" | "about" | "data" | "blob"))
            .on_menu_event(move |w, ev| {
                let Some(v) = w.app_handle().get_webview_window(w.label()) else { return };
                match ev.id().as_ref() {
                    "back" => {
                        let _ = v.eval("history.back()");
                    }
                    "forward" => {
                        let _ = v.eval("history.forward()");
                    }
                    "reload" => {
                        let _ = v.reload();
                    }
                    "home" => {
                        let _ = v.navigate(home.clone());
                    }
                    "devtools" => v.open_devtools(),
                    "system" => {
                        if let Ok(u) = v.url() {
                            let _ = w.app_handle().opener().open_url(u.as_str(), None::<&str>);
                        }
                    }
                    "close" => {
                        let _ = v.close();
                    }
                    _ => {}
                }
            })
            .build()
            .map_err(|e| e.to_string())?;
        // The tunnel lives as long as its window.
        let handle = app.clone();
        win.on_window_event(move |e| {
            if let WindowEvent::Destroyed = e {
                handle.state::<AppState>().reg.lock().unwrap().tunnels.remove(&tunnel_id);
            }
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> Target {
        parse_target(s).unwrap()
    }

    #[test]
    fn parses_what_people_type() {
        assert_eq!(t("3000"), Target { https: false, host: "127.0.0.1".into(), port: 3000, path: "/".into() });
        assert_eq!(t("localhost:8080/admin?x=1"), Target { https: false, host: "127.0.0.1".into(), port: 8080, path: "/admin?x=1".into() });
        assert_eq!(t("http://10.0.0.5:9000"), Target { https: false, host: "10.0.0.5".into(), port: 9000, path: "/".into() });
        assert_eq!(t("https://db.internal/"), Target { https: true, host: "db.internal".into(), port: 443, path: "/".into() });
        assert_eq!(t("[::1]:5000/x"), Target { https: false, host: "::1".into(), port: 5000, path: "/x".into() });
        assert_eq!(t("intranet"), Target { https: false, host: "intranet".into(), port: 80, path: "/".into() });
    }

    #[test]
    fn rejects_junk() {
        for s in ["", "file:///etc/passwd", "javascript:alert(1)", "localhost:0", "localhost:99999", "a b:80", "host:port", "ev'il:80"] {
            assert!(parse_target(s).is_err(), "{s}");
        }
    }
}
