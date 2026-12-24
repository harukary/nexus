const { withMainActivity } = require("expo/config-plugins");

const MARKER = "/* nexus-image-paste */";
const ON_CREATE_SUPER = /^([ \t]*)super\.onCreate\(null\)[ \t]*$/m;

const IMPORTS = [
  "import android.content.Context",
  "import android.database.Cursor",
  "import android.net.Uri",
  "import android.provider.OpenableColumns",
  "import android.util.Base64",
  "import android.view.View",
  "import android.view.ViewGroup",
  "import android.view.ViewTreeObserver",
  "import android.view.inputmethod.InputMethodManager",
  "import android.widget.EditText",
  "import androidx.core.view.ViewCompat",
  "import com.facebook.react.ReactApplication",
  "import com.facebook.react.bridge.Arguments",
  "import com.facebook.react.modules.core.DeviceEventManagerModule",
  "import java.io.ByteArrayOutputStream",
  "import java.util.WeakHashMap"
];

const HELPER_BODY = `
  ${MARKER}
  private val nexusImagePasteViews = WeakHashMap<EditText, Boolean>()
  private var nexusImagePasteLayoutListener: ViewTreeObserver.OnGlobalLayoutListener? = null
  private val nexusAcceptedImageMimes = arrayOf("image/png", "image/jpeg", "image/webp", "image/gif", "image/*")
  private val nexusMaxPasteBytes = 25 * 1024 * 1024

  private fun installNexusImagePasteObserver() {
    val root = window?.decorView ?: return
    attachNexusImagePasteListeners(root)
    if (nexusImagePasteLayoutListener != null) return
    val listener = ViewTreeObserver.OnGlobalLayoutListener {
      attachNexusImagePasteListeners(root)
    }
    nexusImagePasteLayoutListener = listener
    root.viewTreeObserver.addOnGlobalLayoutListener(listener)
  }

  override fun onDestroy() {
    val listener = nexusImagePasteLayoutListener
    if (listener != null) {
      window?.decorView?.viewTreeObserver?.let { observer ->
        if (observer.isAlive) observer.removeOnGlobalLayoutListener(listener)
      }
      nexusImagePasteLayoutListener = null
    }
    nexusImagePasteViews.clear()
    super.onDestroy()
  }

  private fun attachNexusImagePasteListeners(view: View) {
    if (view is EditText && !nexusImagePasteViews.containsKey(view)) {
      nexusImagePasteViews[view] = true
      ViewCompat.setOnReceiveContentListener(view, nexusAcceptedImageMimes) { _, payload ->
        val split = payload.partition { item -> item.uri != null }
        val uriContent = split.first
        val remaining = split.second
        if (uriContent != null) {
          val clip = uriContent.clip
          for (i in 0 until clip.itemCount) {
            val uri = clip.getItemAt(i).uri ?: continue
            emitNexusPastedImage(uri)
          }
        }
        remaining
      }
      if (view.isFocused) {
        (getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)?.restartInput(view)
      }
    } else if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        attachNexusImagePasteListeners(view.getChildAt(i))
      }
    }
  }

  private fun resolveNexusUriDisplayName(uri: Uri, mimeType: String): String {
    var cursor: Cursor? = null
    try {
      cursor = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
      if (cursor != null && cursor.moveToFirst()) {
        val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (index >= 0) {
          val name = cursor.getString(index)
          if (!name.isNullOrBlank()) return name
        }
      }
    } catch (_: Throwable) {
      // Fallback to generated name below.
    } finally {
      cursor?.close()
    }
    val ext = when (mimeType) {
      "image/jpeg" -> "jpg"
      "image/webp" -> "webp"
      "image/gif" -> "gif"
      else -> "png"
    }
    return "pasted-\${System.currentTimeMillis()}.\$ext"
  }

  private fun emitNexusPastedImage(uri: Uri) {
    val reactContext = (application as? ReactApplication)?.reactHost?.currentReactContext ?: return
    val emitter = reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
    // Resolve MIME type, display name, and open the stream synchronously while
    // the IME's temporary URI read permission is still granted.
    val rawMime = try {
      (contentResolver.getType(uri) ?: "image/png").substringBefore(";").trim().lowercase()
    } catch (_: Throwable) {
      "image/png"
    }
    val mimeType = when (rawMime) {
      "image/png", "image/jpeg", "image/webp", "image/gif" -> rawMime
      "image/jpg" -> "image/jpeg"
      else -> {
        val map = Arguments.createMap()
        map.putString("error", "unsupported_type")
        emitter.emit("nexusImagePaste", map)
        return
      }
    }
    val fileName = resolveNexusUriDisplayName(uri, mimeType)
    val input = try {
      contentResolver.openInputStream(uri)
    } catch (_: Throwable) {
      null
    }
    if (input == null) {
      val map = Arguments.createMap()
      map.putString("error", "unreadable")
      emitter.emit("nexusImagePaste", map)
      return
    }
    Thread {
      try {
        val bytes = input.use { stream ->
          val out = ByteArrayOutputStream()
          val buffer = ByteArray(16 * 1024)
          var total = 0
          while (true) {
            val read = stream.read(buffer)
            if (read <= 0) break
            total += read
            if (total > nexusMaxPasteBytes) {
              val map = Arguments.createMap()
              map.putString("error", "too_large")
              emitter.emit("nexusImagePaste", map)
              return@Thread
            }
            out.write(buffer, 0, read)
          }
          out.toByteArray()
        }
        val map = Arguments.createMap()
        map.putString("fileName", fileName)
        map.putString("mimeType", mimeType)
        map.putString("contentBase64", Base64.encodeToString(bytes, Base64.NO_WRAP))
        emitter.emit("nexusImagePaste", map)
      } catch (_: Throwable) {
        val map = Arguments.createMap()
        map.putString("error", "unreadable")
        emitter.emit("nexusImagePaste", map)
      }
    }.start()
  }
`;

function applyImagePasteToMainActivity(contents) {
  if (contents.includes(MARKER)) return contents;
  if (!ON_CREATE_SUPER.test(contents)) {
    throw new Error("Cannot locate super.onCreate(null) in MainActivity.kt for image paste.");
  }

  let next = contents;
  const missingImports = IMPORTS.filter((line) => !next.includes(line));
  if (missingImports.length > 0) {
    const packageLine = /^package\s+[^\r\n]+/m;
    if (!packageLine.test(next)) {
      throw new Error("Cannot locate package declaration in MainActivity.kt for image paste.");
    }
    next = next.replace(packageLine, (line) => `${line}\n\n${missingImports.join("\n")}`);
  }

  next = next.replace(ON_CREATE_SUPER, (line, indent) => `${line}\n${indent}installNexusImagePasteObserver()`);

  const lastBrace = next.lastIndexOf("}");
  if (lastBrace < 0) {
    throw new Error("Cannot locate closing brace in MainActivity.kt for image paste.");
  }
  next = next.slice(0, lastBrace) + HELPER_BODY + "}\n";
  return next;
}

module.exports = (config) => withMainActivity(config, (next) => {
  if (next.modResults.language !== "kt") {
    throw new Error("Nexus image paste requires a Kotlin MainActivity.");
  }
  next.modResults.contents = applyImagePasteToMainActivity(next.modResults.contents);
  return next;
});
module.exports.applyImagePasteToMainActivity = applyImagePasteToMainActivity;
