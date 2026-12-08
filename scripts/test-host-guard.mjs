#!/usr/bin/env node
// The proxy on loopback answers only to this machine's own names: a page that
// points its domain at 127.0.0.1 (DNS rebinding) arrives with that domain in
// Host and is turned away before any route runs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request, createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = await new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const server = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
const get = (host) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path: '/api/models', headers: { host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
  req.end();
});

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server.mjs start timeout')), 10000);
    server.stdout.on('data', (d) => { if (String(d).includes('running on')) { clearTimeout(timer); resolve(); } });
    server.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server.mjs exited with ${code}`)); });
  });
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, 'localhost']) assert.equal(await get(host), 200, host);
  for (const host of [`attacker.example:${port}`, 'attacker.example', `127.0.0.1.attacker.example:${port}`, `localhost.attacker.example:${port}`]) assert.equal(await get(host), 403, host);
  console.log('host guard: 4 local names let in, 4 other names turned away');
} finally {
  server.kill('SIGTERM');
}
