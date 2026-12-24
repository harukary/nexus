import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A private, per-user MCP session keeps roamrunctl's short-lived look tokens
// valid across separate "nexus mobile" CLI invocations. No network listener.
const SESSION_IDLE_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 120 * 1000;
const MAX_MESSAGE_BYTES = 24 * 1024 * 1024;

function socketInfo() {
  const uid = process.getuid?.() ?? 0;
  const scope = process.env.NEXUS_HOME || os.homedir();
  const name = createHash('sha256').update(path.resolve(scope)).digest('hex').slice(0, 12);
  const dir = path.join('/tmp', 'nexus-roamrunctl-' + uid);
  return { dir, socket: path.join(dir, name + '.sock') };
}

function ensurePrivateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error('RoamRunCTL IPC directory must belong to this user and be mode 0700: ' + dir);
  }
}

function send(socket, value) {
  socket.end(JSON.stringify(value) + '\n');
}

async function serve() {
  const { dir, socket } = socketInfo();
  ensurePrivateDirectory(dir);
  const cli = process.env.NEXUS_MOBILE_ROAMRUNCTL_COMMAND || 'roamrunctl';
  const processMcp = spawn(cli, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'] });
  let seq = 0;
  let buffer = '';
  let lastUsed = Date.now();
  const pending = new Map();
  const rejectAll = (reason) => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    pending.clear();
  };
  function request(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!processMcp.stdin.writable) return reject(new Error('roamrunctl mcp is no longer running'));
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('roamrunctl ' + method + ' timed out; inspect the device before retrying an action'));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      processMcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  processMcp.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    if (buffer.length > MAX_MESSAGE_BYTES) {
      rejectAll('roamrunctl MCP response is too large');
      processMcp.kill();
      return;
    }
    let pos;
    while ((pos = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, pos);
      buffer = buffer.slice(pos + 1);
      let response;
      try { response = JSON.parse(line); } catch { continue; }
      const req = pending.get(response.id);
      if (!req) continue;
      clearTimeout(req.timer);
      pending.delete(response.id);
      if (response.error) req.reject(new Error('roamrunctl MCP protocol error'));
      else req.resolve(response.result);
    }
  });
  processMcp.on('error', () => {
    rejectAll('Unable to start roamrunctl mcp; install the standalone CLI first');
    setImmediate(() => shutdown());
  });
  processMcp.stdin.on('error', () => rejectAll('roamrunctl MCP input closed'));
  processMcp.on('exit', () => rejectAll('roamrunctl mcp exited; the session was lost'));

  const allowed = new Set(['devices', 'look', 'tap', 'swipe', 'elements', 'type', 'paste', 'press', 'install', 'install_status', 'launch']);
  const server = net.createServer((client) => {
    let data = '';
    client.on('error', () => { /* The caller may disconnect before a tool answers. */ });
    client.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.length > MAX_MESSAGE_BYTES) { client.destroy(); return; }
      const pos = data.indexOf('\n');
      if (pos < 0) return;
      const line = data.slice(0, pos);
      data = '';
      let call;
      try { call = JSON.parse(line); } catch { send(client, { error: 'Invalid IPC message' }); return; }
      lastUsed = Date.now();
      if (call.command === 'health') {
        send(client, { ok: true, executable: cli });
        return;
      }
      if (call.command === 'shutdown') {
        client.once('finish', shutdown);
        send(client, { ok: true });
        return;
      }
      if (!allowed.has(call.command)) {
        send(client, { error: 'Unsupported roamrunctl MCP command' });
        return;
      }
      request('tools/call', { name: call.command, arguments: call.arguments ?? {} })
        .then((result) => {
          if (result?.isError) {
            const message = result.content?.find((c) => c.type === 'text')?.text || 'Operation rejected';
            send(client, { error: String(message).slice(0, 320) });
          } else send(client, { result });
        })
        .catch((error) => send(client, { error: error.message }));
    });
  });
  const shutdown = () => {
    server.close();
    processMcp.kill();
    try { fs.unlinkSync(socket); } catch { /* Already gone. */ }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  processMcp.once('exit', () => { server.close(); try { fs.unlinkSync(socket); } catch {} });

  // Never remove an existing socket here: a concurrent helper may own it.
  // The client removes only a verified, refused stale socket before startup.
  server.listen(socket, () => fs.chmodSync(socket, 0o600));
  server.on('error', () => process.exit(1));
  const timer = setInterval(() => {
    if (pending.size === 0 && Date.now() - lastUsed > SESSION_IDLE_MS) shutdown();
  }, 60_000);
  timer.unref();
  try { await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'nexus-mobile', version: '1' } }); }
  catch { shutdown(); }
}

function connectOnce(command, args, timeoutMs) {
  const { socket } = socketInfo();
  return new Promise((resolve, reject) => {
    const client = net.connect(socket);
    let buffer = '';
    const timer = setTimeout(() => client.destroy(new Error('RoamRunCTL IPC request timed out; do not blindly retry a mutation')), timeoutMs);
    client.on('connect', () => client.write(JSON.stringify({ command, arguments: args }) + '\n'));
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_MESSAGE_BYTES) client.destroy(new Error('RoamRunCTL IPC response too large'));
    });
    client.on('end', () => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(buffer.trim());
        if (result.error) reject(new Error(result.error));
        else resolve(result.result ?? result);
      } catch (error) { reject(error); }
    });
    client.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

export async function callRoamRunCtl(command, args = {}) {
  const { dir } = socketInfo();
  ensurePrivateDirectory(dir);
  try {
    await connectOnce('health', {}, 1500);
  } catch (error) {
    // Never overwrite a live session when its health check merely timed out.
    if (!['ENOENT', 'ECONNREFUSED'].includes(error?.code)) throw error;
    const { socket } = socketInfo();
    if (error.code === 'ECONNREFUSED' && fs.existsSync(socket)) {
      const stat = fs.lstatSync(socket);
      if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error('Refusing to replace an untrusted IPC socket');
      fs.unlinkSync(socket);
    }
    const self = fileURLToPath(import.meta.url);
    const worker = spawn(process.execPath, [self, '--serve'], { detached: true, stdio: 'ignore', env: process.env });
    worker.unref();
    let started = false;
    for (let tries = 0; tries < 30; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      try { await connectOnce('health', {}, 650); started = true; break; } catch { /* startup pending */ }
    }
    if (!started) throw new Error('roamrunctl MCP helper could not start. Check roamrunctl installation and local pairing.');
  }
  // Mutations are never automatically resent after reaching the MCP helper.
  return await connectOnce(command, args, REQUEST_TIMEOUT_MS + 2500);
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--serve')) {
  serve().catch(() => process.exit(1));
}
