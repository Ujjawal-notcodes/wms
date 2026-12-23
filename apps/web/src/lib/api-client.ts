/**
 * API client for the WMS Fastify backend.
 *
 * Features:
 *   - Automatically attaches Bearer access token
 *   - On 401, attempts silent token refresh via /auth/refresh (raw fetch — never recursive)
 *   - Serializes refreshes across same-tab requests and across browser tabs
 *   - Syncs refreshed tokens back into Zustand/sessionStorage and BroadcastChannel
 *   - Only clears session and redirects to /login on definitive 401/403 auth failures
 */

const BASE_URL =
  process.env.NEXT_PUBLIC_API_URL ??
  'http://localhost:3001/api/v1'

const PUBLIC_AUTH_PATHS = ['/auth/login', '/auth/refresh']
const SESSION_COOKIE_MAX_AGE = 7 * 24 * 60 * 60
const AUTH_CHANNEL_NAME = 'wms-auth'
const REFRESH_LOCK_KEY = 'wms_refresh_lock'

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export interface ApiError {
  statusCode: number
  error: string
  message: string
  details?: unknown
}

export interface PaginatedResponse<T> {
  data: T[]
  total: number
  page: number
  limit: number
  hasMore: boolean
}

type AuthSyncEvent =
  | { type: 'TOKEN_REFRESHED'; accessToken: string }
  | { type: 'SESSION_CLEARED' }

interface AuthSyncCallbacks {
  onTokenRefreshed?: (token: string) => void
  onSessionCleared?: () => void
}

// ─────────────────────────────────────────────────────────────
// Token & cross-tab coordination state
// ─────────────────────────────────────────────────────────────

let accessToken: string | null = null
let refreshPromise: Promise<string> | null = null
let isRedirecting = false
let authSync: AuthSyncCallbacks = {}
let authChannel: BroadcastChannel | null = null
let channelInitialized = false

function isPublicAuthPath(path: string): boolean {
  return PUBLIC_AUTH_PATHS.some(
    (p) => path === p || path.startsWith(`${p}?`) || path.startsWith(`${p}/`),
  )
}

function getAuthChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return null
  }
  if (!authChannel) {
    authChannel = new BroadcastChannel(AUTH_CHANNEL_NAME)
  }
  return authChannel
}

function ensureAuthChannelListener() {
  if (channelInitialized || typeof window === 'undefined') return
  const channel = getAuthChannel()
  if (!channel) return

  channelInitialized = true
  channel.onmessage = (event: MessageEvent<AuthSyncEvent>) => {
    const data = event.data
    if (!data || typeof data !== 'object') return

    if (data.type === 'TOKEN_REFRESHED' && data.accessToken) {
      setAccessToken(data.accessToken)
      authSync.onTokenRefreshed?.(data.accessToken)
    } else if (data.type === 'SESSION_CLEARED') {
      setAccessToken(null)
      authSync.onSessionCleared?.()
      if (!window.location.pathname.startsWith('/login') && !isRedirecting) {
        isRedirecting = true
        window.location.href = `/login?callbackUrl=${encodeURIComponent(window.location.pathname)}`
      }
    }
  }
}

export function broadcastAuthEvent(event: AuthSyncEvent) {
  try {
    getAuthChannel()?.postMessage(event)
  } catch {
    // Ignore errors when channel is unavailable or closing
  }
}

export function registerAuthSync(callbacks: AuthSyncCallbacks) {
  authSync = callbacks
  ensureAuthChannelListener()
}

export function setAccessToken(token: string | null) {
  accessToken = token
}

export function getAccessToken(): string | null {
  return accessToken
}

// ─────────────────────────────────────────────────────────────
// Session marker cookie helpers (readable by Next.js middleware)
// ─────────────────────────────────────────────────────────────

export function setSessionCookie() {
  if (typeof document === 'undefined') return
  const secure =
    typeof window !== 'undefined' && window.location.protocol === 'https:'
      ? '; secure'
      : ''
  document.cookie = `wms_session=1; path=/; max-age=${SESSION_COOKIE_MAX_AGE}; samesite=lax${secure}`
}

export function clearSessionCookie() {
  if (typeof document === 'undefined') return
  const secure =
    typeof window !== 'undefined' && window.location.protocol === 'https:'
      ? '; secure'
      : ''
  document.cookie = `wms_session=; path=/; max-age=0; samesite=lax${secure}`
}

// ─────────────────────────────────────────────────────────────
// Cross-tab refresh lock
// ─────────────────────────────────────────────────────────────

async function withCrossTabRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request('wms-auth-refresh', fn)
  }

  // Fallback lease mutex for non-HTTPS LAN environments where navigator.locks is unavailable
  const lockId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const leaseMs = 8000
  const deadline = Date.now() + 5000

  let acquired = false
  try {
    while (Date.now() < deadline) {
      const raw = localStorage.getItem(REFRESH_LOCK_KEY)
      const current = raw ? (JSON.parse(raw) as { id: string; expiresAt: number }) : null
      if (!current || current.expiresAt < Date.now()) {
        localStorage.setItem(
          REFRESH_LOCK_KEY,
          JSON.stringify({ id: lockId, expiresAt: Date.now() + leaseMs }),
        )
        await new Promise((r) => setTimeout(r, 5))
        const verifyRaw = localStorage.getItem(REFRESH_LOCK_KEY)
        const verify = verifyRaw
          ? (JSON.parse(verifyRaw) as { id: string; expiresAt: number })
          : null
        if (verify?.id === lockId) {
          acquired = true
          break
        }
      }
      await new Promise((r) => setTimeout(r, 50))
    }
  } catch {
    // localStorage unavailable — proceed without cross-tab lock
  }

  try {
    return await fn()
  } finally {
    if (acquired) {
      try {
        const raw = localStorage.getItem(REFRESH_LOCK_KEY)
        const current = raw ? (JSON.parse(raw) as { id: string }) : null
        if (current?.id === lockId) {
          localStorage.removeItem(REFRESH_LOCK_KEY)
        }
      } catch {
        // Ignore storage cleanup errors
      }
    }
  }
}

/**
 * Ensures a fresh access token is available.
 *
 * RULES:
 *  - When forceRefresh=false, returns cached in-memory token if present.
 *  - When forceRefresh=true (on 401), ALWAYS requests a fresh token via /auth/refresh.
 *  - NEVER calls apiFetch() — uses raw fetch() to break the recursion chain.
 *  - Deduplicates concurrent refresh calls within the tab and across tabs.
 */
export function ensureFreshToken(forceRefresh = false): Promise<string> {
  ensureAuthChannelListener()

  if (!forceRefresh && accessToken) {
    return Promise.resolve(accessToken)
  }

  if (!refreshPromise) {
    const tokenBeforeRefresh = accessToken

    refreshPromise = withCrossTabRefreshLock(async (): Promise<string> => {
      // Yield one tick so any queued BroadcastChannel message from a sibling tab
      // that just held the lock is processed before we inspect accessToken.
      await new Promise((r) => setTimeout(r, 0))
      if (accessToken && accessToken !== tokenBeforeRefresh) {
        return accessToken
      }

      // Raw fetch() — NO Content-Type header, NO body, NO Authorization header.
      const response = await fetch(`${BASE_URL}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      })

      if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        const err = new Error(
          (body as ApiError).message ?? 'Refresh token invalid or expired',
        ) as Error & { statusCode: number }
        err.statusCode = response.status
        throw err
      }

      const body = (await response.json()) as { accessToken: string }
      if (!body?.accessToken) {
        throw new Error('Refresh response did not include accessToken')
      }

      setAccessToken(body.accessToken)
      authSync.onTokenRefreshed?.(body.accessToken)
      setSessionCookie()
      broadcastAuthEvent({ type: 'TOKEN_REFRESHED', accessToken: body.accessToken })

      return body.accessToken
    }).finally(() => {
      refreshPromise = null
    })
  }

  return refreshPromise
}

// ─────────────────────────────────────────────────────────────
// Auth cleanup helper — used by apiFetch and TokenRehydrator
// ─────────────────────────────────────────────────────────────

function clearSessionAndRedirect(callbackPath?: string) {
  if (typeof window === 'undefined') return
  if (isRedirecting || window.location.pathname.startsWith('/login')) return

  isRedirecting = true
  setAccessToken(null)
  authSync.onSessionCleared?.()
  try {
    sessionStorage.removeItem('wms-auth')
  } catch {
    // sessionStorage may be unavailable in some contexts
  }
  clearSessionCookie()
  broadcastAuthEvent({ type: 'SESSION_CLEARED' })

  const cb = callbackPath ?? window.location.pathname
  window.location.href = `/login?callbackUrl=${encodeURIComponent(cb)}`
}

// ─────────────────────────────────────────────────────────────
// Core fetch wrapper
// ─────────────────────────────────────────────────────────────

async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  retry = true,
): Promise<T> {
  ensureAuthChannelListener()

  const requestToken = accessToken
  const hasJsonBody =
    typeof init.body === 'string' && init.body.length > 0
  const headers: Record<string, string> = {
    ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
    ...(init.headers as Record<string, string> ?? {}),
  }

  if (requestToken && !isPublicAuthPath(path)) {
    headers['Authorization'] = `Bearer ${requestToken}`
  }

  const response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers,
    credentials: 'include',
  })

  // ── 401 handling — attempt silent refresh then retry exactly once ──
  if (response.status === 401 && !isPublicAuthPath(path)) {
    if (retry) {
      // Another concurrent request or tab already refreshed the token while ours was in-flight
      if (accessToken && accessToken !== requestToken) {
        return apiFetch<T>(path, init, false)
      }

      try {
        await ensureFreshToken(true)
      } catch (err: unknown) {
        const status = (err as { statusCode?: number })?.statusCode
        if (status === 401 || status === 403) {
          clearSessionAndRedirect()
        }
        throw err
      }

      return apiFetch<T>(path, init, false)
    }

    // Freshly refreshed token was still rejected with 401
    clearSessionAndRedirect()
    throw {
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Session expired. Please log in again.',
    } satisfies ApiError
  }

  if (!response.ok) {
    const error = (await response.json().catch(() => ({
      statusCode: response.status,
      error: 'Request Failed',
      message: response.statusText,
    }))) as ApiError
    throw error
  }

  // 204 No Content
  if (response.status === 204) {
    return undefined as T
  }

  return response.json() as Promise<T>
}

// ─────────────────────────────────────────────────────────────
// HTTP method helpers
// ─────────────────────────────────────────────────────────────

export const api = {
  get: <T>(path: string) => apiFetch<T>(path),
  post: <T>(path: string, body?: unknown) =>
    apiFetch<T>(
      path,
      body !== undefined
        ? { method: 'POST', body: JSON.stringify(body) }
        : { method: 'POST' },
    ),
  put: <T>(path: string, body?: unknown) =>
    apiFetch<T>(
      path,
      body !== undefined
        ? { method: 'PUT', body: JSON.stringify(body) }
        : { method: 'PUT' },
    ),
  patch: <T>(path: string, body?: unknown) =>
    apiFetch<T>(
      path,
      body !== undefined
        ? { method: 'PATCH', body: JSON.stringify(body) }
        : { method: 'PATCH' },
    ),
  delete: <T>(path: string) => apiFetch<T>(path, { method: 'DELETE' }),
}

export { clearSessionAndRedirect }
