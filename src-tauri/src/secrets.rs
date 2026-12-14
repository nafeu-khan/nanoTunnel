//! Saved passwords / key passphrases, kept in the operating system's own
//! credential store, never in the app's files (on Android: encrypted with an
//! AndroidKeyStore key, see `imp` below).

const SERVICE: &str = "com.nanotunnel.app";
/// Service name used before the rename (the old bundle id). Entries found there
/// are moved to [`SERVICE`] on first read; delete removes both.
#[cfg_attr(mobile, allow(dead_code))]
const LEGACY_SERVICE: &str = "com.ops.workstation";

#[cfg(not(mobile))]
mod imp {
    use super::{LEGACY_SERVICE, SERVICE};
    use keyring::Entry;

    pub fn available() -> bool {
        Entry::store_status().is_ok()
    }
    fn get_in(service: &str, id: &str) -> Result<Option<String>, String> {
        match Entry::new(service, id).and_then(|e| e.get_password()) {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn delete_in(service: &str, id: &str) -> Result<(), String> {
        match Entry::new(service, id).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn get(id: &str) -> Result<Option<String>, String> {
        if let Some(s) = get_in(SERVICE, id)? {
            return Ok(Some(s));
        }
        // Saved by a version from before the rename: move it under the new service name.
        let Ok(Some(s)) = get_in(LEGACY_SERVICE, id) else { return Ok(None) };
        match set(id, &s) {
            Ok(()) => {
                if let Err(e) = delete_in(LEGACY_SERVICE, id) {
                    tracing::warn!("keychain: migrated secret {id}, but removing the old entry failed: {e}");
                } else {
                    tracing::info!("keychain: migrated secret {id} from {LEGACY_SERVICE} to {SERVICE}");
                }
            }
            Err(e) => tracing::warn!("keychain: could not migrate secret {id} from {LEGACY_SERVICE}: {e}"),
        }
        Ok(Some(s))
    }
    pub fn set(id: &str, secret: &str) -> Result<(), String> {
        Entry::new(SERVICE, id).and_then(|e| e.set_password(secret)).map_err(|e| e.to_string())
    }
    pub fn delete(id: &str) -> Result<(), String> {
        let legacy = delete_in(LEGACY_SERVICE, id);
        delete_in(SERVICE, id)?;
        legacy
    }
}

/// Android: no keychain service, so an AndroidKeyStore AES-GCM key encrypts the values and
/// SharedPreferences store them (SecureStore.kt, reached over JNI). There is no legacy
/// service to migrate from: older Android builds never saved anything.
#[cfg(target_os = "android")]
mod imp {
    use crate::android_jni as j;

    pub fn available() -> bool {
        let _ = super::SERVICE;
        j::secure_available()
    }
    pub fn get(id: &str) -> Result<Option<String>, String> {
        j::secure_get(id)
    }
    pub fn set(id: &str, secret: &str) -> Result<(), String> {
        j::secure_set(id, secret)
    }
    pub fn delete(id: &str) -> Result<(), String> {
        j::secure_delete(id)
    }
}

#[cfg(all(mobile, not(target_os = "android")))]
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

/// Blocking keychain access for other modules (sync.rs); call from a blocking thread.
pub(crate) fn get_now(id: &str) -> Result<Option<String>, String> {
    imp::get(id)
}
pub(crate) fn set_now(id: &str, secret: &str) -> Result<(), String> {
    imp::set(id, secret)
}
pub(crate) fn delete_now(id: &str) -> Result<(), String> {
    imp::delete(id)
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
