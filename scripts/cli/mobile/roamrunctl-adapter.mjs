import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { callRoamRunCtl } from './roamrunctl-session.mjs';

// The standalone Rust CLI owns pairing keys. No RoamRun.app, Xcode or
// user-specific installation path is part of this backend.
export function roamRunCtlExecutable() {
  const name = String(process.env.NEXUS_MOBILE_ROAMRUNCTL_COMMAND ?? 'roamrunctl').trim();
  if (!name) return null;
  if (name.includes(path.sep)) return fs.existsSync(name) ? name : null;
  const found = spawnSync('which', [name], { encoding: 'utf8', timeout: 3000 });
  return found.status === 0 ? found.stdout.trim() || null : null;
}

function invoke(command, args, timeout = 30000) {
  const executable = roamRunCtlExecutable();
  if (!executable) throw new Error('Standalone roamrunctl CLI is not installed. Run nexus mobile setup --platform ios-device --install true.');
  try {
    return execFileSync(executable, [command, ...args], {
      encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 * 8,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (error) {
    const reason = error?.signal ? 'signal ' + error.signal : 'exit ' + (error?.status ?? 'unknown');
    throw new Error('roamrunctl ' + command + ' failed (' + reason + '). Check pairing, Wi-Fi and Tailscale; do not blindly retry mutations.');
  }
}

export function listRoamRunCtlDevices() {
  if (!roamRunCtlExecutable()) return [];
  const output = invoke('devices', []);
  // The CLI deliberately uses a human-readable line: "name<TAB>pairing custody".
  // Nothing here verifies the device is online; only a look can prove that.
  return output.split(/\r?\n/).filter((line) => line.includes('\t')).map((line) => {
    const [name, detail] = line.split('\t', 2);
    if (!name?.trim()) return null;
    return {
      id: 'roamrunctl:' + name,
      name,
      platform: 'ios',
      type: 'real',
      backend: 'roamrunctl',
      roamrunName: name,
      state: 'paired',
      deviceControl: 'paired',
      xcodeReady: false,
      keyProtection: detail?.includes('passphrase') ? 'passphrase' : detail?.includes('kept by') ? 'remote-signer' : 'owner-only-file'
    };
  }).filter(Boolean);
}

function number(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('roamrunctl requires a nonnegative integer for --' + name);
  return n;
}

function lookId(flags, required = true) {
  const id = String(flags['look-id'] ?? '').trim();
  if (!id && required) throw new Error('roamrunctl requires --look-id from the latest mobile screenshot (valid for 60 seconds)');
  if (id && (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new Error('Invalid --look-id');
  return id ? Number(id) : null;
}

function textOf(result) {
  return (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

async function look(device) {
  const response = await callRoamRunCtl('look', { device });
  const text = textOf(response);
  const match = text.match(/(\d+)\s*x\s*(\d+),?\s*look\s+(\d+)/);
  const image = (response.content ?? []).find((c) => c.type === 'image' && c.data);
  if (!match || !image || image.mimeType !== 'image/jpeg') {
    throw new Error('roamrunctl MCP look returned an unexpected screenshot response');
  }
  return {
    bytes: Buffer.from(image.data, 'base64'),
    width: Number(match[1]), height: Number(match[2]), lookId: match[3]
  };
}

function saveLook(capture, outputPath) {
  const target = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const ext = path.extname(target).toLowerCase();
  if (ext !== '.jpg' && ext !== '.jpeg' && ext !== '.png') {
    throw new Error('RoamRunCTL screenshot path must end in .jpg, .jpeg or .png');
  }
  if (ext === '.png') {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-roamrunctl-image-'));
    try {
      const temporary = path.join(folder, 'capture.jpg');
      fs.writeFileSync(temporary, capture.bytes, { mode: 0o600 });
      execFileSync('sips', ['-s', 'format', 'png', temporary, '--out', target], {
        timeout: 30000, stdio: 'ignore'
      });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  } else {
    fs.writeFileSync(target, capture.bytes, { mode: 0o600 });
  }
  fs.chmodSync(target, 0o600);
  return target;
}

export async function runViaRoamRunCtl(command, device, flags, screenshotPath) {
  if (!roamRunCtlExecutable()) throw new Error('roamrunctl is missing. Run nexus mobile setup --platform ios-device --install true; the owner must pair at a terminal.');
  const name = device.roamrunName;
  const result = { device, backend: 'roamrunctl' };

  if (command === 'screenshot' || command === 'get-screen-size') {
    const capture = await look(name);
    if (command === 'screenshot') {
      const saved = saveLook(capture, screenshotPath);
      return { ...result, status: 'saved', path: saved, width: capture.width, height: capture.height, lookId: capture.lookId, coordinateSpace: 'image-pixels' };
    }
    return { ...result, screenSize: { width: capture.width, height: capture.height, scale: 1 }, lookId: capture.lookId };
  }
  if (command === 'tap') {
    const id = lookId(flags);
    const x = number(flags.x, 'x');
    const y = number(flags.y, 'y');
    await callRoamRunCtl('tap', { device: name, look: id, x, y });
    return { ...result, status: 'sent', action: 'tap', x, y, lookId: String(id) };
  }
  if (command === 'swipe') {
    const id = lookId(flags);
    const direction = String(flags.direction ?? '').toLowerCase();
    if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('--direction must be up|down|left|right');
    if (flags.x === undefined || flags.y === undefined) throw new Error('roamrunctl swipe requires --x and --y from the captured screen');
    const x1 = number(flags.x, 'x'), y1 = number(flags.y, 'y');
    const distance = number(flags.distance ?? 250, 'distance');
    const milliseconds = number(flags['duration-ms'] ?? 300, 'duration-ms');
    if (milliseconds < 50 || milliseconds > 5000) throw new Error('swipe --duration-ms must be 50..5000');
    const x2 = direction === 'right' ? x1 + distance : direction === 'left' ? Math.max(0, x1 - distance) : x1;
    const y2 = direction === 'down' ? y1 + distance : direction === 'up' ? Math.max(0, y1 - distance) : y1;
    await callRoamRunCtl('swipe', { device: name, look: id, x1, y1, x2, y2, milliseconds });
    return { ...result, status: 'sent', action: 'swipe', lookId: String(id), direction };
  }
  if (command === 'type') {
    const id = lookId(flags);
    const value = String(flags.text ?? '');
    const submit = String(flags.submit ?? 'false').toLowerCase() === 'true';
    const method = /[^\x00-\x7f]/.test(value) ? 'paste' : 'type';
    if (method === 'paste' && submit) throw new Error('Unicode paste cannot submit; paste and submit as separate actions');
    await callRoamRunCtl(method, { device: name, look: id, text: value + (submit ? '\n' : '') });
    return { ...result, status: 'sent', action: 'type', method, lookId: String(id), submit };
  }
  if (command === 'press-button') {
    const button = String(flags.button ?? '').toUpperCase();
    const nameByButton = { HOME: 'home', LOCK: 'lock', VOLUME_UP: 'volume-up', VOLUME_DOWN: 'volume-down' };
    if (!Object.hasOwn(nameByButton, button)) throw new Error('roamrunctl supports HOME, LOCK, VOLUME_UP and VOLUME_DOWN only');
    await callRoamRunCtl('press', { device: name, button: nameByButton[button] });
    return { ...result, status: 'sent', action: 'press-button', button };
  }
  if (command === 'list-elements') {
    const response = await callRoamRunCtl('elements', { device: name, limit: 40 });
    return { ...result, elements: textOf(response).split(/\r?\n/).filter(Boolean).map((label) => ({ label })), positionsAvailable: false };
  }
  if (command === 'launch-app') {
    const bundle = String(flags.package ?? '').trim();
    if (!bundle) throw new Error('--package is required');
    await callRoamRunCtl('launch', { device: name, bundle });
    return { ...result, status: 'sent', action: 'launch-app', packageName: bundle };
  }
  if (command === 'install-app') {
    const filename = String(flags.path ?? '').trim();
    if (!filename) throw new Error('--path is required');
    const response = await callRoamRunCtl('install', { device: name, path: path.resolve(filename) });
    const info = textOf(response);
    const installId = info.match(/\binstall ([a-f0-9]{8,})\b/i)?.[1] ?? null;
    return { ...result, status: 'installing', action: 'install-app', installId, info };
  }
  if (command === 'install-status') {
    const id = String(flags['install-id'] ?? '').trim();
    const response = await callRoamRunCtl('install_status', { device: name, ...(id ? { install: id } : {}) });
    return { ...result, status: 'reported', action: 'install-status', info: textOf(response) };
  }
  throw new Error('Standalone roamrunctl does not implement mobile ' + command + '. No fallback or automatic replay is performed.');
}
