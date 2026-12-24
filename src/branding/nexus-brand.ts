// Handoff Monogram N — Type A, Mono Solid (64 × 64 master).
export const NEXUS_PRIMARY_PATH = "M14.5 17.9 Q14.5 14.5 17.9 14.5 L22.8 14.5 Q24.8 14.5 26 16.3 L49.5 45.6 Q49.5 49.5 46.1 49.5 L41.2 49.5 Q39.2 49.5 38 47.7 L24 29.225 L24 46.1 Q24 49.5 20.6 49.5 L17.9 49.5 Q14.5 49.5 14.5 46.1 Z";
export const NEXUS_SECONDARY_PATH = "M40 17.9 Q40 14.5 43.4 14.5 L46.1 14.5 Q49.5 14.5 49.5 17.9 L49.5 32.95 L40 22.31 Z";
const TINY_SECONDARY_PATH = "M40 17.9 Q40 14.5 43.4 14.5 L46.1 14.5 Q49.5 14.5 49.5 17.9 L49.5 32.44 L40 21.8 Z";

export function nexusMarkSvg(primary: string, secondary: string, scale = 1, tiny = false): string {
  return `<g transform="translate(32 32) scale(${scale}) translate(-32 -32)"><path d="${NEXUS_PRIMARY_PATH}" fill="${primary}"/><path d="${tiny ? TINY_SECONDARY_PATH : NEXUS_SECONDARY_PATH}" fill="${secondary}"/></g>`;
}

export function nexusPlateSvg(radius: number, tactile: boolean): string {
  if (!tactile) return `<rect width="64" height="64" rx="${radius}" fill="#181A1D"/>`;
  return `<defs><linearGradient id="nexus-plate" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#24272C"/><stop offset="100%" stop-color="#101214"/></linearGradient></defs><rect width="64" height="64" rx="${radius}" fill="url(#nexus-plate)"/><rect x="0.75" y="0.75" width="62.5" height="62.5" rx="${Math.max(0, radius - 0.5)}" fill="none" stroke="#FFFFFF" stroke-opacity="0.15" stroke-width="1.2"/>`;
}

export function nexusSvg(content: string, size: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}">${content}</svg>`;
}

export function nexusIconSvg(size: number, radius = 14, tiny = false): string {
  return nexusSvg(nexusPlateSvg(radius, !tiny) + nexusMarkSvg("#FFFFFF", "#C9D1D9", tiny ? 1.35 : 1, tiny), size);
}
