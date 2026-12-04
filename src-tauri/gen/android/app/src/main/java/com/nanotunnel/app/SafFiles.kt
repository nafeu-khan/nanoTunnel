package com.nanotunnel.app

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import java.io.FileInputStream
import java.io.FileNotFoundException

/**
 * Writes a downloaded file to where the user wants it on Android. Apps can't write to shared
 * storage by path there, so Rust downloads into the app's cache first and then hands the file
 * to one of these: a content:// URI from the system "save as" picker (Storage Access
 * Framework), or the public Downloads folder through MediaStore. Called over JNI
 * (src-tauri/src/android_jni.rs); proguard-rules.pro keeps the names.
 */
object SafFiles {
  /** Copies [path] into the document at [uri] (from ACTION_CREATE_DOCUMENT), replacing its content. */
  @JvmStatic
  fun copyToUri(ctx: Context, path: String, uri: String) {
    val resolver = ctx.applicationContext.contentResolver
    val target = Uri.parse(uri)
    // "wt" truncates; a few providers only know "w" (the picker just created the file, so it's empty anyway).
    val out = try {
      resolver.openOutputStream(target, "wt")
    } catch (e: FileNotFoundException) {
      resolver.openOutputStream(target, "w")
    } catch (e: IllegalArgumentException) {
      resolver.openOutputStream(target, "w")
    } ?: throw java.io.IOException("cannot open $uri for writing")
    out.use { o -> FileInputStream(path).use { it.copyTo(o, 256 * 1024) } }
  }

  /** Copies [path] into the public Downloads folder as [name]; returns the new item's URI. Android 10+. */
  @JvmStatic
  fun saveToDownloads(ctx: Context, path: String, name: String): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      throw UnsupportedOperationException("saving to Downloads needs Android 10 or later; pick a folder instead")
    }
    val resolver = ctx.applicationContext.contentResolver
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, name)
      put(MediaStore.MediaColumns.IS_PENDING, 1) // hidden from other apps until complete
    }
    val item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
      ?: throw java.io.IOException("could not create $name in Downloads")
    try {
      (resolver.openOutputStream(item, "w") ?: throw java.io.IOException("cannot write $name"))
        .use { o -> FileInputStream(path).use { it.copyTo(o, 256 * 1024) } }
      values.clear()
      values.put(MediaStore.MediaColumns.IS_PENDING, 0)
      resolver.update(item, values, null, null)
    } catch (e: Exception) {
      resolver.delete(item, null, null)
      throw e
    }
    return item.toString()
  }
}
