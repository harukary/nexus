// Held back from the signed public release only (scripts/package-mac.sh --release
// sets the variable); development builds keep Bots.
export const botsEnabled = import.meta.env?.VITE_NEXUS_RELEASE !== "1";
