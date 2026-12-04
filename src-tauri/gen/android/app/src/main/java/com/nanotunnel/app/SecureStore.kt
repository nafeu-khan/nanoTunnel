package com.nanotunnel.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Saved passwords / key passphrases on Android (the desktop builds use the OS keychain).
 *
 * An AES-256-GCM key lives in the AndroidKeyStore (hardware-backed where the phone has it, and
 * never readable by the app itself); SharedPreferences only ever hold the encrypted values.
 * Called from Rust over JNI (src-tauri/src/android_jni.rs), so the names and signatures here
 * are an API: keep them in step with secrets.rs. proguard-rules.pro keeps them from being renamed.
 */
object SecureStore {
  private const val TAG = "nanoTunnel"
  private const val ALIAS = "nanotunnel-secrets"
  private const val PREFS = "nanotunnel_secrets"
  private const val IV_LEN = 12
  private const val TAG_BITS = 128

  private fun key(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(
      KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return gen.generateKey()
  }

  private fun prefs(ctx: Context) = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  @JvmStatic
  fun available(ctx: Context): Boolean =
    try {
      key()
      true
    } catch (e: Exception) {
      Log.w(TAG, "secure storage unavailable", e)
      false
    }

  @JvmStatic
  fun get(ctx: Context, id: String): String? {
    val stored = prefs(ctx).getString(id, null) ?: return null
    return try {
      val raw = Base64.decode(stored, Base64.NO_WRAP)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, raw, 0, IV_LEN))
      // The id is bound in as associated data, so a value copied under another id won't decrypt.
      cipher.updateAAD(id.toByteArray(Charsets.UTF_8))
      String(cipher.doFinal(raw, IV_LEN, raw.size - IV_LEN), Charsets.UTF_8)
    } catch (e: Exception) {
      // The keystore key is gone (e.g. app data restored from a backup onto another phone, where
      // the key never travels): the value can never be read again. Drop it; the app asks instead.
      Log.w(TAG, "saved secret for $id is unreadable, removing it", e)
      prefs(ctx).edit().remove(id).commit()
      null
    }
  }

  @JvmStatic
  fun set(ctx: Context, id: String, secret: String) {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key()) // the keystore picks a fresh random IV
    cipher.updateAAD(id.toByteArray(Charsets.UTF_8))
    val ct = cipher.doFinal(secret.toByteArray(Charsets.UTF_8))
    val iv = cipher.iv
    check(iv.size == IV_LEN) { "unexpected IV length ${iv.size}" }
    val value = Base64.encodeToString(iv + ct, Base64.NO_WRAP)
    // commit, not apply: the caller is told "saved" only once it is on disk.
    if (!prefs(ctx).edit().putString(id, value).commit()) throw java.io.IOException("could not write secure preferences")
  }

  @JvmStatic
  fun delete(ctx: Context, id: String) {
    if (!prefs(ctx).edit().remove(id).commit()) throw java.io.IOException("could not write secure preferences")
  }
}
