//! Calls into the app's own Kotlin helpers (src-tauri/gen/android/app/src/main/java/com/nanotunnel/app/)
//! over JNI. Android only. Used for the Keystore-backed secret store and for writing downloads
//! through the Storage Access Framework / MediaStore.
//!
//! Plain JNI rather than a Tauri mobile plugin: the calls are synchronous, take a few strings,
//! and need no plugin project, permissions or JS bindings.

use jni::objects::{JClass, JObject, JString, JValue};
use jni::{JNIEnv, JavaVM};

/// Runs `f` with a JNI env attached to this thread and the activity (a `Context`).
/// Call from a blocking thread (`spawn_blocking`), never from the async runtime's workers.
fn with_env<T>(f: impl FnOnce(&mut JNIEnv, &JObject) -> jni::errors::Result<T>) -> Result<T, String> {
    let ctx = ndk_context::android_context();
    // SAFETY: tao stores the process's JavaVM and a global ref to the activity in ndk-context
    // before any app code runs; both stay valid for the life of the process.
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.map_err(|e| format!("JNI: {e}"))?;
    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };
    let mut env = vm.attach_current_thread().map_err(|e| format!("JNI attach: {e}"))?;
    match f(&mut env, &activity) {
        Ok(v) => Ok(v),
        Err(jni::errors::Error::JavaException) => Err(take_exception(&mut env)),
        Err(e) => Err(format!("JNI: {e}")),
    }
}

/// Clears the pending Java exception and returns its message (`Class: message`).
fn take_exception(env: &mut JNIEnv) -> String {
    let Ok(ex) = env.exception_occurred() else { return "Java exception".into() };
    let _ = env.exception_clear();
    let text = env
        .call_method(&ex, "toString", "()Ljava/lang/String;", &[])
        .and_then(|v| v.l())
        .and_then(|s| env.get_string(&JString::from(s)).map(String::from));
    let _ = env.exception_clear();
    text.unwrap_or_else(|_| "Java exception".into())
}

/// Loads one of our classes. `FindClass` on a native thread only sees the system class loader,
/// so go through the activity's loader, which knows the app's classes.
fn app_class<'a>(env: &mut JNIEnv<'a>, activity: &JObject, name: &str) -> jni::errors::Result<JClass<'a>> {
    let loader = env.call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
    let jname = env.new_string(name)?;
    let cls = env
        .call_method(&loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&jname)])?
        .l()?;
    Ok(JClass::from(cls))
}

/// Calls `static <method>(Context, String...)` on `com.nanotunnel.app.<class>`.
fn call_static<T>(
    class: &str,
    method: &str,
    sig: &str,
    args: &[&str],
    out: impl FnOnce(&mut JNIEnv, jni::objects::JValueOwned) -> jni::errors::Result<T>,
) -> Result<T, String> {
    with_env(|env, activity| {
        let cls = app_class(env, activity, &format!("com.nanotunnel.app.{class}"))?;
        let mut strs = Vec::with_capacity(args.len());
        for a in args {
            strs.push(env.new_string(a)?);
        }
        let mut jargs = vec![JValue::Object(activity)];
        jargs.extend(strs.iter().map(|s| JValue::Object(s)));
        let v = env.call_static_method(&cls, method, sig, &jargs)?;
        out(env, v)
    })
}

fn opt_string(env: &mut JNIEnv, v: jni::objects::JValueOwned) -> jni::errors::Result<Option<String>> {
    let o = v.l()?;
    if o.is_null() {
        return Ok(None);
    }
    Ok(Some(env.get_string(&JString::from(o))?.into()))
}

// ------------------------------------------------------------------ SecureStore.kt

const CTX: &str = "Landroid/content/Context;";
const STR: &str = "Ljava/lang/String;";

pub fn secure_available() -> bool {
    call_static("SecureStore", "available", &format!("({CTX})Z"), &[], |_, v| v.z()).unwrap_or_else(|e| {
        tracing::warn!("secure storage: {e}");
        false
    })
}

pub fn secure_get(id: &str) -> Result<Option<String>, String> {
    call_static("SecureStore", "get", &format!("({CTX}{STR}){STR}"), &[id], opt_string)
}

pub fn secure_set(id: &str, secret: &str) -> Result<(), String> {
    call_static("SecureStore", "set", &format!("({CTX}{STR}{STR})V"), &[id, secret], |_, v| v.v())
}

pub fn secure_delete(id: &str) -> Result<(), String> {
    call_static("SecureStore", "delete", &format!("({CTX}{STR})V"), &[id], |_, v| v.v())
}

// ------------------------------------------------------------------ SafFiles.kt

/// Copies a local file into a `content://` document (from the system "save as" picker).
pub fn copy_to_uri(path: &str, uri: &str) -> Result<(), String> {
    call_static("SafFiles", "copyToUri", &format!("({CTX}{STR}{STR})V"), &[path, uri], |_, v| v.v())
}

/// Copies a local file into the public Downloads folder; returns the new item's URI.
pub fn save_to_downloads(path: &str, name: &str) -> Result<String, String> {
    call_static("SafFiles", "saveToDownloads", &format!("({CTX}{STR}{STR}){STR}"), &[path, name], |env, v| {
        opt_string(env, v).map(Option::unwrap_or_default)
    })
}
