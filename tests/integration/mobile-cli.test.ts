import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedMobileEnvironment } from '../fixtures/mobile-environment.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const mobileTool = path.join(root, 'scripts/cli/mobile/mobile-tool.mjs');
const directories: string[] = [];

afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true });
});

function temp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

describe('unified mobile CLI', () => {
  it('reports dependency readiness without requiring a device or starting Appium', { timeout: 20000 }, () => {
    const dir = temp('nexus-mobile-doctor-');
    const parsed = JSON.parse(execFileSync(process.execPath, [mobileTool, 'doctor'], {
      cwd: root,
      env: isolatedMobileEnvironment(dir),
      timeout: 15000,
      encoding: 'utf8'
    }));
    expect(parsed.platform).toBe(process.platform);
    expect(parsed.dependencies).toHaveProperty('roamrunctl');
    expect(parsed.dependencies).toHaveProperty('adb');
    expect(parsed.dependencies).toHaveProperty('simslim');
    expect(parsed).not.toHaveProperty('appium');
  });

  it('plans setup without installing tools or pairing devices', () => {
    const dir = temp('nexus-mobile-setup-');
    const result = JSON.parse(execFileSync(process.execPath, [mobileTool, 'setup', '--platform', 'ios-simulator', '--slim', 'true'], { cwd: root, env: isolatedMobileEnvironment(dir), encoding: 'utf8' }));
    expect(result.status).toBe('plan');
    expect(result.packages).toContainEqual(['brew', 'install', 'mobai-app/tap/simslim']);
  });

  it('reads per-project device config and returns a useful error when that device is missing', { timeout: 20000 }, () => {
    const dir = temp('nexus-mobile-config-');
    const folder = path.join(dir, '.agents/skills/sim');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify({
      ios: { device_udid: 'SIM-UNKNOWN', app_bundle_id: 'com.example.app' }
    }));
    const parsed = JSON.parse(execFileSync(process.execPath, [mobileTool, 'doctor'], {
      cwd: root,
      env: { ...isolatedMobileEnvironment(dir), NEXUS_CALLER_CWD: dir },
      timeout: 15000,
      encoding: 'utf8'
    }));
    expect(fs.realpathSync(parsed.scopeRoot)).toBe(fs.realpathSync(dir));
    expect(fs.realpathSync(parsed.configSource)).toBe(fs.realpathSync(path.join(folder, 'config.json')));
    expect(parsed.selectionError).toContain('Device not found: SIM-UNKNOWN');
  });

});
