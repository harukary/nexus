import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedMobileEnvironment } from '../fixtures/mobile-environment.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const mobile = path.join(root, 'scripts/cli/mobile/mobile-tool.mjs');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(failMutation = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mobile-adb-'));
  dirs.push(dir);
  const sdk = path.join(dir, 'sdk');
  const bin = path.join(sdk, 'platform-tools');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(dir, 'adb.log');
  const adb = path.join(bin, 'adb');
  fs.writeFileSync(adb, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'devices') {
  process.stdout.write('List of devices attached\nemulator-1234 device model:Fixture device:virtual\n');
  process.exit(0);
}
fs.appendFileSync(process.env.MOCK_ADB_LOG, JSON.stringify(args) + '\n');
if (args.includes('input') && process.env.MOCK_ADB_FAIL === 'true') {
  process.stderr.write('sensitive fixture payload not for error output');
  process.exit(13);
}
if (args.includes('wm')) process.stdout.write('Physical size: 1080x1920\n');
`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...isolatedMobileEnvironment(dir),
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    NEXUS_MOBILE_ROAMRUNCTL_COMMAND: '',
    NEXUS_MOBILE_IOS_UDID: '',
    NEXUS_MOBILE_ANDROID_SERIAL: '',
    NEXUS_HOME: dir,
    MOCK_ADB_LOG: log,
    MOCK_ADB_FAIL: String(failMutation)
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [mobile, ...args], {
    cwd: root, env, encoding: 'utf8', timeout: 10000
  });
  return { run, log };
}

describe('mobile CLI deterministic backend selection', () => {
  it('discovers a phone through ADB without creating Appium/MCP sessions', () => {
    const { run } = fixture();
    const result = run('list-devices');
    expect(result.status).toBe(0);
    const devices = JSON.parse(result.stdout).devices;
    expect(devices).toContainEqual(expect.objectContaining({ id: 'emulator-1234', backend: 'adb', state: 'device' }));
  });

  it('diagnoses Android readiness without starting an automation session', () => {
    const { run, log } = fixture();
    const result = run('doctor', '--device', 'emulator-1234');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).selected).toMatchObject({
      status: 'ready', backend: 'adb', uiControlReady: true
    });
    expect(fs.existsSync(log)).toBe(false);
  });

  it('rejects simulator resource operations on Android without sending a mutation', () => {
    const { run, log } = fixture();
    const result = run('slim', '--device', 'emulator-1234');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('requires an iOS Simulator');
    expect(fs.existsSync(log)).toBe(false);
  });

  it('uses the same package flag for uninstall and rejects the removed diagnostic command', () => {
    const { run, log } = fixture();
    expect(run('ensure-lane', '--device', 'emulator-1234').status).not.toBe(0);
    expect(run('uninstall-app', '--device', 'emulator-1234', '--bundle-id', 'com.example.app').status).not.toBe(0);
    expect(fs.existsSync(log)).toBe(false);
    expect(run('uninstall-app', '--device', 'emulator-1234', '--package', 'com.example.app').status).toBe(0);
    expect(JSON.parse(fs.readFileSync(log, 'utf8').trim())).toEqual(['-s', 'emulator-1234', 'shell', 'pm', 'uninstall', 'com.example.app']);
  });

  it('sends one mutation and never retries it on failure', () => {
    const { run, log } = fixture(true);
    const result = run('tap', '--device', 'emulator-1234', '--x', '10', '--y', '20');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('ADB command failed');
    expect(result.stderr).not.toContain('sensitive fixture payload');
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(calls).toEqual([['-s', 'emulator-1234', 'shell', 'input', 'tap', '10', '20']]);
  });

  it('rejects non-ASCII text instead of silently corrupting input', () => {
    const { run, log } = fixture();
    const result = run('type', '--device', 'emulator-1234', '--text', '日本語');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('ASCII only');
    expect(fs.existsSync(log)).toBe(false);
  });

  it('does not fall back to another device when the target is absent', () => {
    const { run, log } = fixture();
    const result = run('tap', '--device', 'different-phone', '--x', '10', '--y', '20');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Device not found: different-phone');
    expect(fs.existsSync(log)).toBe(false);
  });
});
