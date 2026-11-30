//! Infra-details commands (inventory, interfaces, processes, services).
//! All remote work lives in ssh-core::sysinfo; this only adapts it for the UI.

use serde::Deserialize;
use ssh_core::sysinfo::{
    merge_interfaces, IfAddr, Interface, InterfacesRaw, KillResult, ProcessList, ServiceList, ServiceStatus, SysInventory,
};
use tauri::State;

use crate::{session, AppState, CmdResult};

fn e(err: ssh_core::Error) -> String {
    err.to_string()
}

#[tauri::command]
pub async fn sysinfo_inventory(state: State<'_, AppState>, server_id: String) -> CmdResult<SysInventory> {
    session(&state, &server_id)?.sysinfo_inventory().await.map_err(e)
}

#[tauri::command]
pub async fn sysinfo_interfaces(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<Interface>> {
    match session(&state, &server_id)?.sysinfo_interfaces().await.map_err(e)? {
        InterfacesRaw::Parsed(v) => Ok(v),
        InterfacesRaw::Json(j) => parse_ip_json(&j),
    }
}

#[tauri::command]
pub async fn sysinfo_processes(state: State<'_, AppState>, server_id: String) -> CmdResult<ProcessList> {
    session(&state, &server_id)?.sysinfo_processes().await.map_err(e)
}

/// `force` = SIGKILL, otherwise SIGTERM. `pid` is validated as a number in ssh-core.
#[tauri::command]
pub async fn sysinfo_kill(state: State<'_, AppState>, server_id: String, pid: String, force: bool) -> CmdResult<KillResult> {
    session(&state, &server_id)?.sysinfo_kill(&pid, force).await.map_err(e)
}

#[tauri::command]
pub async fn sysinfo_services(state: State<'_, AppState>, server_id: String) -> CmdResult<ServiceList> {
    session(&state, &server_id)?.sysinfo_services().await.map_err(e)
}

#[tauri::command]
pub async fn sysinfo_service_status(state: State<'_, AppState>, server_id: String, unit: String) -> CmdResult<ServiceStatus> {
    session(&state, &server_id)?.sysinfo_service_status(&unit).await.map_err(e)
}

#[derive(Deserialize)]
struct IpLink {
    #[serde(default)]
    ifname: String,
    operstate: Option<String>,
    address: Option<String>,
    mtu: Option<u32>,
    #[serde(default)]
    addr_info: Vec<IpAddrInfo>,
}

#[derive(Deserialize)]
struct IpAddrInfo {
    family: Option<String>,
    local: Option<String>,
    prefixlen: Option<u8>,
}

fn parse_ip_json(s: &str) -> CmdResult<Vec<Interface>> {
    let links: Vec<IpLink> = serde_json::from_str(s.trim()).map_err(|err| format!("ip -j addr: {err}"))?;
    Ok(merge_interfaces(
        links
            .into_iter()
            .map(|l| Interface {
                name: l.ifname,
                state: l.operstate,
                mac: l.address.filter(|m| m != "00:00:00:00:00:00"),
                mtu: l.mtu,
                addrs: l
                    .addr_info
                    .into_iter()
                    .filter_map(|a| {
                        Some(IfAddr { family: a.family.unwrap_or_else(|| "inet".into()), address: a.local?, prefix: a.prefixlen })
                    })
                    .collect(),
            })
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn ip_json() {
        let s = r#"[{"ifindex":1,"ifname":"lo","flags":["LOOPBACK","UP"],"mtu":65536,"operstate":"UNKNOWN","link_type":"loopback","address":"00:00:00:00:00:00","addr_info":[{"family":"inet","local":"127.0.0.1","prefixlen":8,"scope":"host"},{"family":"inet6","local":"::1","prefixlen":128}]},
            {"ifindex":2,"ifname":"eth0","mtu":1500,"operstate":"UP","address":"52:54:00:12:34:56","addr_info":[{"family":"inet","local":"10.0.0.5","prefixlen":24}]},{"addr_info":[{}]}]"#;
        let v = super::parse_ip_json(s).unwrap();
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].mac, None);
        assert_eq!(v[0].addrs.len(), 2);
        assert_eq!(v[1].state.as_deref(), Some("UP"));
        assert_eq!(v[1].addrs[0].address, "10.0.0.5");
    }
}
