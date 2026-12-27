cask "nexus" do
  version "0.1.2"
  sha256 "bc0b93c873feae30045824155dd6174a699d72aa58eaaceff90b90b19e1d42a8"

  url "https://github.com/harukary/nexus/releases/download/v#{version}/Nexus-Desktop-mac-arm64.dmg",
      verified: "github.com/harukary/nexus/"
  name "HARUKARY Nexus"
  desc "Meta-harness for Codex, Claude Code, Antigravity, and OpenCode"
  homepage "https://nexus.harukary.com/"

  depends_on arch: :arm64
  depends_on macos: ">= :sonoma"

  app "Nexus Desktop.app"

  zap trash: [
    "~/Library/Application Support/Nexus Desktop",
    "~/Library/Caches/com.electron.nexus-desktop",
    "~/Library/Caches/com.electron.nexus-desktop.ShipIt",
    "~/Library/Preferences/com.electron.nexus-desktop.plist",
  ]
end
