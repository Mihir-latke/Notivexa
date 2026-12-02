import axios from 'axios'
import toast from 'react-hot-toast'

function resolveApiBaseUrl(rawUrl) {
  const cleaned = String(rawUrl || '/api').trim().replace(/\/+$/, '')
  if (!cleaned) return '/api'
  // Guard against misconfigured protocol-missing slashes (e.g. https:notivexa.onrender.com/api)
  if (/^https?:[^/]/i.test(cleaned)) {
    return cleaned.replace(/^(https?:)/i, '$1//')
  }
  return cleaned
}

const API_BASE_URL = resolveApiBaseUrl(import.meta.env?.VITE_API_URL)

// ─── Render Cold-Start Manager ───────────────────────────────────────────────
// Render free-tier servers spin down after 15 min inactivity and take ~30–60s
// to wake. This module pings /api/health in the background, shows a friendly
// banner while the server boots, and auto-dismisses when it's ready.

let serverReady = false       // Set to true once /api/health returns 200
let pingInterval = null        // ID for the polling interval
let warmupToastId = null       // react-hot-toast ID so we can dismiss it
let warmupStarted = false      // Guard so we start pinging only once

function formatWarmupTime(secs) {
  if (secs < 60) return `${secs}s`
  return `${Math.floor(secs / 60)}m ${secs % 60}s`
}

let warmupPromise = null

export function isTransientConnectionError(err) {
  if (!err || err.code === 'ERR_CANCELED') return false
  if (!err.response) {
    return (
      err.code === 'ERR_NETWORK' ||
      err.code === 'ECONNABORTED' ||
      err.code === 'ECONNREFUSED' ||
      err.message === 'Network Error'
    )
  }
  const status = err.response.status
  const serverErrorMsg = err.response?.data?.error
  if (status === 503 && typeof serverErrorMsg === 'string') {
    return /database.*(?:connecting|unavailable)/i.test(serverErrorMsg)
  }
  return status === 502 || status === 503 || status === 504
}

function isBackendHealthyResponse(res) {
  return res?.status === 200 && (res.data?.status === 'ok' || res.data?.status === 'degraded')
}

function markServerReady() {
  serverReady = true
  if (pingInterval) {
    clearInterval(pingInterval)
    pingInterval = null
  }
  if (warmupStarted || warmupToastId) {
    warmupStarted = false
    toast.success('✅ Server ready!', { id: 'server-warmup', duration: 2500 })
    warmupToastId = null
  }
}

export async function waitForBackendReady(maxWaitMs = 45000) {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    try {
      const res = await axios.get(`${API_BASE_URL}/health`, { timeout: 6000 })
      if (isBackendHealthyResponse(res)) {
        markServerReady()
        return true
      }
    } catch {
      // Wait and poll again
    }
    await new Promise(r => setTimeout(r, 2000))
  }
  return false
}

export function startServerWarmup() {
  if (warmupStarted) return warmupPromise
  warmupStarted = true

  // Show a dismissable loading toast immediately
  warmupToastId = toast.loading(
    '⏳ Backend server starting up… Please wait (usually 20–60s)',
    { duration: Infinity, id: 'server-warmup' }
  )

  let elapsed = 0
  const MAX_WAIT_SECS = 120   // give up after 2 minutes

  warmupPromise = new Promise((resolve) => {
    pingInterval = setInterval(async () => {
      elapsed += 5
      try {
        const res = await axios.get(`${API_BASE_URL}/health`, { timeout: 8000 })
        if (isBackendHealthyResponse(res)) {
          markServerReady()
          resolve(true)
          return
        }
      } catch {
        // Still booting — ignore error and keep pinging
      }

      if (elapsed >= MAX_WAIT_SECS) {
        clearInterval(pingInterval)
        pingInterval = null
        warmupStarted = false
        toast.error(
          '⚠️ Server is taking longer than usual. Try refreshing the page.',
          { id: 'server-warmup', duration: 8000 }
        )
        resolve(false)
      } else {
        // Update the loading message with live elapsed time
        toast.loading(
          `⏳ Server warming up… (${formatWarmupTime(elapsed)} elapsed — usually finishes in 30–60s)`,
          { id: 'server-warmup', duration: Infinity }
        )
      }
    }, 5000)   // poll every 5 seconds
  })

  return warmupPromise
}

// Probe once on module load — if server responds instantly it's already warm
;(async () => {
  try {
    const res = await axios.get(`${API_BASE_URL}/health`, { timeout: 5000 })
    if (isBackendHealthyResponse(res)) {
      serverReady = true
    }
  } catch {
    // Server is cold — warmup will be triggered by first 503/network error
  }
})()

// ─── Axios Instance ───────────────────────────────────────────────────────────
const api = axios.create({ baseURL: API_BASE_URL, timeout: 180000 })

api.interceptors.request.use(cfg => {
  const t = localStorage.getItem('ntv_token')
  if (t) cfg.headers.Authorization = `Bearer ${t}`
  cfg.headers.Accept = 'application/json'
  if (!(cfg.data instanceof FormData) && !cfg.headers['Content-Type']) {
    cfg.headers['Content-Type'] = 'application/json'
  }
  return cfg
})

api.interceptors.response.use(
  r => {
    serverReady = true
    return r
  },
  async err => {
    const status = err.response?.status
    const isTransient = isTransientConnectionError(err)

    // ── 401 → redirect to login (unless already on auth pages)
    if (status === 401) {
      const p = typeof window !== 'undefined' ? window.location.pathname : ''
      if (p !== '/login' && p !== '/register' && p !== '/forgot-password') {
        localStorage.removeItem('ntv_token')
        localStorage.removeItem('ntv_user')
        window.location.href = '/login'
      }
      return Promise.reject(err)
    }

    // Tag error if a prior retry experienced a transient connection drop
    if (err.config?._hadTransientNetworkError) {
      err.wasRetriedAfterNetworkError = true
    }

    // ── Automatically retry idempotent requests on ERR_CONNECTION_CLOSED / 502 / 503
    const cfg = err.config
    const hasIdempotencyKey = Boolean(
      typeof cfg?.headers?.get === 'function'
        ? cfg.headers.get('X-Idempotency-Key')
        : (cfg?.headers?.['X-Idempotency-Key'] || cfg?.headers?.['x-idempotency-key'])
    )
    if (isTransient && cfg && (hasIdempotencyKey || cfg.retryOnTransientError)) {
      cfg._retryCount = (cfg._retryCount || 0) + 1
      cfg._hadTransientNetworkError = true
      if (cfg._retryCount <= 2) {
        serverReady = false
        startServerWarmup()
        await new Promise(r => setTimeout(r, 1200 * cfg._retryCount))
        await waitForBackendReady(45000)
        return api.request(cfg)
      }
    }

    // ── 503 / 502 / network error → server is cold-starting or restarting
    if (isTransient) {
      serverReady = false
      startServerWarmup()
      // Suppress the generic "Server error" toast for transient startup failures
      return Promise.reject(err)
    }

    // ── Generic 5xx errors (never hide 500s; let caller show inline state without duplicate toasts)
    if (status >= 500) {
      const msg = err.response?.data?.error || 'Server error. Please try again.'
      toast.error(msg)
      err._toastShown = true
    }

    return Promise.reject(err)
  }
)

// ─── Authenticated Media URL Utility ─────────────────────────────────────────
export const getAuthedMediaUrl = (url) => {
  if (!url || typeof url !== 'string') return ''
  let normalized = url.trim()
  if (!normalized) return ''
  if (normalized.startsWith('data:') || normalized.startsWith('blob:')) return normalized
  if (/^https?:[^/]/i.test(normalized)) {
    normalized = normalized.replace(/^(https?:)/i, '$1//')
  }

  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('ntv_token') : null
  if (!token) return normalized

  try {
    if (normalized.startsWith('http://') || normalized.startsWith('https://')) {
      const parsed = new URL(normalized)
      if (typeof window !== 'undefined' && parsed.origin !== window.location.origin) {
        return normalized
      }
    }
  } catch {}

  const cleanUrl = normalized.replace(/([?&])token=[^&]+(&|$)/, '$1').replace(/[?&]$/, '')
  const separator = cleanUrl.includes('?') ? '&' : '?'
  return `${cleanUrl}${separator}token=${encodeURIComponent(token)}`
}

export const getMediaUrlWithToken = getAuthedMediaUrl

export default api
