export function findTailscaleBin(): string | null;
export function inspectTailscaleServeState(input: {
  statusJson: Record<string, unknown>;
  serveJson: Record<string, unknown>;
  localPort: number;
}): {
  backendState: string;
  connected: boolean;
  fqdn: string;
  usedPorts: number[];
  existingOrigin: string | null;
  existingPort: number | null;
  suggestedPort: number | null;
  suggestedOrigin: string | null;
};
export function chooseServePort(usedPorts: Set<number> | number[]): number | null;
export function computeReedSolomonEcc(data: number[], degree: number): number[];
export function qrFormatBits(ecl: "L" | "M", mask: number): number;
export function encodeQrMatrix(text: string): {
  version: number;
  ecl: "L" | "M";
  mask: number;
  size: number;
  modules: boolean[][];
};
export function renderTerminalQr(text: string, options?: { darkTerminal?: boolean }): string;
export function resolveLocalPairingOrigin(baseUrl: string): string;
export function verifyPairingOrigin(input: {
  origin: string;
  localBaseUrl: string;
}): Promise<{ ok: true; serverId: string } | { ok: false; reason: string }>;
