import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedMobileEnvironment } from '../fixtures/mobile-environment.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cli = path.join(root, 'scripts/cli/mobile/mobile-tool.mjs');
const session = path.join(root, 'scripts/cli/mobile/roamrunctl-session.mjs');
const fixtures: Array<{ home: string; env: NodeJS.ProcessEnv }> = [];

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-roamrunctl-test-'));
  const mock = path.join(home, 'roamrunctl');
  const log = path.join(home, 'calls.jsonl');
  fs.writeFileSync(mock, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === 'devices') { process.stdout.write('Test iPhone\tas it is\n'); process.exit(0); }
if (args[0] !== 'mcp') process.exit(2);
let next = 200;
let latest = null;
let spent = false;
const response = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const text = (s) => [{ type: 'text', text: s }];
const seen = (method, params) => fs.appendFileSync(process.env.MOCK_ROAMRUNCTL_LOG, JSON.stringify({method,params}) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line);
  if (!Object.hasOwn(req,'id')) return;
  if (req.method === 'initialize') return response(req.id, {protocolVersion:'2025-06-18', capabilities:{tools:{}}, serverInfo:{name:'roamrunctl',version:'0.12.0'}});
  if (req.method !== 'tools/call') return response(req.id,{});
  const tool = req.params.name, a = req.params.arguments;
  seen(tool, a);
  if (tool === 'look') {
    latest = ++next;
    spent = false;
    return response(req.id, {content:[{type:'image',data:Buffer.from('mock-jpeg-bytes').toString('base64'),mimeType:'image/jpeg'}, ...text('588 x 1280, look '+latest+'. Points are pixels.')],isError:false});
  }
  if (tool === 'devices') return response(req.id, {content:text('Test iPhone\tas it is'),isError:false});
  if (['tap','swipe','type','paste'].includes(tool)) {
    if (a.look !== latest || (spent && (tool === 'tap' || tool === 'swipe'))) return response(req.id,{content:text('look again: invalid or consumed look'),isError:true});
    spent = true;
    return response(req.id,{content:text('sent; look to see what it did'),isError:false});
  }
  if (tool === 'elements') {latest=null; return response(req.id, {content:text('Button Settings\nText Sample'),isError:false});}
  if (tool === 'press'||tool === 'launch'||tool==='install') { latest=null; return response(req.id, {content:text('sent'),isError:false}); }
  return response(req.id, {content:text('unsupported'),isError:true});
});
`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...isolatedMobileEnvironment(home),
    NEXUS_HOME: home,
    NEXUS_MOBILE_ROAMRUNCTL_COMMAND: mock,
    NEXUS_MOBILE_IOS_UDID: '',
    NEXUS_MOBILE_ANDROID_SERIAL: '',
    MOCK_ROAMRUNCTL_LOG: log
  };
  fixtures.push({ home, env });
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    env, cwd: root, encoding: 'utf8', timeout: 15000
  });
  return { run, log, home, env };
}

afterEach(() => {
  for (const f of fixtures.splice(0)) {
    spawnSync(process.execPath, ['--input-type=module', '-e',
      'import {callRoamRunCtl} from ' + JSON.stringify('file://' + session) + '; await callRoamRunCtl("shutdown");'
    ], { env: f.env, cwd: root, encoding: 'utf8', timeout: 5000 });
    fs.rmSync(f.home, { recursive: true, force: true });
  }
});

describe('standalone roamrunctl backend', () => {
  it('discovers paired physical devices without starting the MCP session', () => {
    const { run, log } = fixture();
    const discovered = run('list-devices');
    expect(discovered.status).toBe(0);
    expect(JSON.parse(discovered.stdout).devices).toContainEqual(expect.objectContaining({
      id: 'roamrunctl:Test iPhone', name: 'Test iPhone',
      backend: 'roamrunctl', state: 'paired', deviceControl: 'paired',
      xcodeReady: false, keyProtection: 'owner-only-file'
    }));
    const diagnostic = run('doctor', '--device', 'roamrunctl:Test iPhone');
    expect(JSON.parse(diagnostic.stdout).selected).toMatchObject({
      status: 'configured', uiControlReady: null, capabilities: { pairingSaved: true, screenControl: 'unverified' }
    });
    expect(fs.existsSync(log)).toBe(false);
  });

  it('persists look tokens across CLI invocations and consumes them exactly once', () => {
    const { run, log, home } = fixture();
    const output = path.join(home, 'capture.jpg');
    const seen = run('screenshot', '--device', 'Test iPhone', '--path', output);
    expect(seen.status).toBe(0);
    expect(JSON.parse(seen.stdout)).toMatchObject({
      backend: 'roamrunctl', status: 'saved', width: 588, height: 1280, lookId: '201',
      coordinateSpace: 'image-pixels'
    });
    expect(fs.readFileSync(output, 'utf8')).toBe('mock-jpeg-bytes');
    expect(fs.statSync(output).mode & 0o077).toBe(0);
    const tapped = run('tap', '--device', 'Test iPhone', '--x', '56', '--y', '100', '--look-id', '201');
    expect(tapped.status).toBe(0);
    expect(JSON.parse(tapped.stdout)).toMatchObject({ status: 'sent', action: 'tap', lookId: '201' });
    const stale = run('tap', '--device', 'Test iPhone', '--x', '56', '--y', '100', '--look-id', '201');
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain('look again');
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((s) => JSON.parse(s));
    expect(calls.map((entry) => entry.method)).toEqual(['look', 'tap', 'tap']);
    expect(calls[1].params).toMatchObject({ device: 'Test iPhone', look: 201, x: 56, y: 100 });
  });

  it('refuses mutation without a look and never sends one to the MCP server', () => {
    const { run, log } = fixture();
    const bad = run('tap', '--device', 'Test iPhone', '--x', '10', '--y', '20');
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('--look-id');
    expect(fs.existsSync(log)).toBe(false);
  });

  it('provides text-only accessibility info and does not advertise Xcode operations', () => {
    const { run } = fixture();
    const nodes = run('list-elements', '--device', 'Test iPhone');
    expect(nodes.status).toBe(0);
    expect(JSON.parse(nodes.stdout)).toMatchObject({
      positionsAvailable: false, elements: [{ label: 'Button Settings' }, { label: 'Text Sample' }]
    });
    const openUrl = run('open-url', '--device', 'Test iPhone', '--url', 'https://example.com');
    expect(openUrl.status).not.toBe(0);
    expect(openUrl.stderr).toContain('does not implement mobile open-url');
  });
});
