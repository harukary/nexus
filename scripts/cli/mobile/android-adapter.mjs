import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pngDimensions } from './simulator-adapter.mjs';

export function adbExecutable() {
  const home = String(process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? '').trim();
  const sdk = home ? path.join(home, 'platform-tools', 'adb') : '';
  if (sdk && fs.existsSync(sdk)) return sdk;
  const local = path.join(os.homedir(), 'Library/Android/sdk/platform-tools/adb');
  if (fs.existsSync(local)) return local;
  return 'adb';
}

function adb(args, options = {}) {
  try {
    return execFileSync(adbExecutable(), args, {
      timeout: 45000,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options
    });
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('ADB not installed. Run nexus mobile setup --platform android --install true.');
    throw new Error('ADB command failed (' + (error?.signal ?? error?.status ?? 'unknown') + '). Check the Android device and authorized debugging state.');
  }
}

export function listAndroidDevices() {
  let text;
  try {
    text = adb(['devices', '-l']);
  } catch (error) {
    if (error.message.includes('not installed')) return [];
    throw error;
  }
  return text.split(/\r?\n/).slice(1).map((line) => line.trim()).filter((line) => line && !line.startsWith('*')).map((line) => {
    const tokens = line.split(/\s+/);
    const id = tokens.shift();
    const state = tokens.shift() || 'unknown';
    const detail = Object.fromEntries(tokens.map((token) => {
      const n = token.indexOf(':');
      return n > 0 ? [token.slice(0, n), token.slice(n + 1)] : [token, ''];
    }));
    return {
      id,
      name: detail.model || id,
      platform: 'android',
      type: id.startsWith('emulator-') ? 'emulator' : 'real',
      state,
      backend: 'adb',
      runtime: detail.device || ''
    };
  });
}

function requireDevice(device) {
  if (device.state !== 'device') throw new Error('Android device is ' + device.state + '; approve debugging on the phone and check adb devices -l.');
}

function shell(device, args, options) {
  return adb(['-s', device.id, 'shell', ...args], options);
}

function int(raw, name) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('--' + name + ' must be a nonnegative integer');
  return n;
}

function orientation(device) {
  const value = shell(device, ['settings', 'get', 'system', 'user_rotation']).trim();
  return value === '1' || value === '3' ? 'landscape' : 'portrait';
}

function screenshot(device, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const buffer = adb(['-s', device.id, 'exec-out', 'screencap', '-p'], { encoding: 'buffer' });
  fs.writeFileSync(target, buffer);
  return pngDimensions(target);
}

function screenSize(device) {
  const raw = shell(device, ['wm', 'size']);
  const match = raw.match(/(\d+)x(\d+)/);
  if (!match) throw new Error('Unable to parse adb screen size');
  return { width: Number(match[1]), height: Number(match[2]), scale: 1 };
}

function elements(device) {
  shell(device, ['uiautomator', 'dump', '/sdcard/window.xml']);
  const xml = shell(device, ['cat', '/sdcard/window.xml']);
  const rows = [];
  const rx = /<node\s+([^>]*?)\/>/g;
  let node;
  while ((node = rx.exec(xml)) !== null && rows.length < 120) {
    const a = node[1];
    function attr(key) {
      return a.match(new RegExp('(?:^|\\s)' + key + '="([^"]*)"'))?.[1] ?? '';
    }
    const label = attr('text') || attr('content-desc');
    const identifier = attr('resource-id');
    if (!label && !identifier) continue;
    const bounds = attr('bounds').match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
    rows.push({
      label: label.slice(0, 260),
      ...(identifier ? { identifier } : {}),
      ...(bounds ? { rect: { x: Number(bounds[1]), y: Number(bounds[2]), width: Number(bounds[3]) - Number(bounds[1]), height: Number(bounds[4]) - Number(bounds[2]) } } : {})
    });
  }
  return rows;
}

export function runAndroid(command, device, flags, screenshotPath) {
  requireDevice(device);
  const result = { backend: 'adb', device };

  if (command === 'screenshot') return { ...result, status: 'saved', path: screenshotPath, ...screenshot(device, screenshotPath), coordinateSpace: 'image-pixels' };
  if (command === 'get-screen-size') return { ...result, screenSize: screenSize(device) };
  if (command === 'list-elements') return { ...result, elements: elements(device) };
  if (command === 'get-orientation') return { ...result, orientation: orientation(device) };
  if (command === 'set-orientation') {
    const value = String(flags.orientation ?? '').toLowerCase();
    if (!['portrait', 'landscape'].includes(value)) throw new Error('--orientation must be portrait|landscape');
    shell(device, ['settings', 'put', 'system', 'accelerometer_rotation', '0']);
    shell(device, ['settings', 'put', 'system', 'user_rotation', value === 'portrait' ? '0' : '1']);
    return { ...result, status: 'sent', orientation: value };
  }

  if (command === 'tap' || command === 'double-tap' || command === 'long-press') {
    const x = int(flags.x, 'x');
    const y = int(flags.y, 'y');
    if (command === 'long-press') {
      shell(device, ['input', 'swipe', String(x), String(y), String(x), String(y), String(int(flags['duration-ms'] ?? 700, 'duration-ms'))]);
    } else {
      shell(device, ['input', 'tap', String(x), String(y)]);
      if (command === 'double-tap') shell(device, ['input', 'tap', String(x), String(y)]);
    }
    return { ...result, status: 'sent', action: command, x, y };
  }
  if (command === 'swipe') {
    const direction = String(flags.direction ?? '').toLowerCase();
    if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('--direction must be up|down|left|right');
    const size = screenSize(device);
    const x = flags.x === undefined ? Math.floor(size.width / 2) : int(flags.x, 'x');
    const y = flags.y === undefined ? Math.floor(size.height / 2) : int(flags.y, 'y');
    const amount = int(flags.distance ?? Math.floor((direction === 'up' || direction === 'down' ? size.height : size.width) * 0.3), 'distance');
    const x2 = direction === 'right' ? Math.min(size.width, x + amount) : direction === 'left' ? Math.max(0, x - amount) : x;
    const y2 = direction === 'down' ? Math.min(size.height, y + amount) : direction === 'up' ? Math.max(0, y - amount) : y;
    shell(device, ['input', 'swipe', String(x), String(y), String(x2), String(y2), String(int(flags['duration-ms'] ?? 300, 'duration-ms'))]);
    return { ...result, status: 'sent', action: 'swipe', direction };
  }
  if (command === 'type') {
    const text = String(flags.text ?? '');
    if (/[^\x20-\x7E]/.test(text)) throw new Error('ADB input text supports ASCII only; choose an IME/clipboard-based input path for Unicode text.');
    if (/[;&|<>$`\\"'(){}\[\]*~#\n\r]/.test(text)) {
      throw new Error('ADB input text contains shell-sensitive characters; use an explicitly configured IME/clipboard input method.');
    }
    shell(device, ['input', 'text', text.replace(/ /g, '%s')]);
    if (String(flags.submit ?? 'false').toLowerCase() === 'true') shell(device, ['input', 'keyevent', 'KEYCODE_ENTER']);
    return { ...result, status: 'sent', action: 'type', submit: String(flags.submit ?? 'false') === 'true' };
  }
  if (command === 'press-button') {
    const map = { HOME: 'KEYCODE_HOME', BACK: 'KEYCODE_BACK', ENTER: 'KEYCODE_ENTER', VOLUME_UP: 'KEYCODE_VOLUME_UP', VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN' };
    const button = String(flags.button ?? '').toUpperCase();
    if (!map[button]) throw new Error('Unsupported Android button ' + button);
    shell(device, ['input', 'keyevent', map[button]]);
    return { ...result, status: 'sent', action: 'press-button', button };
  }
  if (command === 'launch-app' || command === 'terminate-app') {
    const bundle = String(flags.package ?? '').trim();
    if (!bundle) throw new Error('--package is required');
    if (command === 'terminate-app') shell(device, ['am', 'force-stop', bundle]);
    else shell(device, ['monkey', '-p', bundle, '-c', 'android.intent.category.LAUNCHER', '1']);
    return { ...result, status: command === 'launch-app' ? 'launched' : 'terminated', packageName: bundle };
  }
  if (command === 'install-app') {
    const filename = String(flags.path ?? '').trim();
    if (!filename) throw new Error('--path is required');
    adb(['-s', device.id, 'install', '-r', path.resolve(filename)], { timeout: 120000 });
    return { ...result, status: 'installed', path: path.resolve(filename) };
  }
  if (command === 'uninstall-app') {
    const bundle = String(flags.package ?? '').trim();
    if (!bundle) throw new Error('--package is required');
    shell(device, ['pm', 'uninstall', bundle]);
    return { ...result, status: 'uninstalled', bundleId: bundle };
  }
  if (command === 'open-url') {
    const url = String(flags.url ?? '').trim();
    if (!url) throw new Error('--url is required');
    shell(device, ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', url]);
    return { ...result, status: 'opened', url };
  }
  if (command === 'list-apps') {
    const resultText = shell(device, ['cmd', 'package', 'query-activities', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER']);
    const apps = [...new Set(resultText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('packageName=')).map((line) => line.slice('packageName='.length)))].map((packageName) => ({ packageName }));
    return { ...result, apps };
  }
  throw new Error('Android ADB does not support mobile ' + command + ' through the standard CLI');
}
