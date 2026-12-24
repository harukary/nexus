import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { applyImagePasteToMainActivity } = require("../plugins/with-image-paste.js") as {
  applyImagePasteToMainActivity: (contents: string) => string;
};

const sampleMainActivity = `package com.harukary.nexus

import android.os.Build
import android.os.Bundle

import com.facebook.react.ReactActivity

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    setTheme(R.style.AppTheme)
    super.onCreate(null)
  }
}
`;

describe("with-image-paste config plugin", () => {
  it("injects receive-content image paste handling and preserves Kotlin interpolation", () => {
    const output = applyImagePasteToMainActivity(sampleMainActivity);

    expect(output).toContain("import androidx.core.view.ViewCompat");
    expect(output).toContain("import android.view.inputmethod.InputMethodManager");
    expect(output).toContain("super.onCreate(null)\n    installNexusImagePasteObserver()");
    expect(output).toContain("ViewCompat.setOnReceiveContentListener(view, nexusAcceptedImageMimes)");
    expect(output).toContain("restartInput(view)");
    expect(output).toContain("override fun onDestroy()");
    expect(output).toContain('return "pasted-${System.currentTimeMillis()}.$ext"');
    expect(output).toContain('"image/jpg" -> "image/jpeg"');
    expect(output).toContain("contentResolver.openInputStream(uri)");
    expect(output).toContain("emitter.emit(\"nexusImagePaste\", map)");

    // Ensure opening stream happens before spawning background thread so temporary IME URI grants are valid.
    expect(output.indexOf("contentResolver.openInputStream(uri)")).toBeLessThan(output.indexOf("Thread {"));
  });

  it("is idempotent when applied multiple times", () => {
    const first = applyImagePasteToMainActivity(sampleMainActivity);
    const second = applyImagePasteToMainActivity(first);
    expect(second).toBe(first);
    expect(first.match(/installNexusImagePasteObserver\(\)/g)).toHaveLength(2); // call + definition
  });

  it("throws when super.onCreate(null) is missing", () => {
    const broken = sampleMainActivity.replace("super.onCreate(null)", "super.onCreate(savedInstanceState)");
    expect(() => applyImagePasteToMainActivity(broken)).toThrow("Cannot locate super.onCreate(null)");
  });
});
