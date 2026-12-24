package com.pghugx.app

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.Settings
import android.webkit.JavascriptInterface
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class DownloadDirBridge(private val activity: Activity) {
  @JavascriptInterface
  fun pickDirectory(): String {
    if (!DownloadStorageAccess.granted(activity)) {
      DownloadStorageAccess.request(activity)
      return ""
    }
    return DownloadDirPicker.pick(activity)
  }

  @JavascriptInterface
  fun hasStorageAccess(): Boolean = DownloadStorageAccess.granted(activity)

  @JavascriptInterface
  fun requestStorageAccess(): Boolean = DownloadStorageAccess.request(activity)

  @JavascriptInterface
  fun revealFile(path: String): String = DownloadReveal.open(activity, path)
}

object DownloadReveal {
  fun open(activity: Activity, path: String): String {
    return try {
      val file = File(path).canonicalFile
      if (!file.isFile) return "err:missing"
      val dataDir = File(activity.applicationInfo.dataDir).canonicalPath
      val external = Environment.getExternalStorageDirectory().canonicalPath
      if (!file.path.startsWith("$dataDir/") && !file.path.startsWith("$external/")) {
        return "err:forbidden"
      }
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      val view = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "video/mp4")
        clipData = ClipData.newRawUri(file.name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(view, file.name).apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.runOnUiThread {
        try {
          activity.startActivity(chooser)
        } catch (_: Throwable) {}
      }
      "ok"
    } catch (e: Throwable) {
      "err:" + (e.message ?: e.javaClass.simpleName)
    }
  }
}

object DownloadStorageAccess {
  fun granted(activity: Activity): Boolean {
    return if (Build.VERSION.SDK_INT >= 30) {
      Environment.isExternalStorageManager()
    } else {
      activity.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
        PackageManager.PERMISSION_GRANTED
    }
  }

  fun request(activity: Activity): Boolean {
    if (granted(activity)) return true
    activity.runOnUiThread {
      try {
        if (Build.VERSION.SDK_INT >= 30) {
          val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
            data = Uri.parse("package:${activity.packageName}")
          }
          activity.startActivity(intent)
        } else {
          activity.requestPermissions(arrayOf(android.Manifest.permission.WRITE_EXTERNAL_STORAGE), 7101)
        }
      } catch (_: Throwable) {
        try {
          activity.startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        } catch (_: Throwable) {}
      }
    }
    return granted(activity)
  }
}

object DownloadDirPicker {
  private val lock = Any()
  private var latch: CountDownLatch? = null
  private val result = AtomicReference("")

  fun pick(activity: Activity): String {
    val waiter: CountDownLatch
    synchronized(lock) {
      if (latch != null) return ""
      result.set("")
      waiter = CountDownLatch(1)
      latch = waiter
    }
    activity.runOnUiThread {
      try {
        activity.startActivity(Intent(activity, DownloadDirPickerActivity::class.java))
      } catch (_: Throwable) {
        complete("")
      }
    }
    waiter.await(120, TimeUnit.SECONDS)
    synchronized(lock) { latch = null }
    return result.get()
  }

  fun complete(path: String) {
    result.set(path)
    synchronized(lock) { latch }?.countDown()
  }

  fun treeUriToPath(uri: Uri): String? {
    if (!DocumentsContract.isTreeUri(uri)) return null
    val docId = try {
      DocumentsContract.getTreeDocumentId(uri)
    } catch (_: Throwable) {
      return null
    }
    val parts = docId.split(":", limit = 2)
    if (parts.size != 2 || !parts[0].equals("primary", ignoreCase = true)) return null
    val base = Environment.getExternalStorageDirectory().absolutePath.trimEnd('/')
    return if (parts[1].isEmpty()) base else "$base/${parts[1]}"
  }
}

class DownloadDirPickerActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (savedInstanceState != null) return
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
      addFlags(
        Intent.FLAG_GRANT_READ_URI_PERMISSION or
          Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
          Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION,
      )
    }
    try {
      startActivityForResult(intent, 1)
    } catch (_: Throwable) {
      DownloadDirPicker.complete("")
      finish()
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    var path = ""
    val uri = data?.data
    if (requestCode == 1 && resultCode == RESULT_OK && uri != null) {
      try {
        contentResolver.takePersistableUriPermission(
          uri,
          Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
      } catch (_: Throwable) {}
      path = DownloadDirPicker.treeUriToPath(uri).orEmpty()
    }
    DownloadDirPicker.complete(path)
    finish()
  }
}
