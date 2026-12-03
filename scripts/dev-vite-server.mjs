import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Arguments after `--` go to Vite, e.g. `npm run dev:vite-server -- --port 18092 --strictPort`
const viteArgs = process.argv.slice(2)

// server.mjs and Vite both let an existing variable win over .env, so read the
// file here too: a PORT or VITE_API_BASE set there must not be shadowed by the
// defaults below.
const fileEnv = {}
try {
  for (const line of readFileSync(path.join(root, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/)
    if (m && !(m[1] in fileEnv)) fileEnv[m[1]] = m[2]
  }
} catch { /* .env is optional */ }

// the shell's environment wins, then .env, then the default
const pick = (key, fallback) => process.env[key] || fileEnv[key] || fallback

const serverPort = pick('PORT', '3001')
// Without an explicit VITE_API_BASE, point the front end at this server's port
const apiBase = pick('VITE_API_BASE', `http://localhost:${serverPort}`)

// The same can be set without --port, as VITE_PORT=18092 VITE_STRICT_PORT=1
if (process.env.VITE_PORT && !viteArgs.includes('--port')) {
  viteArgs.push('--port', process.env.VITE_PORT)
}
if (process.env.VITE_STRICT_PORT === '1' && !viteArgs.includes('--strictPort')) {
  viteArgs.push('--strictPort')
}

const env = {
  ...process.env,
  PORT: serverPort,
  VITE_API_BASE: apiBase,
}

const procs = [
  {
    name: 'server',
    proc: spawn(process.execPath, ['server.mjs'], {
      cwd: root,
      stdio: 'inherit',
      env,
    }),
  },
  {
    name: 'vite',
    proc: spawn(
      process.execPath,
      ['node_modules/vite/bin/vite.js', ...viteArgs],
      { cwd: root, stdio: 'inherit', env },
    ),
  },
]

let exiting = false
function shutdown(code = 0) {
  if (exiting) return
  exiting = true
  for (const { proc } of procs) {
    if (!proc.killed) proc.kill('SIGTERM')
  }
  setTimeout(() => process.exit(code), 1500)
}

for (const { name, proc } of procs) {
  proc.on('exit', (code) => {
    if (!exiting) {
      console.log(`[dev:vite-server] ${name} exited (code ${code}), stopping the other process`)
      shutdown(code ?? 0)
    }
  })
  proc.on('error', (err) => {
    console.error(`[dev:vite-server] could not start ${name}:`, err)
    shutdown(1)
  })
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
