import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const moduleUrl = pathToFileURL(path.join(root, 'scripts/cli/mobile/simulator-adapter.mjs')).href;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-simslim-'));
  dirs.push(dir);
  const log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(path.join(dir, 'simslim'), `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nfs.appendFileSync(process.env.SIMSLIM_LOG, JSON.stringify(args) + '\\n');\nif (process.env.FAIL_ON === args[0]) process.exit(1);\nif (args.includes('--json')) console.log(JSON.stringify({ checked: true }));\n`, { mode: 0o755 });
  const run = (command: string, flags: Record<string, string> = {}, failOn = '') => spawnSync(process.execPath, ['--input-type=module', '-e', `import {simulatorResources} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(simulatorResources(${JSON.stringify(command)}, {id:'EXACT-UDID',backend:'simctl',state:'Booted'}, ${JSON.stringify(flags)})));`], { encoding: 'utf8', env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, SIMSLIM_LOG: log, FAIL_ON: failOn }, timeout: 10000 });
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { run, calls };
}

describe('single-target simulator resources', () => {
  it('applies and verifies the same profile, then checks requested features', () => {
    const { run, calls } = fixture();
    const result = run('slim', { requires: 'push,storekit' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'slimmed', verification: { checked: true }, features: { checked: true } });
    expect(calls()).toEqual([
      ['on', 'EXACT-UDID', '--except', 'search,store,web,photos,icloud'],
      ['verify', 'EXACT-UDID', '--except', 'search,store,web,photos,icloud', '--json'],
      ['doctor', 'EXACT-UDID', '--requires', 'push,storekit', '--json']
    ]);
  });
  it('rejects fleet flags and conflicting profile inputs before changing state', () => {
    const { run, calls } = fixture();
    expect(run('slim', { all: 'true' }).status).not.toBe(0);
    expect(run('slim', { profile: 'p.json', except: 'search' }).status).not.toBe(0);
    expect(calls()).toEqual([]);
  });
  it('never retries a failed mutation or uses another target', () => {
    const { run, calls } = fixture();
    expect(run('slim', {}, 'on').status).not.toBe(0);
    expect(calls()).toEqual([['on', 'EXACT-UDID', '--except', 'search,store,web,photos,icloud']]);
  });
  it('measures without changing services, and restores with read-back', () => {
    const { run, calls } = fixture();
    expect(run('measure').status).toBe(0);
    expect(run('restore').status).toBe(0);
    expect(calls()).toEqual([['measure', 'EXACT-UDID', '--json'], ['off', 'EXACT-UDID'], ['status', 'EXACT-UDID', '--json']]);
  });
});
