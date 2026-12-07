//! SSH engine: one multiplexed connection per server.

pub mod admin;
pub mod archive;
pub mod alerts;
pub mod authkeys;
pub mod broadcast;
pub mod cron;
pub mod docker;
mod error;
pub mod files;
pub mod ftp;
pub mod hostkey;
pub mod logs;
pub mod monitor;
pub mod nthome;
pub mod persist;
pub mod procs;
mod session;
pub mod ssh_config;
pub mod sudo;
pub mod sysinfo;
pub mod terminal;
pub mod tunnel;

pub use error::{Error, Result};
pub use hostkey::{HostKeyInfo, HostKeyPrompt};
pub use monitor::{spawn_monitor, MonitorConfig, MonitorEvent, MonitorHandle, PollMode, Tier};
pub use session::{Auth, ConnectOptions, SshSession};
pub use terminal::{Terminal, TerminalEvent, TerminalInput};
