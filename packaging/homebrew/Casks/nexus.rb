cask "nexus" do
  version "0.2.1"
  sha256 "2c4aa3b8a439646a00ba04f2cc9a5f4a398ada73c91f95a61ec2a8dd8c0d5c40"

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
