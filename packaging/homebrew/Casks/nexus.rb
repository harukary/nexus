cask "nexus" do
  version "0.2.0"
  sha256 "f889291496472354912d663ff3b2a46ee09ec59570cb026e9940cd87626f8ec1"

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
