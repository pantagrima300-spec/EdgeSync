// Test harness for end-to-end runs against the REAL Go relay binary.
//   * buildRelay(): `go build` once per run (fails loudly if the Go toolchain is missing).
//   * startRelay(): spawns the binary on a loopback port; we track the child we started and
//     only ever kill that child. On Windows kill() is a hard TerminateProcess, so a "restart"
//     test models a crash, not a graceful shutdown (that is covered by the Go tests).
//   * startProxy(): a TCP proxy in front of the relay so a test can sever and restore the
//     network without touching the relay process.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVER_DIR = fileURLToPath(new URL('../../../server/', import.meta.url))

export function buildRelay(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'edgesync-e2e-'))
  const exe = path.join(dir, process.platform === 'win32' ? 'relay.exe' : 'relay')
  try {
    execFileSync('go', ['build', '-o', exe, './cmd/relay'], { cwd: SERVER_DIR, stdio: 'pipe' })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`Cannot build the Go relay (is Go installed and on PATH?): ${detail}`)
  }
  return exe
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo
      srv.close(() => resolve(port))
    })
  })
}

export interface Health {
  status: string
  rooms: number
  peers: number
  frames_in: number
  frames_out: number
  kicks: number
  rejected: number
  duplicates: number
  persistence: 'off' | 'ok' | 'degraded' | 'unavailable'
  persisted_updates: number
  persist_errors: number
  persist_dropped: number
  pending_updates: number
  compaction_requests: number
  compactions: number
  viewer_writes_dropped: number
  revoked_connections: number
  auth: 'on' | 'off'
}

export interface RelayProcess {
  readonly port: number
  /** ws://127.0.0.1:<port>/ws  (the workspace id is appended by the provider) */
  readonly url: string
  readonly httpUrl: string
  health(): Promise<Health>
  logs(): string
  /** Hard kill (crash). Resolves when the process has exited. */
  kill(): Promise<void>
}

export interface RelayOptions {
  /** Postgres URL: turns persistence on (and applies migrations). Passed by environment, never as an argument. */
  databaseUrl?: string
  /** Extra command-line flags, e.g. ['-enable-compaction']. */
  args?: string[]
  /** Extra environment variables (e.g. EDGESYNC_JWT_SECRET). Never put secrets in `args`. */
  env?: Record<string, string>
}

export async function startRelay(exe: string, port?: number, options: RelayOptions = {}): Promise<RelayProcess> {
  const p = port ?? (await freePort())
  const args = ['-addr', `127.0.0.1:${p}`, ...(options.databaseUrl ? ['-migrate'] : []), ...(options.args ?? [])]
  const env = { ...process.env, ...(options.env ?? {}) }
  if (options.databaseUrl) env.EDGESYNC_DATABASE_URL = options.databaseUrl
  else delete env.EDGESYNC_DATABASE_URL
  const child: ChildProcess = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
  let log = ''
  child.stdout?.on('data', (d: Buffer) => (log += d.toString()))
  child.stderr?.on('data', (d: Buffer) => (log += d.toString()))
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))

  const httpUrl = `http://127.0.0.1:${p}`
  const health = async (): Promise<Health> => {
    const res = await fetch(`${httpUrl}/healthz`)
    return (await res.json()) as Health
  }

  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      await health()
      break
    } catch {
      if (child.exitCode !== null) throw new Error(`Relay exited early:\n${log}`)
      if (Date.now() > deadline) {
        child.kill()
        throw new Error(`Relay did not become healthy:\n${log}`)
      }
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  return {
    port: p,
    url: `ws://127.0.0.1:${p}/ws`,
    httpUrl,
    health,
    logs: () => log,
    async kill() {
      if (child.exitCode === null) child.kill()
      await exited
    },
  }
}

export interface Proxy {
  /** ws://127.0.0.1:<proxyPort>/ws */
  readonly url: string
  /** Drop every open connection and refuse new ones until restore(). */
  sever(): void
  restore(): void
  close(): Promise<void>
}

export async function startProxy(targetPort: number): Promise<Proxy> {
  const sockets = new Set<net.Socket>()
  let severed = false
  const server = net.createServer((client) => {
    if (severed) {
      client.destroy()
      return
    }
    const upstream = net.connect(targetPort, '127.0.0.1')
    sockets.add(client)
    sockets.add(upstream)
    const drop = () => {
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }
    client.on('error', drop)
    upstream.on('error', drop)
    client.on('close', drop)
    upstream.on('close', drop)
    client.pipe(upstream)
    upstream.pipe(client)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return {
    url: `ws://127.0.0.1:${port}/ws`,
    sever() {
      severed = true
      for (const s of sockets) s.destroy()
    },
    restore() {
      severed = false
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy()
        server.close(() => resolve())
      }),
  }
}

export async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000) {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}
