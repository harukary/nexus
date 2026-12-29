#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listRoamRunCtlDevices, roamRunCtlExecutable, runViaRoamRunCtl } from './roamrunctl-adapter.mjs';
import { commandExists, listSimulators, runSimulator, simulatorResources, simulatorResourceCatalog } from './simulator-adapter.mjs';
import { adbExecutable, listAndroidDevices, runAndroid } from './android-adapter.mjs';
import { fail, loadNexusDotenv, parseArgs, resolvePathLike } from '../lib/cli-common.mjs';

const caller = String(process.env.NEXUS_CALLER_CWD ?? '').trim();
if (caller && fs.existsSync(caller) && fs.statSync(caller).isDirectory()) process.chdir(caller);

const backendCommand = new Set([
  'get-screen-size', 'list-apps', 'launch-app', 'terminate-app', 'install-app', 'install-status', 'uninstall-app',
  'screenshot', 'open-url', 'tap', 'double-tap', 'long-press', 'swipe', 'type', 'press-button',
  'press-element', 'list-elements', 'get-orientation', 'set-orientation', 'boot', 'shutdown', 'open-simulator', 'slim', 'restore', 'measure'
]);

function usage() {
  console.log([
    'Usage:',
    '  nexus mobile doctor [--device <id-or-name>] [--slim true] [--requires <feature,feature>]',
    '  nexus mobile setup --platform <ios-device|ios-simulator|android> [--install true] [--slim true]',
    '  nexus mobile list-devices',
    '  nexus mobile screenshot --device <id-or-name> [--path <file>]',
    '  nexus mobile tap --device <id-or-name> --x <n> --y <n> [--look-id <id> for roamrunctl]',
    '  nexus mobile swipe --device <id-or-name> --direction <up|down|left|right> [--x <n> --y <n> --distance <n>] [--look-id <id> for roamrunctl]',
    '  nexus mobile double-tap|long-press --device <id-or-name> --x <n> --y <n>',
    '      long-press also accepts [--duration-ms <n>] on iOS Simulator (default 900) and Android (default 700)',
    '  nexus mobile type --device <id-or-name> --text <text> [--look-id <id> for roamrunctl] [--submit true]',
    '  nexus mobile press-button --device <id-or-name> --button <name>',
    '  nexus mobile list-elements|list-apps|get-screen-size --device <id-or-name>',
    '  nexus mobile launch-app|terminate-app --device <id-or-name> --package <bundle-id>',
    '  nexus mobile install-app --device <id-or-name> --path <app-or-apk>',
    '  nexus mobile install-status --device <roamrunctl-device> [--install-id <id>]',
    '  nexus mobile uninstall-app --device <id-or-name> --package <bundle-id>',
    '  nexus mobile open-url --device <id-or-name> --url <url>',
    '  nexus mobile boot|shutdown|open-simulator --device <ios-simulator-id>',
    '  nexus mobile slim --device <ios-simulator-id> [--except <categories>] [--keep <daemons>] [--profile <file>] [--requires <features>]',
    '  nexus mobile restore|measure --device <ios-simulator-id>',
    '  nexus mobile press-element --device <ios-simulator-id> --match <text> [--mode exact|contains]',
    '  nexus mobile get-orientation|set-orientation --device <android-id> [--orientation portrait|landscape]',
    '',
    'Physical iPhone: standalone roamrunctl (no GUI/Xcode), with --look-id for gestures.',
    'iOS Simulator: simctl + optional Maestro for interactions.',
    'Android: ADB. Appium/WDA are not started by the standard mobile CLI.',
    'Setup plans by default; --install true installs missing tools only. Pairing requires the owner at a terminal.',
    'Use doctor --slim true to list resource categories and feature IDs. With a selected simulator it also checks status.',
    'Slim/restore can reboot a simulator. Use only an idle, selected device. Slim defaults to keeping search,store,web,photos,icloud.',
    'Output is JSON (except help and owner pairing); use --pretty true for indented output.'
  ].join('\n'));
}

function resolveConfig() {
  let root = process.cwd();
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim() || root;
  } catch {
    // Non-git working directories can still have a local device config.
  }

  let ios = {};
  let android = {};
  let source = null;
  const candidate = path.join(root, '.agents/skills/sim/config.json');
  if (fs.existsSync(candidate)) {
    try {
      const config = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      ios = config.ios ?? {};
      android = config.android ?? {};
      source = candidate;
    } catch {
      throw new Error('Invalid simulator config JSON: ' + candidate);
    }
  }
  const iosHint = String(process.env.NEXUS_MOBILE_IOS_UDID || ios.device_udid || '').trim();
  const androidHint = String(process.env.NEXUS_MOBILE_ANDROID_SERIAL || android.serial || '').trim();
  return {
    root, source,
    deviceHint: iosHint && androidHint ? '' : iosHint || androidHint,
    appBundleId: String(process.env.NEXUS_MOBILE_APP_BUNDLE_ID || ios.app_bundle_id || '').trim()
  };
}

function discover() {
  const warnings = [];
  const items = [];
  const sources = [
    ['simctl', listSimulators],
    ['adb', listAndroidDevices],
    ['roamrunctl', listRoamRunCtlDevices]
  ];
  for (const [backend, fetch] of sources) {
    try {
      items.push(...fetch());
    } catch (error) {
      warnings.push({ backend, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const unique = new Map();
  for (const device of items) {
    if (device?.id && !unique.has(device.platform + ':' + device.id)) unique.set(device.platform + ':' + device.id, device);
  }
  return { devices: [...unique.values()], warnings };
}

function selectDevice(devices, hint) {
  const requested = String(hint ?? '').trim();
  if (!requested) throw new Error('Select a device with --device or configure a repo-local device UDID. No implicit device fallback.');
  const exact = devices.filter((item) => item.id === requested || item.name === requested);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error('Ambiguous device name: ' + requested + '. Use an exact device ID.');
  const partial = devices.filter((item) => item.id.includes(requested) || item.name.toLowerCase().includes(requested.toLowerCase()));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw new Error('Ambiguous device: ' + requested + '. Use an exact device ID.');
  throw new Error('Device not found: ' + requested + '. Run nexus mobile doctor and nexus mobile setup for the platform.');
}

function deviceReadiness(device, config, deps) {
  const route = device.backend;
  const ready = route === 'roamrunctl'
    ? device.state === 'paired'
    : route === 'simctl' ? device.state === 'Booted' : device.state === 'device';
  // A saved roamrunctl pairing is not proof the iPhone is currently reachable.
  const interactive = route === 'simctl' ? ready && deps.maestro : route === 'roamrunctl' ? null : ready;
  const issues = [];
  if (!ready) {
    issues.push(route === 'roamrunctl'
      ? 'No standalone roamrunctl pairing. Run nexusctl mobile pair from the owner terminal.'
      : route === 'simctl'
        ? 'Selected iOS Simulator is not booted. Use nexus mobile boot --device <id> only when desired.'
        : 'Android device is not authorized/connected. Check USB debugging and re-run nexus mobile list-devices.');
  }
  if (route === 'simctl' && ready && !interactive) issues.push('Maestro is missing: run nexus mobile setup --platform ios-simulator --install true for UI control.');
  if (route === 'roamrunctl' && ready) issues.push('Pairing is saved, but reachability is unverified until a screenshot succeeds.');
  return {
    status: route === 'roamrunctl' && ready ? 'configured' : ready && interactive ? 'ready' : ready ? 'partial' : 'blocked',
    backend: route,
    device,
    scopeRoot: config.root,
    configSource: config.source,
    uiControlReady: interactive,
    xcodeReady: device.xcodeReady ?? null,
    capabilities: route === 'roamrunctl'
      ? { pairingSaved: ready, screenControl: 'unverified', xcodeRequired: false }
      : route === 'simctl'
        ? { screenshots: ready, interactive }
        : { adb: ready },
    issues
  };
}

function screenshotPath(device, flags) {
  if (flags.path) return resolvePathLike(String(flags.path));
  const { nexusHome } = loadNexusDotenv();
  const home = nexusHome ? resolvePathLike(nexusHome) : path.join(os.homedir(), '.nexus');
  const folder = path.join(home, 'artifacts', 'generated', 'mobile');
  const sanitized = device.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(folder, sanitized + '-' + stamp + (device.backend === 'roamrunctl' ? '.jpg' : '.png'));
}

function dependencies() {
  return {
    xcrun: process.platform === 'darwin' && commandExists('xcrun'),
    maestro: commandExists('maestro'),
    simslim: commandExists('simslim'),
    java: commandExists('java'),
    tailscale: commandExists('tailscale') || (process.platform === 'darwin' && fs.existsSync('/Applications/Tailscale.app')),
    adb: (() => {
      const executable = adbExecutable();
      return executable.includes(path.sep) ? fs.existsSync(executable) : commandExists(executable);
    })(),
    roamrunctl: Boolean(roamRunCtlExecutable())
  };
}

function setup(flags) {
  const platform = String(flags.platform ?? '');
  if (!['ios-device', 'ios-simulator', 'android'].includes(platform)) throw new Error('--platform must be ios-device|ios-simulator|android');
  const before = dependencies();
  const packages = [];
  const requirements = [];
  if (platform === 'ios-simulator') {
    if (!before.maestro) packages.push(['mobile-dev-inc/tap/maestro']);
    if (String(flags.slim) === 'true' && !before.simslim) packages.push(['mobai-app/tap/simslim']);
    requirements.push('Install/select Xcode with an iOS runtime; Maestro requires Java 17+ and a valid JAVA_HOME.');
  } else if (platform === 'ios-device') {
    if (!before.roamrunctl) packages.push(['mh-mobile/tap/roamrunctl']);
    requirements.push('Use iOS/iPadOS 27+, Developer Mode and Tailscale on the same Tailnet. Initial pairing requires direct same-Wi-Fi connectivity.', 'Owner runs nexusctl mobile pair --to <tailscale-device> --as <alias> at a terminal and enters the code on the device.');
  } else {
    if (!before.adb) packages.push(['--cask', 'android-platform-tools']);
    requirements.push('Enable USB debugging and approve the host on the Android device.');
  }
  const install = String(flags.install) === 'true';
  if (String(flags.slim) === 'true' && platform !== 'ios-simulator') throw new Error('--slim applies only to ios-simulator');
  if (install && packages.length) {
    if (!commandExists('brew')) throw new Error('Homebrew is required for automatic mobile tool installation. Install the selected platform prerequisites first.');
    for (const args of packages) {
      try { execFileSync('brew', ['install', ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 900000, maxBuffer: 8 * 1024 * 1024 }); }
      catch { throw new Error('Mobile setup failed installing ' + args.at(-1) + '; inspect the installation before retrying.'); }
    }
  }
  const after = install ? dependencies() : before;
  const installed = platform === 'ios-device' ? after.roamrunctl : platform === 'android' ? after.adb : after.maestro && (String(flags.slim) !== 'true' || after.simslim);
  if (install && !installed) throw new Error('Requested mobile tools are still missing after setup; check PATH and run doctor');
  return { platform, status: install ? 'tools-installed' : 'plan', dependencies: after, packages: packages.map(args => ['brew', 'install', ...args]), requirements };
}

function pair(flags) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Pairing must be performed by the owner in an interactive terminal.');
  const to = String(flags.to ?? '').trim(), alias = String(flags.as ?? '').trim();
  if (!to || !alias || to.startsWith('-') || alias.startsWith('-')) throw new Error('--to <tailscale-device> and --as <alias> are required');
  const executable = roamRunCtlExecutable();
  if (!executable) throw new Error('Run nexus mobile setup --platform ios-device --install true first');
  execFileSync(executable, ['pair', 'control', '--to', to, '--as', alias], { stdio: 'inherit', timeout: 300000 });
}

function doctor(availability, config, hint, flags) {
  const availableDependencies = dependencies();
  let device = null;
  let selectionError = null;
  if (hint) {
    try { device = selectDevice(availability.devices, hint); }
    catch (error) { selectionError = error instanceof Error ? error.message : String(error); }
  }
  const catalog = String(flags.slim) === 'true';
  const requires = flags.requires !== undefined;
  if (requires && (!device || device.backend !== 'simctl')) throw new Error('Simulator feature checks require an iOS Simulator --device');
  if (catalog && hint && (!device || device.backend !== 'simctl')) throw new Error('Simulator resource checks require an iOS Simulator --device');
  return {
    platform: process.platform, scopeRoot: config.root, configSource: config.source,
    dependencies: availableDependencies, devices: availability.devices, warnings: availability.warnings,
    ...(device ? { selected: deviceReadiness(device, config, availableDependencies) } : {}),
    ...(catalog ? { resourceCatalog: simulatorResourceCatalog() } : {}),
    ...(device?.backend === 'simctl' && (catalog || requires) ? { resources: simulatorResources('doctor', device, flags) } : {}),
    ...(selectionError ? { selectionError } : {}),
    setup: 'Run nexus mobile setup --platform <ios-device|ios-simulator|android> for prerequisites.'
  };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? '';
  const pretty = String(flags.pretty ?? 'false').toLowerCase() === 'true';
  const output = (value) => console.log(JSON.stringify(value, null, pretty ? 2 : 0));
  if (!command || ['help', '--help', '-h'].includes(command)) {
    usage();
    return;
  }
  if (!['doctor', 'list-devices', 'setup', 'pair', ...backendCommand].includes(command)) {
    throw new Error('Unknown mobile command: ' + command);
  }
  if (command === 'setup') { output(setup(flags)); return; }
  if (command === 'pair') { pair(flags); return; }
  const config = resolveConfig();
  const available = discover();
  if (command === 'list-devices') {
    output(available);
    return;
  }
  const hint = String(flags.device ?? config.deviceHint ?? '').trim();
  if (command === 'doctor') {
    output(doctor(available, config, hint, flags));
    return;
  }
  const device = selectDevice(available.devices, hint);
  if (['slim', 'restore', 'measure', 'shutdown'].includes(command) && device.backend !== 'simctl') throw new Error('mobile ' + command + ' requires an iOS Simulator');
  if (['slim', 'restore', 'measure'].includes(command)) {
    if (positional.length !== 1) throw new Error('Select exactly one simulator with --device');
    output(simulatorResources(command, device, flags));
    return;
  }
  if (flags['bundle-id'] !== undefined) throw new Error('Use --package for app identifiers');
  const file = command === 'screenshot' ? screenshotPath(device, flags) : undefined;
  const result = device.backend === 'roamrunctl'
    ? await runViaRoamRunCtl(command, device, flags, file)
    : device.backend === 'simctl'
      ? runSimulator(command, device, flags, file, config)
      : device.backend === 'adb'
        ? runAndroid(command, device, flags, file)
        : (() => { throw new Error('Unknown mobile backend for ' + device.id); })();
  output(result);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
