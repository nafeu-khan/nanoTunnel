//! Serial console terminals (desktop only), via the `serialport` crate with default
//! features off (no libudev). The port is blocking, so one reader thread and one
//! writer thread run per open port; the reader polls a stop flag every 100 ms.

use crate::servers::SerialConfig;
use crate::{AppState, CmdResult};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;

#[derive(serde::Serialize)]
pub struct PortInfo {
    pub path: String,
    /// "USB 1a86:7523 CH340", "PCI", "Bluetooth" ... (empty if unknown).
    pub label: String,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod imp {
    use super::*;
    use crate::rawterm::{Out, RawCmd, RawInput};
    use crate::servers::{FlowControl, Parity};
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    pub fn data_bits(n: u8) -> Result<serialport::DataBits, String> {
        Ok(match n {
            5 => serialport::DataBits::Five,
            6 => serialport::DataBits::Six,
            7 => serialport::DataBits::Seven,
            8 => serialport::DataBits::Eight,
            _ => return Err(format!("invalid data bits {n} (5-8)")),
        })
    }
    pub fn stop_bits(n: u8) -> Result<serialport::StopBits, String> {
        Ok(match n {
            1 => serialport::StopBits::One,
            2 => serialport::StopBits::Two,
            _ => return Err(format!("invalid stop bits {n} (1 or 2)")),
        })
    }
    pub fn parity(p: Parity) -> serialport::Parity {
        match p {
            Parity::None => serialport::Parity::None,
            Parity::Even => serialport::Parity::Even,
            Parity::Odd => serialport::Parity::Odd,
        }
    }
    pub fn flow(f: FlowControl) -> serialport::FlowControl {
        match f {
            FlowControl::None => serialport::FlowControl::None,
            FlowControl::Software => serialport::FlowControl::Software,
            FlowControl::Hardware => serialport::FlowControl::Hardware,
        }
    }

    /// Profile settings → a configured builder (checked, not opened).
    pub fn builder(c: &SerialConfig) -> Result<serialport::SerialPortBuilder, String> {
        if c.path.trim().is_empty() {
            return Err("no serial port chosen".into());
        }
        if c.baud == 0 {
            return Err("invalid baud rate".into());
        }
        Ok(serialport::new(c.path.trim(), c.baud)
            .data_bits(data_bits(c.data_bits)?)
            .stop_bits(stop_bits(c.stop_bits)?)
            .parity(parity(c.parity))
            .flow_control(flow(c.flow))
            .timeout(Duration::from_millis(100)))
    }

    pub fn list() -> CmdResult<Vec<PortInfo>> {
        let ports = serialport::available_ports().map_err(|e| e.to_string())?;
        Ok(ports
            .into_iter()
            .map(|p| {
                let label = match p.port_type {
                    serialport::SerialPortType::UsbPort(u) => {
                        let what = [u.manufacturer, u.product].into_iter().flatten().collect::<Vec<_>>().join(" ");
                        format!("USB {:04x}:{:04x} {what}", u.vid, u.pid).trim().to_string()
                    }
                    serialport::SerialPortType::PciPort => "PCI".into(),
                    serialport::SerialPortType::BluetoothPort => "Bluetooth".into(),
                    serialport::SerialPortType::Unknown => String::new(),
                };
                PortInfo { path: p.port_name, label }
            })
            .collect())
    }

    pub fn open(state: &AppState, c: &SerialConfig, on_output: Channel<InvokeResponseBody>) -> CmdResult<u64> {
        let mut port = builder(c)?.open().map_err(|e| format!("{}: {e}", c.path))?;
        let mut reader = port.try_clone().map_err(|e| e.to_string())?;
        let out = Out(on_output);
        let (input, mut rx) = RawInput::new();
        let id = crate::rawterm::register(state, input);
        let stop = Arc::new(AtomicBool::new(false));
        let stop_r = stop.clone();
        std::thread::Builder::new()
            .name("serial-read".into())
            .spawn(move || {
                let mut buf = [0u8; 4096];
                while !stop_r.load(Ordering::Relaxed) {
                    match reader.read(&mut buf) {
                        Ok(0) => {}
                        Ok(n) => {
                            if !out.data(buf[..n].to_vec()) {
                                break;
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(e) => {
                            out.text(&format!("\r\n\x1b[31m[serial: {e}]\x1b[0m"));
                            break;
                        }
                    }
                }
                if !stop_r.swap(true, Ordering::Relaxed) {
                    out.exit();
                }
            })
            .map_err(|e| e.to_string())?;
        std::thread::Builder::new()
            .name("serial-write".into())
            .spawn(move || {
                while let Some(cmd) = rx.blocking_recv() {
                    match cmd {
                        RawCmd::Write(b) => {
                            if port.write_all(&b).and_then(|_| port.flush()).is_err() {
                                break;
                            }
                        }
                        RawCmd::Resize(..) => {} // a serial line has no window size
                        RawCmd::Close => break,
                    }
                }
                // Local close: stop the reader without an "exit" message.
                stop.store(true, Ordering::Relaxed);
            })
            .map_err(|e| e.to_string())?;
        Ok(id)
    }
}

/// Serial ports on this computer.
#[tauri::command]
pub async fn serial_list_ports() -> CmdResult<Vec<PortInfo>> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    return tokio::task::spawn_blocking(imp::list).await.map_err(|e| e.to_string())?;
    #[cfg(any(target_os = "android", target_os = "ios"))]
    Err("serial ports are not available on Android".into())
}

/// Opens a serial terminal; the id works with terminal_write / terminal_close.
#[tauri::command]
pub async fn serial_open(state: State<'_, AppState>, config: SerialConfig, on_output: Channel<InvokeResponseBody>) -> CmdResult<u64> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    return imp::open(&state, &config, on_output);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (state, config, on_output);
        Err("serial ports are not available on Android".into())
    }
}

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests {
    use super::imp::*;
    use crate::servers::{FlowControl, Parity, SerialConfig};

    fn cfg() -> SerialConfig {
        SerialConfig { path: "/dev/ttyUSB0".into(), baud: 115200, data_bits: 8, parity: Parity::None, stop_bits: 1, flow: FlowControl::None }
    }

    #[test]
    fn maps_line_settings() {
        assert_eq!(data_bits(7).unwrap(), serialport::DataBits::Seven);
        assert!(data_bits(9).is_err());
        assert_eq!(stop_bits(2).unwrap(), serialport::StopBits::Two);
        assert!(stop_bits(3).is_err());
        assert_eq!(parity(Parity::Even), serialport::Parity::Even);
        assert_eq!(flow(FlowControl::Hardware), serialport::FlowControl::Hardware);
        assert_eq!(flow(FlowControl::Software), serialport::FlowControl::Software);
    }

    #[test]
    fn builder_checks_config() {
        assert!(builder(&cfg()).is_ok());
        assert!(builder(&SerialConfig { path: " ".into(), ..cfg() }).is_err());
        assert!(builder(&SerialConfig { baud: 0, ..cfg() }).is_err());
        assert!(builder(&SerialConfig { data_bits: 4, ..cfg() }).is_err());
    }

    #[test]
    fn json_from_frontend() {
        let c: SerialConfig = serde_json::from_str(
            r#"{"path":"COM3","baud":9600,"dataBits":7,"parity":"even","stopBits":2,"flow":"software"}"#,
        )
        .unwrap();
        assert_eq!((c.data_bits, c.parity, c.stop_bits, c.flow), (7, Parity::Even, 2, FlowControl::Software));
    }

    /// Live: NT_SERIAL_PTY=/dev/pts/N (one end of a socat pty pair) and
    /// NT_SERIAL_PEER=/dev/pts/M (the other end). Skipped without them.
    #[test]
    fn live_pty_pair() {
        let (Ok(a), Ok(b)) = (std::env::var("NT_SERIAL_PTY"), std::env::var("NT_SERIAL_PEER")) else { return };
        use std::io::{Read, Write};
        let mut pa = builder(&SerialConfig { path: a, ..cfg() }).unwrap().open().unwrap();
        let mut pb = builder(&SerialConfig { path: b, ..cfg() }).unwrap().open().unwrap();
        pa.write_all(b"hello\xff").unwrap();
        let mut got = Vec::new();
        let mut buf = [0u8; 64];
        for _ in 0..20 {
            if let Ok(n) = pb.read(&mut buf) {
                got.extend_from_slice(&buf[..n]);
            }
            if got.len() >= 6 {
                break;
            }
        }
        assert_eq!(got, b"hello\xff");
    }
}
