//! Saved passwords / key passphrases, kept in the operating system's own
//! credential store, never in the app's files.

const SERVICE: &str = "com.ops.workstation";

#[cfg(not(mobile))]
mod imp {
    use super::SERVICE;
    use keyring::Entry;

    pub fn available() -> bool {
        Entry::store_status().is_ok()
    }
    pub fn get(id: &str) -> Result<Option<String>, String> {
        match Entry::new(SERVICE, id).and_then(|e| e.get_password()) {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn set(id: &str, secret: &str) -> Result<(), String> {
        Entry::new(SERVICE, id).and_then(|e| e.set_password(secret)).map_err(|e| e.to_string())
    }
    pub fn delete(id: &str) -> Result<(), String> {
        match Entry::new(SERVICE, id).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(mobile)]
mod imp {
    pub fn available() -> bool {
        let _ = super::SERVICE;
        false
    }
    pub fn get(_: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    pub fn set(_: &str, _: &str) -> Result<(), String> {
        Err("saving credentials is not supported on this platform yet".into())
    }
    pub fn delete(_: &str) -> Result<(), String> {
        Ok(())
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn secrets_available() -> Result<bool, String> {
    blocking(|| Ok(imp::available())).await
}

#[tauri::command]
pub async fn secret_get(server_id: String) -> Result<Option<String>, String> {
    blocking(move || imp::get(&server_id)).await
}

#[tauri::command]
pub async fn secret_set(server_id: String, secret: String) -> Result<(), String> {
    blocking(move || imp::set(&server_id, &secret)).await
}

#[tauri::command]
pub async fn secret_delete(server_id: String) -> Result<(), String> {
    blocking(move || imp::delete(&server_id)).await
}
