//! End-to-end check of the System view backend against a real server.
//!   cargo run -p ssh-core --example sysinfo_probe -- <host> <port> <user> <password>

use std::sync::Arc;

use ssh_core::hostkey::AcceptNew;
use ssh_core::sysinfo::InterfacesRaw;
use ssh_core::{Auth, ConnectOptions, SshSession};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-sysinfo-kh"), Arc::new(AcceptNew)).await?;

    let t = std::time::Instant::now();
    let inv = s.sysinfo_inventory().await?;
    println!("inventory in {:?}:\n{inv:#?}", t.elapsed());

    match s.sysinfo_interfaces().await? {
        InterfacesRaw::Json(j) => println!("interfaces (ip -j, {} bytes): {}", j.len(), &j[..j.len().min(300)]),
        InterfacesRaw::Parsed(v) => println!("interfaces: {v:#?}"),
    }

    let p = s.sysinfo_processes().await?;
    println!("processes full={} n={}", p.full, p.processes.len());
    for x in p.processes.iter().take(8) {
        println!("  {:>6} {:<10} {:?}% {:?}kB {:?}s {:<5} [{}] {}", x.pid, x.user, x.cpu, x.rss_kb, x.elapsed_secs, x.stat, x.comm, x.args);
    }

    let k = s.sysinfo_kill("1", false).await?;
    println!("kill -TERM 1 -> ok={} msg={:?}", k.ok, k.message);
    println!("kill bad pid -> {:?}", s.sysinfo_kill("1;id", false).await.err().map(|e| e.to_string()));

    let sv = s.sysinfo_services().await?;
    println!("services available={} msg={:?} n={}", sv.available, sv.message, sv.units.len());
    if let Some(u) = sv.units.first() {
        let st = s.sysinfo_service_status(&u.unit).await?;
        println!("status {} code={:?}\n{}", u.unit, st.code, st.output);
    }
    println!("bad unit -> {:?}", s.sysinfo_service_status("x;id").await.err().map(|e| e.to_string()));
    Ok(())
}
