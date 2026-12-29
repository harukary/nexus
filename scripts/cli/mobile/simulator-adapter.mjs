import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

function run(cmd, args, options = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024, ...options });
  } catch (error) {
    const reason = error?.signal ? 'signal ' + error.signal : 'exit ' + (error?.status ?? 'unknown');
    throw new Error(cmd + ' failed (' + reason + ') for command ' + args[0] + '. Inspect the device and setup prerequisites.');
  }
}

function simctl(args) {
  return run('/usr/bin/xcrun', ['simctl', ...args]);
}

export function commandExists(command) {
  const result = spawnSync('which', [command], { encoding: 'utf8', timeout: 3000 });
  return result.status === 0;
}

export function listSimulators() {
  if (process.platform !== 'darwin' || !commandExists('xcrun')) return [];
  let json;
  try {
    json = JSON.parse(simctl(['list', 'devices', 'available', '--json']));
  } catch {
    return [];
  }
  return Object.entries(json.devices ?? {}).flatMap(([runtime, devices]) =>
    devices.filter((item) => item.isAvailable).map((item) => ({
      id: item.udid,
      name: item.name,
      platform: 'ios',
      type: 'simulator',
      backend: 'simctl',
      runtime,
      state: item.state
    }))
  );
}

export function pngDimensions(filename) {
  const bytes = fs.readFileSync(filename);
  if (bytes.length < 24 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') {
    throw new Error('Screenshot file is not a valid PNG');
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function getImage(device, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  simctl(['io', device.id, 'screenshot', target]);
  return pngDimensions(target);
}

function getImageSize(device) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-simulator-size-'));
  try {
    return getImage(device, path.join(dir, 'screen.png'));
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
}

function number(value, name, fallback) {
  const raw = value ?? fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error('--' + name + ' must be a nonnegative number');
  return n;
}

function appId(flags, config) {
  const value = String(flags.package ?? config.appBundleId ?? '').trim();
  if (!value) throw new Error('Maestro action requires --package <bundle-id> or repo-local ios.app_bundle_id');
  return value;
}

function point(x, y, image) {
  const px = Math.min(100, Math.max(0, x * 100 / image.width));
  const py = Math.min(100, Math.max(0, y * 100 / image.height));
  // Maestro 2.4 parses percentage coordinates as integers, not decimals.
  return JSON.stringify(Math.round(px) + '%,' + Math.round(py) + '%');
}

function yamlText(value) {
  const text = String(value);
  if (text.includes('${')) throw new Error('Maestro variable interpolation is not allowed in direct text input');
  return JSON.stringify(text);
}

// Maestro's longPressOn has no duration property, so hold with a swipe that does not move.
export function longPressStatements(target, durationMs) {
  return ['- swipe:', '    start: ' + target, '    end: ' + target, '    duration: ' + Math.round(number(durationMs, 'duration-ms', 900))];
}

function maestroFlow(device, app, commands) {
  if (!commandExists('maestro')) throw new Error('Maestro is required for interactive iOS Simulator commands; run nexus mobile setup --platform ios-simulator --install true.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mobile-maestro-'));
  try {
    const file = path.join(dir, 'action.yaml');
    fs.writeFileSync(file, 'appId: ' + yamlText(app) + '\n---\n' + commands.join('\n') + '\n');
    run('maestro', ['--udid', device.id, 'test', '--no-ansi', file], { timeout: 150000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function simulatorElements(device) {
  if (!commandExists('maestro')) throw new Error('Maestro is required for iOS Simulator hierarchy');
  const output = run('maestro', ['--udid', device.id, 'hierarchy', '--no-ansi'], { timeout: 100000 });
  const jsonStart = output.indexOf('{');
  if (jsonStart < 0) throw new Error('Maestro hierarchy did not provide a JSON tree');
  const root = JSON.parse(output.slice(jsonStart));
  const elements = [];
  function walk(node) {
    if (!node || typeof node !== 'object' || elements.length >= 120) return;
    const attr = node.attributes ?? {};
    const label = [attr.accessibilityText, attr.text, attr.title, attr.value, attr.hintText].find((x) => typeof x === 'string' && x.trim()) ?? '';
    const identifier = String(attr['resource-id'] ?? '').trim();
    const bounds = String(attr.bounds ?? '');
    const match = bounds.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
    if (label || identifier) {
      elements.push({
        label: String(label).slice(0, 260),
        ...(identifier ? { identifier } : {}),
        ...(match ? { rect: { x: Number(match[1]), y: Number(match[2]), width: Number(match[3]) - Number(match[1]), height: Number(match[4]) - Number(match[2]) } } : {})
      });
    }
    for (const child of node.children ?? []) walk(child);
  }
  walk(root);
  return elements;
}

function interaction(command, device, flags, config) {
  const app = appId(flags, config);
  const image = ['tap', 'double-tap', 'long-press', 'swipe'].includes(command) ? getImageSize(device) : null;
  let statements;
  if (command === 'tap' || command === 'double-tap' || command === 'long-press') {
    const x = number(flags.x, 'x');
    const y = number(flags.y, 'y');
    const selector = '    point: ' + point(x, y, image);
    if (command === 'tap') statements = ['- tapOn:', selector];
    if (command === 'double-tap') statements = ['- doubleTapOn:', selector];
    if (command === 'long-press') statements = longPressStatements(point(x, y, image), flags['duration-ms']);
  } else if (command === 'swipe') {
    const direction = String(flags.direction ?? '').toUpperCase();
    if (!['UP', 'DOWN', 'LEFT', 'RIGHT'].includes(direction)) throw new Error('--direction must be up|down|left|right');
    const x = number(flags.x, 'x', Math.floor(image.width / 2));
    const y = number(flags.y, 'y', Math.floor(image.height / 2));
    const distance = number(flags.distance, 'distance', Math.floor((direction === 'UP' || direction === 'DOWN' ? image.height : image.width) * 0.4));
    const endX = direction === 'RIGHT' ? x + distance : direction === 'LEFT' ? x - distance : x;
    const endY = direction === 'DOWN' ? y + distance : direction === 'UP' ? y - distance : y;
    statements = ['- swipe:', '    start: ' + point(x, y, image), '    end: ' + point(endX, endY, image), '    duration: ' + number(flags['duration-ms'], 'duration-ms', 350)];
  } else if (command === 'type') {
    statements = ['- inputText: ' + yamlText(flags.text ?? '')];
    if (String(flags.submit ?? 'false') === 'true') statements.push('- pressKey: Enter');
  } else if (command === 'press-element') {
    const match = String(flags.match ?? '').trim();
    if (!match) throw new Error('--match is required');
    const mode = String(flags.mode ?? 'contains');
    if (!['exact', 'contains'].includes(mode)) throw new Error('--mode must be exact|contains');
    const regex = match.replace(/[.*+?^$\x7B\x7D()|[\]\\]/g, '\\$&');
    statements = ['- tapOn:', '    text: ' + yamlText(mode === 'exact' ? '^' + regex + '$' : '.*' + regex + '.*')];
  } else {
    throw new Error('Unsupported Simulator interaction ' + command);
  }
  maestroFlow(device, app, statements);
  return { backend: 'maestro', status: 'sent', action: command, device };
}

function requireSimslim() {
  if (!commandExists('simslim')) throw new Error('simslim is not installed; run nexus mobile setup --platform ios-simulator --slim true --install true');
}

export function simulatorResourceCatalog() {
  requireSimslim();
  return {
    categories: JSON.parse(run('simslim', ['profiles', '--json'])).map(({ id, name, downside, labels }) => ({ id, name, downside, labels })),
    features: JSON.parse(run('simslim', ['doctor', '--list', '--json']))
  };
}

// Resource commands deliberately address only the selected simulator; no fleet or fallback execution.
export function simulatorResources(command, device, flags) {
  if (device.backend !== 'simctl') throw new Error('Simulator resources require an iOS Simulator');
  requireSimslim();
  const allowed = new Set(['device', 'pretty', ...(command === 'slim' ? ['except', 'keep', 'profile', 'requires'] : command === 'doctor' ? ['slim', 'requires'] : [])]);
  for (const key of Object.keys(flags)) if (!allowed.has(key)) throw new Error('Unsupported resource option --' + key);
  const value = key => {
    const raw = flags[key];
    if (raw === undefined) return null;
    const text = String(raw).trim();
    if (!text || text === 'true' || text.startsWith('-')) throw new Error('--' + key + ' requires a value');
    return text;
  };
  const invoke = (action, args = [], json = false) => {
    const stdout = run('simslim', [action, device.id, ...args, ...(json ? ['--json'] : [])], { timeout: ['on', 'off'].includes(action) ? 660000 : 120000 });
    return json ? JSON.parse(stdout) : undefined;
  };
  const required = value('requires');
  const result = { device, backend: 'simslim' };
  const check = () => required ? { features: invoke('doctor', ['--requires', required], true) } : {};
  if (command === 'doctor') {
    if (device.state !== 'Booted') {
      if (required) throw new Error('Boot the selected simulator before checking required features');
      return { ...result, status: 'not-booted' };
    }
    return { ...result, status: invoke('status', [], true), ...check() };
  }
  if (command === 'measure') return { ...result, measurement: invoke('measure', [], true) };
  if (command === 'restore') {
    invoke('off');
    return { ...result, status: 'restored', observed: invoke('status', [], true) };
  }
  if (command !== 'slim') throw new Error('Unsupported simulator resource command');
  const profile = value('profile'), except = value('except'), keep = value('keep');
  if (profile && (except || keep)) throw new Error('--profile cannot be combined with --except or --keep');
  const args = profile ? ['--profile', path.resolve(profile)] : ['--except', except ?? 'search,store,web,photos,icloud', ...(keep ? ['--keep', keep] : [])];
  invoke('on', args);
  return { ...result, status: 'slimmed', verification: invoke('verify', args, true), ...check() };
}

export function runSimulator(command, device, flags, outputPath, config = {}) {
  const result = { device, backend: 'simctl' };
  if (command === 'screenshot') {
    const image = getImage(device, outputPath);
    return { ...result, status: 'saved', path: outputPath, ...image, coordinateSpace: 'image-pixels' };
  }
  if (command === 'get-screen-size') {
    return { ...result, screenSize: { ...getImageSize(device), scale: 1 } };
  }
  if (command === 'list-elements') {
    return { device, backend: 'maestro', elements: simulatorElements(device) };
  }
  if (command === 'boot') {
    if (device.state === 'Booted') return { ...result, status: 'already-booted' };
    simctl(['boot', device.id]);
    return { ...result, status: 'booted' };
  }
  if (command === 'shutdown') {
    if (device.state === 'Shutdown') return { ...result, status: 'already-shutdown' };
    simctl(['shutdown', device.id]);
    return { ...result, status: 'shutdown' };
  }
  if (command === 'open-simulator') {
    run('open', ['-a', 'Simulator', '--args', '-CurrentDeviceUDID', device.id]);
    return { ...result, status: 'opened' };
  }
  if (['tap', 'double-tap', 'long-press', 'swipe', 'type', 'press-element'].includes(command)) {
    return interaction(command, device, flags, config);
  }
  if (command === 'list-apps') {
    const plist = simctl(['listapps', device.id]);
    const decoded = run('plutil', ['-convert', 'json', '-o', '-', '-r', '-'], { input: plist });
    const rows = Object.values(JSON.parse(decoded));
    return { ...result, apps: rows.map((item) => ({ packageName: item.CFBundleIdentifier, appName: item.CFBundleDisplayName || item.CFBundleName || item.CFBundleIdentifier })) };
  }
  const bundle = String(flags.package ?? '').trim();
  const provided = String(flags.path ?? '').trim();
  if (command === 'launch-app' || command === 'terminate-app') {
    if (!bundle) throw new Error('--package is required');
    simctl([command === 'launch-app' ? 'launch' : 'terminate', device.id, bundle]);
    return { ...result, status: command === 'launch-app' ? 'launched' : 'terminated', packageName: bundle };
  }
  if (command === 'install-app') {
    if (!provided) throw new Error('--path is required');
    simctl(['install', device.id, path.resolve(provided)]);
    return { ...result, status: 'installed', path: path.resolve(provided) };
  }
  if (command === 'uninstall-app') {
    const value = String(flags.package ?? '').trim();
    if (!value) throw new Error('--package is required');
    simctl(['uninstall', device.id, value]);
    return { ...result, status: 'uninstalled', bundleId: value };
  }
  if (command === 'open-url') {
    const url = String(flags.url ?? '').trim();
    if (!url) throw new Error('--url is required');
    simctl(['openurl', device.id, url]);
    return { ...result, status: 'opened', url };
  }
  throw new Error('iOS Simulator does not support mobile ' + command + ' on the standard backend');
}
