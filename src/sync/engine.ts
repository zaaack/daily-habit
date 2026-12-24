import { createSyncEngine, MemoryBackend, RemoteError, WebDavBackend } from 'sqlite-remote-sync'
import type { SyncEngine, RemoteBackend, SyncEvent } from 'sqlite-remote-sync'
import type { SqliteAdapter } from 'sqlite-remote-sync'
import type { ConflictNotice } from '@/db'
import { isWails } from '@/lib/platform'

const CONFIG_KEY = 'webdav.config'
const SITE_ID_KEY = 'daily-habit.siteId'
export const APP_ID = 'daily-habit'

export interface WebDavConfig {
  url: string
  username: string
  password: string
  remoteDir: string
}

export function normalizeDir(dir: string): string {
  if (!dir) return '/daily-habit'
  return dir.startsWith('/') ? dir : `/${dir}`
}

/** Abort any WebDAV fetch that stalls (unreachable host / hung server). */
const DAV_FETCH_TIMEOUT_MS = 12000
function davFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), DAV_FETCH_TIMEOUT_MS)
  const external = init?.signal
  const onAbort = () => ctrl.abort()
  if (external) {
    if (external.aborted) ctrl.abort()
    else external.addEventListener('abort', onAbort, { once: true })
  }
  return globalThis
    .fetch(input, { ...init, signal: ctrl.signal })
    .finally(() => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    })
}

export function loadConfig(): WebDavConfig | null {
  try {
    const v = JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null') as WebDavConfig | null
    if (!v || !v.url) return null
    return { ...v, remoteDir: normalizeDir(v.remoteDir || '/daily-habit') }
  } catch {
    return null
  }
}

export function saveConfig(cfg: WebDavConfig): void {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ ...cfg, remoteDir: normalizeDir(cfg.remoteDir) }))
  } catch { /* noop */ }
}

/** Stable per-device id. Never re-generated once stored. */
export function getSiteId(): string {
  let id = localStorage.getItem(SITE_ID_KEY)
  if (!id) {
    id = globalThis.crypto?.randomUUID?.() || `site-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    localStorage.setItem(SITE_ID_KEY, id)
  }
  return id
}

let _engine: SyncEngine | null = null
let _configured = false
let _conflictCb: ((n: ConflictNotice) => void) | null = null
let _seq = 0
// In-flight (re)configuration. Concurrent `configureEngine` calls share one
// promise so a second save never closes an engine the first save is using.
let _configuring: Promise<SyncEngine> | null = null

/** Resolve the WebDAV base URL (routes through the Wails proxy on desktop). */
async function resolveBaseUrl(cfg: WebDavConfig): Promise<string> {
  if (isWails) {
    const go = (window as any).go
    if (go?.main?.App) {
      await go.main.App.SetWebdavProxyTarget(cfg.url)
      const port = await go.main.App.GetProxyPort()
      if (port > 0) {
        return `http://127.0.0.1:${port}${normalizeDir(cfg.remoteDir)}`
      }
    }
  }
  return `${cfg.url.endsWith('/') ? cfg.url.slice(0, -1) : cfg.url}${normalizeDir(cfg.remoteDir)}`
}

async function makeBackend(cfg: WebDavConfig | null): Promise<RemoteBackend> {
  if (!cfg) return new MemoryBackend()
  const base = await resolveBaseUrl(cfg)
  return new WebDavBackend({
    url: base,
    username: cfg.username,
    password: cfg.password,
    fetch: davFetch as typeof fetch,
  })
}

export async function testConnection(cfg: WebDavConfig): Promise<{ ok: boolean; message: string }> {
  try {
    const base = await resolveBaseUrl(cfg)
    const backend = new WebDavBackend({
      url: base,
      username: cfg.username,
      password: cfg.password,
      fetch: davFetch as typeof fetch,
    })
    await backend.list('')
    return { ok: true, message: '连接成功' }
  } catch (e) {
    const status = e instanceof RemoteError ? e.status : undefined
    if (status === 401) return { ok: false, message: '认证失败 (401)：请检查用户名和密码' }
    if (status === 403) return { ok: false, message: '无权限 (403)' }
    if (status === 404) return { ok: true, message: '连接成功（远程目录不存在，将自动创建）' }
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * (Re)create the sync engine. Outbox/cursors live inside the SQLite file, so a
 * fresh engine picks up pending local changes on the next sync.
 */
export function configureEngine(adapter: SqliteAdapter): Promise<SyncEngine> {
  if (_configuring) return _configuring
  _configuring = (async (): Promise<SyncEngine> => {
    if (_engine) {
      try { await _engine.close() } catch { /* ignore */ }
      _engine = null
    }

    const cfg = loadConfig()
    _configured = !!cfg
    const engine = createSyncEngine({
      db: adapter,
      backend: await makeBackend(cfg),
      appId: APP_ID,
      siteId: getSiteId(),
      tables: [
        { name: 'projects', primaryKey: ['id'] },
        { name: 'checkins', primaryKey: ['project_id', 'date'] },
      ],
      strategy: 'field',
      compress: true,
      retry: { attempts: 3, baseDelayMs: 200, maxDelayMs: 3000 },
    })

    engine.on((ev) => {
      if (ev.type === 'conflict' && _conflictCb) {
        _conflictCb({ seq: ++_seq, tbl: ev.tbl, pk: ev.pk, at: Date.now() })
      }
    })

    await engine.init()

    // Auto-sync every 5 minutes (same cadence as the old app's interval).
    if (_configured) engine.startAutoSync(5 * 60 * 1000)
    else engine.stopAutoSync()

    _engine = engine
    return engine
  })().finally(() => {
    _configuring = null
  })
  return _configuring
}

export function getEngine(): SyncEngine | null {
  return _engine
}

export function isConfigured(): boolean {
  return _configured
}

/** Subscribe to auto-resolved conflict notices. Returns an unsubscribe fn. */
export function onConflict(cb: (n: ConflictNotice) => void): () => void {
  _conflictCb = cb
  return () => { if (_conflictCb === cb) _conflictCb = null }
}

/** Run a write under the engine lock (serializes with push/pull). */
export function withWrite<T>(fn: () => Promise<T> | T): Promise<T> {
  return _engine ? _engine.write(fn) : Promise.resolve(fn())
}