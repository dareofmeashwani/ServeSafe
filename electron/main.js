const {
  app,
  BrowserWindow,
  BrowserView,
  ipcMain,
  session,
  shell,
  dialog,
  Menu,
  clipboard,
  nativeTheme,
  systemPreferences,
} = require('electron')
const path = require('path')
const { randomBytes, scryptSync, timingSafeEqual } = require('crypto')
const storeKey = require('./storeKey')
const security = require('./security')
const privacy = require('./privacy')
const filterEngine = require('./filterEngine')
const fingerprint = require('./fingerprint')
const bounceTracker = require('./bounceTracker')

let store  // set to the encrypted electron-store instance in app.whenReady()
const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged

// ─── macOS GPU helper fix (development / unsigned builds) ─────────────────────
// Without code-signing entitlements the separate GPU helper process can't get
// sandbox extensions to its own app bundle or VideoProcessing.framework.
// Running the GPU thread in-process (main process is not sandboxed) avoids
// spawning the helper entirely, fixing both errors without affecting rendering.
if (process.platform === 'darwin' && !app.isPackaged) {
  app.commandLine.appendSwitch('in-process-gpu')
}

// Prevent WebRTC from leaking the local LAN IP — only the public interface is used
app.commandLine.appendSwitch('webrtc-ip-handling-policy', 'default_public_interface_only')

// Use Chromium's "basic" password/cookie store instead of the OS keychain.
// Without this, Chromium's OSCrypt accesses the macOS "Safe Storage" Keychain
// (and Secret Service on Linux) to derive a cookie-encryption key, which pops a
// keychain-access prompt on launch. Our browsing session is already in-memory
// only (non-persistent partition), so there is no on-disk cookie store that
// needs OS-backed encryption — the keychain access is pure overhead here.
app.commandLine.appendSwitch('password-store', 'basic')

// Enforce per-first-party-site isolation of client-side state. These Chromium
// features partition a third party's storage, cookies, HTTP cache and network
// state by the TOP-LEVEL site, so a tracker embedded on siteA.com and siteB.com
// can no longer correlate a user across them via shared localStorage/cookies.
// This is the non-breaking equivalent of Firefox's Total Cookie Protection and
// is what Chrome itself ships by default; enabling explicitly pins the behavior.
app.commandLine.appendSwitch('enable-features', [
  'ThirdPartyStoragePartitioning',
  'PartitionedCookies',
  'PartitionConnectionsByNetworkIsolationKey',
].join(','))

// ─── Zero telemetry & data minimization ─────────────────────────────────────────
// Strip every background "phone-home" Chromium performs by default so the browser
// never reports your activity to Google or any developer endpoint — the LibreWolf /
// Waterfox model. Electron itself sends no usage metrics and we never start the
// crashReporter, so nothing is uploaded; these switches additionally silence the
// Chromium subsystems that would otherwise make their own background requests.
// They are a permanent hardening baseline: Chromium reads them at process start
// (before app `ready`), so they can't be a runtime toggle.
//
//  • disable-background-networking — umbrella kill-switch for background requests:
//    variations/field-trial seed fetches, GCM, captive-portal probes, etc.
//  • disable-component-update      — no "component updater" pings to Google.
//  • disable-domain-reliability    — no network-error beacons to Google.
//  • disable-breakpad              — disable the crash handler's upload path.
//  • no-pings                      — never send <a ping> hyperlink-audit pings.
//  • disable-sync                  — no account sync traffic (unused anyway).
//  • disable-field-trial-config    — no Google "variations" experiments.
for (const sw of [
  'disable-background-networking',
  'disable-component-update',
  'disable-domain-reliability',
  'disable-breakpad',
  'no-pings',
  'disable-sync',
  'disable-field-trial-config',
]) app.commandLine.appendSwitch(sw)

// Disable individual features that make their own calls to Google servers:
//  • OptimizationHints / OptimizationGuideModelDownloading — periodic hint fetches.
//  • AutofillServerCommunication — field-classification queries (local autofill still works).
//  • MediaRouter / DialMediaRouteProvider — Cast discovery + background mDNS chatter.
//  • Translate — sends page text to Google's translation API.
//  • SegmentationPlatform / PrivacySandboxAdsAPIs / BrowsingTopics — behavioural
//    profiling / ad-measurement that reports back to ad infrastructure.
app.commandLine.appendSwitch('disable-features', [
  'OptimizationHints',
  'OptimizationGuideModelDownloading',
  'AutofillServerCommunication',
  'MediaRouter',
  'DialMediaRouteProvider',
  'Translate',
  'SegmentationPlatform',
  'PrivacySandboxAdsAPIs',
  'BrowsingTopics',
  // WebGPU exposes GPU adapter identity (vendor / architecture / device /
  // driver description) through navigator.gpu.requestAdapter(), a high-entropy
  // fingerprint that bypasses the WebGL vendor/renderer spoof in the
  // anti-fingerprint content script. Disable the whole subsystem so navigator.gpu
  // is absent; the content script also deletes it as belt-and-suspenders.
  'WebGPU',
].join(','))

// Belt-and-suspenders: hard-disable metrics/crash collection via env vars that
// Chromium's metrics service and Crashpad honour, independent of the switches above.
process.env.GOOGLE_API_KEY = 'no'
process.env.GOOGLE_DEFAULT_CLIENT_ID = 'no'
process.env.GOOGLE_DEFAULT_CLIENT_SECRET = 'no'

// ─── Encrypted DNS (DNS-over-HTTPS) ─────────────────────────────────────────────
// RFC 8484 DoH resolvers. Which one to trust is a user choice (Privacy panel): even
// over HTTPS the resolver operator sees the full list of domains you visit, so the
// network can't snoop but the chosen operator still can. The built-in presets are
// public resolvers with published no-logging / privacy policies.
//
// IP-LITERAL templates on purpose. If these were hostnames (cloudflare-dns.com,
// dns.google) Chromium would have to resolve the DoH server's OWN name once at
// startup via the system resolver before encrypted DNS is available — the
// "bootstrap leak": a single plaintext query handed to the OS and the LAN. Using
// the resolvers' anycast IPs directly means NO lookup ever reaches the operating
// system; the very first query already goes over HTTPS. Each provider's TLS
// certificate carries its anycast IPs (v4 + v6) in the SANs, so certificate
// validation still succeeds, and both families are listed so an IPv6-only network
// still has a reachable encrypted resolver.
const DOH_PROVIDERS = {
  cloudflare: [
    'https://1.1.1.1/dns-query',
    'https://[2606:4700:4700::1111]/dns-query',
  ],
  quad9: [
    'https://9.9.9.9/dns-query',
    'https://[2620:fe::fe]/dns-query',
  ],
  google: [
    'https://8.8.8.8/dns-query',
    'https://[2001:4860:4860::8888]/dns-query',
  ],
}

// Resolves the active DoH server list from the user's settings. A 'custom' provider
// uses the user-supplied https:// template verbatim (note: a hostname-based custom
// URL reintroduces a one-time bootstrap lookup — that's the user's call). Anything
// invalid falls back to the Cloudflare preset so Secure DNS never silently breaks.
function getDohServers() {
  const s = privacy.getSettings()
  if (s.dnsProvider === 'custom') {
    const u = typeof s.customDohUrl === 'string' ? s.customDohUrl.trim() : ''
    if (/^https:\/\/[^\s]+$/i.test(u)) return [u]
    return DOH_PROVIDERS.cloudflare
  }
  return DOH_PROVIDERS[s.dnsProvider] || DOH_PROVIDERS.cloudflare
}

// ─── Ephemeral browsing session ────────────────────────────────────────────────
// All browsing runs in an IN-MEMORY session partition. Because the partition name
// has no 'persist:' prefix, Chromium keeps every scrap of network/session state —
// cookies, HTTP cache, localStorage, IndexedDB, service workers, the host-resolver
// cache — in RAM only. Nothing is ever written to disk, so no other process on the
// machine can read it, and it all vanishes when the app exits. Deliberate user data
// (history, bookmarks, settings) is unaffected: that lives in the separate AES-GCM
// encrypted store (servesafe.json), not in the Chromium session. Incognito tabs use
// their own equally-ephemeral 'incognito' partition.
const MAIN_PARTITION = 'servesafe'
function mainSession() { return session.fromPartition(MAIN_PARTITION) }

// Applies the current Secure-DNS setting to Chromium's host resolver. Must be
// called after the `ready` event. Safe to call again when the setting changes;
// the host resolver cache is flushed so the new mode takes effect immediately.
function applySecureDns() {
  const enabled = privacy.getSettings().secureDns
  try {
    app.configureHostResolver({
      enableBuiltInResolver: true,
      secureDnsMode: enabled ? 'secure' : 'off',
      secureDnsServers: enabled ? getDohServers() : [],
      enableAdditionalDnsQueryTypes: true,
    })
  } catch (err) {
    console.warn('[ServeSafe] configureHostResolver failed:', err.message)
  }
  try { mainSession().clearHostResolverCache() } catch {}
  try { session.fromPartition('incognito').clearHostResolverCache() } catch {}
}

// ─── TLS version floor ──────────────────────────────────────────────────────────
// Refuse connections that negotiate a TLS version below the user's configured
// minimum. 'tls1.2' is the default (TLS 1.0/1.1 are deprecated and broken); the
// setting is user-configurable via the Privacy panel. setSSLConfig is per-session,
// so it must be applied to every browsing session and re-applied when the setting
// changes at runtime.
function getMinTls() {
  const v = privacy.getSettings().minTlsVersion
  return privacy.TLS_VERSIONS.includes(v) ? v : 'tls1.2'
}

function applyTlsFloor(sess) {
  try { sess.setSSLConfig({ minVersion: getMinTls() }) } catch (err) {
    console.warn('[ServeSafe] setSSLConfig failed:', err.message)
  }
}

// Re-apply the TLS floor to every browsing session (used on live setting change).
function applyTlsConfig() {
  applyTlsFloor(mainSession())
  try { applyTlsFloor(session.fromPartition('incognito')) } catch {}
}

// ─── Optional SOCKS/HTTP proxy (IP-level privacy) ───────────────────────────────
// OFF by default. Routes all browsing traffic through a user-supplied proxy — e.g.
// a local Tor daemon (socks5://127.0.0.1:9050) — so sites and the ISP see the
// proxy's exit IP, not the user's. NOTHING is proxied unless the user both enables
// the toggle AND supplies a valid proxy URL: getProxyRules() returns null otherwise
// and the session is forced to a direct connection.
const PROXY_SCHEMES = new Set(['socks5:', 'socks4:', 'http:', 'https:'])

// Returns a normalized `scheme://host:port` rule string, or null when proxying
// should not happen (disabled, empty, or malformed). The null case is load-bearing:
// it's what guarantees "do not execute until enabled".
function getProxyRules() {
  const s = privacy.getSettings()
  if (!s.proxyEnabled) return null
  const raw = typeof s.proxyUrl === 'string' ? s.proxyUrl.trim() : ''
  if (!raw) return null
  try {
    const u = new URL(raw)
    if (!PROXY_SCHEMES.has(u.protocol) || !u.hostname || !u.port) return null
    return `${u.protocol}//${u.hostname}:${u.port}`
  } catch { return null }
}

async function applyProxy(sess) {
  const rules = getProxyRules()
  try {
    if (rules) {
      // '<local>' keeps loopback/intranet destinations off the proxy (they never
      // leave the machine anyway, and routing them through e.g. Tor would just fail).
      await sess.setProxy({ proxyRules: rules, proxyBypassRules: '<local>' })
    } else {
      // Disabled or invalid → explicit direct connection, clearing any prior proxy.
      await sess.setProxy({ mode: 'direct' })
    }
  } catch (err) {
    console.warn('[ServeSafe] setProxy failed:', err.message)
  }
}

// Re-apply the proxy to every browsing session (used on live setting change).
function applyProxyConfig() {
  applyProxy(mainSession())
  try { applyProxy(session.fromPartition('incognito')) } catch {}
}

// ─── Per-window state ─────────────────────────────────────────────────────────
// Each BrowserWindow gets its own state object so multiple windows are fully
// isolated: separate tab sets, BrowserViews, overlay flags, chrome heights, etc.
const windowStates = new Map()  // winId -> state

function createWindowState(win) {
  return {
    win,
    browserViews:         new Map(),  // tabId -> BrowserView
    trackerStats:         new Map(),  // tabId -> count
    adStats:              new Map(),  // tabId -> count
    cryptoMiningStats:    new Map(),  // tabId -> count
    activeTabId:          null,
    chromeHeight:         88,
    chromeHeightTimer:    null,
    overlayActive:        false,
  }
}

// ─── Window state lookups ──────────────────────────────────────────────────────
function getWS(senderWebContents) {
  for (const ws of windowStates.values()) {
    if (ws.win.webContents === senderWebContents) return ws
  }
  return null
}

function getWSByViewWebContentsId(wcId) {
  for (const ws of windowStates.values()) {
    for (const view of ws.browserViews.values()) {
      try { if (view.webContents.id === wcId) return ws } catch {}
    }
  }
  return null
}

function sendToWindow(ws, channel, payload) {
  if (ws && ws.win && !ws.win.isDestroyed()) ws.win.webContents.send(channel, payload)
}

// ─── Global state (shared across all windows) ─────────────────────────────────
const incognitoTabs = new Set()  // tabIds using the incognito session (globally unique)
const downloads = []             // in-memory download list, shown in all windows
const pendingDownloads = new Map() // id -> { item } — awaiting user confirm

// Pending permission requests: id -> callback (keyed globally; permissions span windows)
const pendingPermissions = new Map()
let permCounter = 0
function newPermId() { return `perm_${++permCounter}` }

// Debounced history write state
let historyBatch = null
let historyFlushTimer = null

// ── Auto-lock idle tracking ────────────────────────────────────────────────────
let isAppLocked = true       // mirrors the renderer lock state; idle timer skips when true
let lastActivity = Date.now()
let idleCheckTimer = null

function resetActivity() {
  lastActivity = Date.now()
}

// ── URL validation helpers ─────────────────────────────────────────────────────
const MAX_URL_LENGTH = 2048
const MAX_TITLE_LENGTH = 500

const DEFAULT_SHORTCUTS = [
  { id: 'gs', label: 'Google',    icon: '🔍', url: 'https://google.com'   },
  { id: 'yt', label: 'YouTube',   icon: '▶️',  url: 'https://youtube.com'  },
  { id: 'gh', label: 'GitHub',    icon: '🐙', url: 'https://github.com'   },
  { id: 'wp', label: 'Wikipedia', icon: '📖', url: 'https://wikipedia.org' },
]

function isSafeUrl(url) {
  if (typeof url !== 'string' || url.length > MAX_URL_LENGTH) return false
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch { return false }
}

// Exact loopback test. Must NOT use a prefix like hostname.startsWith('127.') —
// that also matches attacker-registered names such as "127.0.0.1.evil.com", which
// would then be wrongly exempted from HTTPS-Only and served over plaintext http://.
// 127.0.0.0/8 is entirely loopback, so any valid 127.x.x.x is accepted, but only
// as the whole hostname (the anchored regex rejects extra labels).
function isLoopbackHost(hostname) {
  return hostname === 'localhost' ||
         hostname === '::1' || hostname === '[::1]' ||
         /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

// Returns true for RFC-1918 private ranges, loopback, link-local, and ULA IPv6.
// Used to gate the allowPrivateNetwork setting — blocked by default so a
// malicious page cannot probe internal services.
function isPrivateHost(hostname) {
  if (isLoopbackHost(hostname)) return true
  // Strip brackets from IPv6 literals (e.g. [fc00::1] → fc00::1)
  const h = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1) : hostname
  // RFC-1918 IPv4 private ranges
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  const m172 = h.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/)
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true
  // Link-local IPv4
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  // ULA / link-local IPv6 (fc00::/7 and fe80::/10)
  if (/^fe[89ab][0-9a-f]:/i.test(h) || /^f[cd][0-9a-f]{2}:/i.test(h)) return true
  return false
}

// ── IPC lock guard ─────────────────────────────────────────────────────────────
// Wraps sensitive IPC handlers so they throw while the app is locked.
// Prevents a compromised renderer from accessing user data before authentication.
function requireUnlocked(handler) {
  return async (event, ...args) => {
    if (isAppLocked) throw new Error('[ServeSafe] browser is locked')
    return handler(event, ...args)
  }
}

// ─── Security: block dangerous protocols globally ─────────────────────────────
app.on('web-contents-created', (_, contents) => {
  contents.on('will-navigate', (event, url) => {
    // Block schemes that can be abused for injection or phishing.
    // data: / blob: can host full HTML pages that look like real sites.
    // file: bypasses origin isolation.
    // Only http:, https:, and about: are permitted.
    if (/^(javascript|vbscript|data|blob|file):/i.test(url)) event.preventDefault()
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
})

// ─── Domain isolation helpers ──────────────────────────────────────────────────
// Two hosts are "same site" if they are identical or one is a subdomain of the
// other (e.g. www.site.com ↔ site.com). Used to decide whether a cookie is being
// set/sent in a first-party or third-party context.
function isSameSite(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  return a.endsWith('.' + b) || b.endsWith('.' + a)
}

// Harden Set-Cookie headers so cookies that survive are isolated to their origin:
//  • No SameSite attribute → SameSite=Lax (matches the modern browser default;
//    prevents the cookie from riding along on cross-site sub-requests/POSTs).
//  • SameSite=None without Secure → add Secure (spec-required; Chromium rejects
//    such cookies outright otherwise — this fixes, not breaks, the cookie).
// Correctly-configured cross-site cookies (SameSite=None; Secure) are untouched.
function hardenSetCookie(cookies) {
  const list = Array.isArray(cookies) ? cookies : [cookies]
  return list.map(c => {
    if (typeof c !== 'string') return c
    const hasSameSite = /;\s*samesite=/i.test(c)
    const isNone = /;\s*samesite=none/i.test(c)
    const hasSecure = /;\s*secure\b/i.test(c)
    if (!hasSameSite) return c + '; SameSite=Lax'
    if (isNone && !hasSecure) return c + '; Secure'
    return c
  })
}

// ─── Fine-grained permissions ───────────────────────────────────────────────────
// Managed permission types that support per-site overrides + a global default.
// camera/microphone come from Electron's combined 'media' request (split by
// details.mediaTypes); clipboard covers clipboard-read; midi covers midi/midiSysex.
const PERMISSION_TYPES = ['camera', 'microphone', 'geolocation', 'notifications', 'clipboard', 'midi']
const PERMISSION_POLICIES = ['ask', 'allow', 'block']
// Hard-coded fallback defaults. clipboard is 'allow' to preserve the prior
// auto-grant of clipboard-read; everything else prompts until the user decides.
const PERMISSION_DEFAULTS_FALLBACK = {
  camera: 'ask', microphone: 'ask', geolocation: 'ask',
  notifications: 'ask', clipboard: 'allow', midi: 'ask',
}

function getPermissionDefaults() {
  return { ...PERMISSION_DEFAULTS_FALLBACK, ...(store.get('permissionDefaults', {}) || {}) }
}

// Map an Electron permission (+ request details) to our managed types. Returns an
// empty array for permissions we don't manage (caller keeps the legacy behavior).
function mapPermissionTypes(permission, details) {
  switch (permission) {
    case 'media': {
      const mt = (details && details.mediaTypes) || []
      const types = []
      if (mt.includes('video')) types.push('camera')
      if (mt.includes('audio')) types.push('microphone')
      return types.length ? types : ['camera', 'microphone']
    }
    case 'clipboard-read': return ['clipboard']
    case 'midi':
    case 'midiSysex':      return ['midi']
    case 'geolocation':    return ['geolocation']
    case 'notifications':  return ['notifications']
    default:               return []
  }
}

// Resolve 'allow' | 'block' | 'ask' for an origin + managed type: a per-site
// override wins, otherwise the global default.
function resolvePermission(origin, type) {
  const perms = store.get('permissions', {})
  let siteVal = perms?.[origin]?.[type]
  // Legacy fallback: honor an old combined 'media' grant for camera/microphone.
  if (siteVal === undefined && (type === 'camera' || type === 'microphone')) {
    siteVal = perms?.[origin]?.media
  }
  if (typeof siteVal === 'boolean') return siteVal ? 'allow' : 'block'
  const def = getPermissionDefaults()[type]
  return PERMISSION_POLICIES.includes(def) ? def : 'ask'
}

// Shows a permission prompt in the owning window and records the pending request.
// `types` are the managed types (or [rawPermission] for unmanaged ones) that the
// renderer's answer will be written to. origin/types are bound here in the main
// process and never trusted from the renderer echo.
function promptPermission(wc, origin, types, displayType, callback) {
  const id = newPermId()
  pendingPermissions.set(id, { callback, origin, types })
  setTimeout(() => {
    const pending = pendingPermissions.get(id)
    if (pending) { pending.callback(false); pendingPermissions.delete(id) }
  }, 30_000)
  const ownerWS = getWSByViewWebContentsId(wc.id) || [...windowStates.values()][0]
  sendToWindow(ownerWS, 'permission-request', { id, origin, permission: displayType, types })
}

// ─── Session setup helper (used for both default and incognito sessions) ───────
function setupSession(sess, { incognito = false } = {}) {
  const SAFE_PERMISSIONS = ['clipboard-sanitized-write', 'fullscreen']

  // Enforce the minimum TLS version for this session (user-configurable; default
  // tls1.2). Downgraded TLS 1.0/1.1 handshakes are refused outright.
  applyTlsFloor(sess)

  // Apply the optional proxy (no-op direct connection unless the user enabled it
  // and supplied a valid proxy URL).
  applyProxy(sess)

  // Permission request handler — resolves per-site override → global default, and
  // only prompts when the decision is still 'ask'. A combined media request is
  // split into camera/microphone and granted only if BOTH resolve to allow.
  sess.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (SAFE_PERMISSIONS.includes(permission)) { callback(true); return }

    const origin = (() => { try { return new URL(wc.getURL()).origin } catch { return '' } })()

    // Auto-grant geolocation when a custom (spoofed) location is active
    if (permission === 'geolocation') {
      const loc = store.get('location', null)
      if (loc && loc.id !== 'auto') { callback(true); return }
    }

    const types = mapPermissionTypes(permission, details)

    if (types.length === 0) {
      // Unmanaged permission — keep the legacy saved-decision-or-prompt behavior,
      // keyed by the raw Electron permission name.
      const saved = store.get('permissions', {})?.[origin]?.[permission]
      if (saved !== undefined) { callback(saved === true); return }
      promptPermission(wc, origin, [permission], permission, callback)
      return
    }

    const resolutions = types.map(t => resolvePermission(origin, t))
    if (resolutions.includes('block')) { callback(false); return }
    if (resolutions.every(r => r === 'allow')) { callback(true); return }
    promptPermission(wc, origin, types, types[0], callback)
  })

  sess.setPermissionCheckHandler((wc, permission) => {
    if (SAFE_PERMISSIONS.includes(permission)) return true
    const origin = (() => { try { return new URL(wc.getURL()).origin } catch { return '' } })()
    if (permission === 'geolocation') {
      const loc = store.get('location', null)
      if (loc && loc.id !== 'auto') return true
    }
    const types = mapPermissionTypes(permission, null)
    if (types.length === 0) {
      return store.get('permissions', {})?.[origin]?.[permission] === true
    }
    return types.every(t => resolvePermission(origin, t) === 'allow')
  })

  // Request blocking: synchronous check — all lookups are in-memory Set/array operations.
  // Must be synchronous; Electron 44's network service crashes when onBeforeRequest
  // callbacks are async and concurrent requests pile up before the promise resolves.
  // ws://wss:// are listed explicitly: the '*' scheme in a match pattern only covers
  // http/https, so without these, WebSocket connections (e.g. browser miners talking
  // to a mining pool, or WebSocket-based trackers) would evade blocking entirely.
  sess.webRequest.onBeforeRequest({ urls: ['*://*/*', 'ws://*/*', 'wss://*/*'] }, (details, cb) => {
    const settings = privacy.getSettings()
    let cancel = false
    let reason = null

    // Bounce-tracking debounce: if this top-level navigation is a known redirector
    // carrying its real destination, jump straight there so the tracker host is
    // never contacted. Main-frame only; decloak is a pure synchronous string parse.
    if (settings.blockBounceTracking && details.resourceType === 'mainFrame') {
      const dest = bounceTracker.decloak(details.url)
      if (dest) { cb({ redirectURL: dest }); return }
    }

    try {
      const { hostname } = new URL(details.url)
      const blocklist = store?.get('blocklist', []) ?? []

      if (blocklist.includes(hostname)) {
        cancel = true; reason = 'blocklist'
      } else if (!settings.allowPrivateNetwork && isPrivateHost(hostname)) {
        cancel = true; reason = 'private-network'
      } else if (settings.httpsOnly && details.url.startsWith('http://') &&
                 !isLoopbackHost(hostname)) {
        cancel = true; reason = 'https-only'
      } else if (settings.blockTrackers && filterEngine.matchTrackers(details)) {
        cancel = true; reason = 'tracker'
      } else if (settings.blockAds && filterEngine.matchAds(details)) {
        cancel = true; reason = 'ad'
      } else if (settings.blockCryptoMining && filterEngine.matchCryptoMiner(details)) {
        cancel = true; reason = 'cryptomining'
      }
    } catch { /* unparseable URL — allow through */ }

    if (cancel && (reason === 'tracker' || reason === 'ad' || reason === 'cryptomining')) {
      const ownerWS = getWSByViewWebContentsId(details.webContentsId)
      if (ownerWS) {
        let tabId
        for (const [id, v] of ownerWS.browserViews) {
          try { if (v.webContents.id === details.webContentsId) { tabId = id; break } } catch {}
        }
        if (tabId) {
          if (reason === 'tracker') {
            const count = (ownerWS.trackerStats.get(tabId) || 0) + 1
            ownerWS.trackerStats.set(tabId, count)
            sendToWindow(ownerWS, 'tracker-blocked', { tabId, url: details.url, count })
          } else if (reason === 'ad') {
            const count = (ownerWS.adStats.get(tabId) || 0) + 1
            ownerWS.adStats.set(tabId, count)
            sendToWindow(ownerWS, 'ad-blocked', { tabId, url: details.url, count })
          } else {
            const count = (ownerWS.cryptoMiningStats.get(tabId) || 0) + 1
            ownerWS.cryptoMiningStats.set(tabId, count)
            sendToWindow(ownerWS, 'cryptomining-blocked', { tabId, url: details.url, count })
          }
        }
      }
    }
    if (cancel && reason === 'https-only') {
      const ownerWS = getWSByViewWebContentsId(details.webContentsId)
        || [...windowStates.values()][0]
      sendToWindow(ownerWS, 'https-only-blocked', { url: details.url })
    }

    cb({ cancel })
  })

  // Request header privacy: strip fingerprinting vectors, enforce privacy signals
  sess.webRequest.onBeforeSendHeaders((details, cb) => {
    const settings = privacy.getSettings()
    const headers = { ...details.requestHeaders }

    // Privacy opt-out signals
    if (settings.doNotTrack) headers['DNT'] = '1'
    if (settings.globalPrivacyControl) headers['Sec-GPC'] = '1'

    // Strip ALL Client Hints (case-insensitive, by prefix). These expose the OS,
    // OS version, CPU architecture, device model and the exact browser build to
    // every server — which would re-leak the real identity and partly undo the
    // per-site User-Agent rotation. Sweeping by the `sec-ch-` prefix catches every
    // hint regardless of the casing Chromium uses (header names are not reliably
    // title-cased here) and future hints we haven't enumerated — including
    // Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, etc.
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase().startsWith('sec-ch-')) delete headers[name]
    }

    // Normalize Accept-Language — full locale (e.g. de-DE) is a fingerprint vector
    headers['Accept-Language'] = 'en-US,en;q=0.9'

    // Remove Google's proprietary Chrome client-data header sent to Google domains
    delete headers['X-Client-Data']

    // Strip cross-origin Referer to prevent source-page tracking across sites.
    // Same-origin Referer is kept (required for CSRF tokens, form submissions).
    if (headers['Referer']) {
      try {
        const reqOrigin = new URL(details.url).origin
        const refOrigin = new URL(headers['Referer']).origin
        if (reqOrigin !== refOrigin) delete headers['Referer']
      } catch {
        delete headers['Referer']
      }
    }

    // Block Cookie header on cross-origin (third-party) sub-resource requests
    if (settings.blockThirdPartyCookies && headers['Cookie'] && details.referrer) {
      try {
        const reqHost = new URL(details.url).hostname
        const refHost = new URL(details.referrer).hostname
        if (!isSameSite(reqHost, refHost)) delete headers['Cookie']
      } catch {}
    }

    cb({ requestHeaders: headers })
  })

  // Response header privacy: block third-party Set-Cookie to prevent supercookies
  sess.webRequest.onHeadersReceived((details, cb) => {
    const settings = privacy.getSettings()
    const headers = { ...details.responseHeaders }

    // Inject a strict Content-Security-Policy on any renderer window to
    // prevent XSS from escalating into full IPC access via window.browser.
    // BrowserView webContents have different IDs so they are not affected.
    const isRendererWindow = [...windowStates.values()].some(ws =>
      !ws.win.isDestroyed() && ws.win.webContents.id === details.webContentsId
    )
    if (isRendererWindow) {
      headers['Content-Security-Policy'] = [isDev
        // Dev: allow eval + inline (Vite HMR & @vitejs/plugin-react preamble) and localhost WebSocket
        ? "default-src 'self'; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://localhost:* http://localhost:*; object-src 'none'; base-uri 'self';"
        // Prod: no eval, no external connections
        : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; base-uri 'self';",
      ]
    } else if (settings.blockJavaScript) {
      // Block all script execution on web pages by injecting a restrictive CSP.
      // Multiple CSP headers are ANDed — this combines with the site's own CSP
      // without stripping other directives like style-src or img-src.
      const existingCSP = headers['Content-Security-Policy'] || headers['content-security-policy']
      const jsBlockCSP = "script-src 'none'; object-src 'none';"
      if (existingCSP) {
        const base = Array.isArray(existingCSP) ? existingCSP : [existingCSP]
        headers['Content-Security-Policy'] = [...base, jsBlockCSP]
        delete headers['content-security-policy']
      } else {
        headers['Content-Security-Policy'] = [jsBlockCSP]
      }
    }

    // Honor the Clear-Site-Data response header — when a site asks to purge its
    // own cookies/storage/cache (e.g. on logout), actively wipe that origin's data
    // from the session instead of ignoring the directive.
    const clearDirective = headers['clear-site-data'] || headers['Clear-Site-Data']
    if (clearDirective) {
      try {
        const val = (Array.isArray(clearDirective) ? clearDirective.join(',') : String(clearDirective)).toLowerCase()
        const origin = new URL(details.url).origin
        const all = val.includes('"*"')
        const storages = []
        if (all || val.includes('"cookies"')) storages.push('cookies')
        if (all || val.includes('"storage"')) storages.push('localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'websql', 'filesystem')
        if (storages.length) sess.clearStorageData({ origin, storages }).catch(() => {})
        if (all || val.includes('"cache"')) sess.clearCache().catch(() => {})
      } catch {}
    }

    // Cookie isolation on the response path:
    //  • third-party Set-Cookie is dropped entirely (supercookie / cross-site
    //    tracking prevention) when the user has third-party cookies disabled;
    //  • first-party cookies that survive are hardened (SameSite/Secure) so they
    //    stay scoped to their own site.
    const setCookie = headers['set-cookie'] || headers['Set-Cookie']
    if (setCookie) {
      let drop = false
      if (settings.blockThirdPartyCookies && details.referrer) {
        try {
          const reqHost = new URL(details.url).hostname
          const refHost = new URL(details.referrer).hostname
          if (!isSameSite(reqHost, refHost)) drop = true
        } catch {}
      }
      delete headers['Set-Cookie']
      if (drop) {
        delete headers['set-cookie']
      } else {
        headers['set-cookie'] = hardenSetCookie(setCookie)
      }
    }

    // Strip Client-Hint negotiation headers so a server can't ask the browser to
    // begin sending high-entropy hints (Accept-CH) or force them on the next
    // navigation before the first response renders (Critical-CH). Together with the
    // request-side sweep this keeps the client-hint reliability cache empty, so the
    // hints never start flowing in the first place.
    for (const name of Object.keys(headers)) {
      const l = name.toLowerCase()
      if (l === 'accept-ch' || l === 'critical-ch') delete headers[name]
    }

    cb({ responseHeaders: headers })
  })

  // Download tracking — broadcast to all open windows
  // confirmedSavePaths: url -> filePath set by the prompt-response handler.
  // When will-download fires a second time for a user-confirmed download, we
  // recognise it here and auto-save to the chosen path instead of re-prompting.
  if (!sess._confirmedSavePaths) sess._confirmedSavePaths = new Map()

  sess.on('will-download', (event, item) => {
    if (privacy.getSettings().blockDownloads) {
      item.cancel()
      return
    }

    const url = item.getURL()

    // Second firing — user already confirmed and chose a save path.
    if (sess._confirmedSavePaths.has(url)) {
      const savePath = sess._confirmedSavePaths.get(url)
      sess._confirmedSavePaths.delete(url)
      item.setSavePath(savePath)

      const dlId = `dl_${Date.now()}_${Math.random().toString(36).slice(2)}`
      const filename = item.getFilename()
      const dl = { id: dlId, filename, url, state: 'progressing', received: 0, total: item.getTotalBytes(), savePath: '' }
      downloads.push(dl)
      for (const ws of windowStates.values()) sendToWindow(ws, 'download-started', { ...dl })

      item.on('updated', (_, state) => {
        dl.state = state
        dl.received = item.getReceivedBytes()
        dl.total = item.getTotalBytes()
        for (const ws of windowStates.values()) sendToWindow(ws, 'download-updated', { id: dlId, state, received: dl.received, total: dl.total })
      })
      item.once('done', (_, state) => {
        dl.state = state
        dl.savePath = item.getSavePath()
        for (const ws of windowStates.values()) sendToWindow(ws, 'download-done', { id: dlId, state, savePath: dl.savePath, filename })
      })
      return
    }

    // First firing — cancel immediately and ask the user what to do.
    const dlId = `dl_${Date.now()}_${Math.random().toString(36).slice(2)}`
    const filename = item.getFilename()
    item.cancel()

    pendingDownloads.set(dlId, { url, filename, sess })

    for (const ws of windowStates.values()) {
      sendToWindow(ws, 'download-prompt', { id: dlId, url, filename })
    }
  })
}

// ─── Window creation ───────────────────────────────────────────────────────────
function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 12, y: 10 },
    icon: path.join(__dirname, '../build/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // Off by default in Chromium would still fetch Hunspell dictionaries from
      // Google's CDN and run the checker over everything typed into the chrome's
      // inputs (address bar, etc.). Disable it entirely — no background fetch, no
      // keystroke processing.
      spellcheck: false,
    },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1a1a1a' : '#ffffff',
  })

  const ws = createWindowState(win)
  windowStates.set(win.id, ws)

  if (isDev) {
    win.loadURL('http://localhost:5173')
    // Only auto-open DevTools for the first window to avoid clutter
    if (windowStates.size === 1) win.webContents.openDevTools({ mode: 'detach' })
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  win.on('close', () => {
    // Save open (non-incognito) tabs so they can be restored on next launch.
    // Only save for the last remaining window — earlier-closed windows are not persisted.
    if (windowStates.size === 1) {
      const tabs = []
      ws.browserViews.forEach((view, tabId) => {
        if (incognitoTabs.has(tabId)) return
        const url = view.webContents.getURL()
        if (url && url !== 'about:blank') {
          tabs.push({ url, title: view.webContents.getTitle() || url, wasActive: tabId === ws.activeTabId })
        }
      })
      if (tabs.length > 0) {
        if (!tabs.some(t => t.wasActive)) tabs[tabs.length - 1].wasActive = true
        store.set('lastSession', { tabs })
      } else {
        store.delete('lastSession')
      }
    }
  })

  win.on('closed', () => {
    ws.browserViews.forEach(v => { incognitoTabs.delete(v._tabId); v.webContents.destroy() })
    ws.browserViews.clear()
    windowStates.delete(win.id)
  })

  win.on('resize', () => {
    if (ws.activeTabId && ws.browserViews.has(ws.activeTabId)) {
      layoutBrowserView(ws, ws.browserViews.get(ws.activeTabId))
    }
  })

  buildMenu()
  return win
}

// Keep `sendToRenderer` for menu actions — targets the focused window.
function sendToRenderer(channel, payload) {
  const win = BrowserWindow.getFocusedWindow() || [...windowStates.values()][0]?.win
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}


// ─── BrowserView layout ────────────────────────────────────────────────────────
function layoutBrowserView(ws, view) {
  if (!ws.win || ws.overlayActive) return
  const url = view.webContents.getURL()
  if (!url || url === 'about:blank') {
    // New-tab page: keep view fully detached so React renders through unobstructed.
    ws.win.removeBrowserView(view)
    return
  }
  if (!ws.win.getBrowserViews().includes(view)) ws.win.addBrowserView(view)
  const [w, h] = ws.win.getContentSize()
  view.setBounds({ x: 0, y: ws.chromeHeight, width: w, height: Math.max(1, h - ws.chromeHeight) })
}

// Detach every BrowserView from the window — used when a full-window React
// surface (lock screen, overlay panel) must own the screen. Media in detached
// views pauses, which is the desired behavior for lock/overlay.
function detachAllBrowserViews(ws) {
  if (!ws.win) return
  ws.browserViews.forEach(view => ws.win.removeBrowserView(view))
}

// Clear the overlay flag and re-surface the active tab in every window — used
// after the lock screen is dismissed so content (and its views) come back.
function restoreAllActiveViews() {
  for (const ws of windowStates.values()) {
    ws.overlayActive = false
    if (ws.activeTabId && ws.browserViews.has(ws.activeTabId)) showTab(ws, ws.activeTabId)
  }
}

// ─── Tab helpers ───────────────────────────────────────────────────────────────
function createBrowserView(ws, tabId, url = 'about:blank', { incognito = false, background = false } = {}) {
  const viewSession = incognito ? session.fromPartition('incognito') : mainSession()

  const view = new BrowserView({
    webPreferences: {
      session: viewSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      enableBlinkFeatures: '',
      // Disable spellcheck: Chromium otherwise downloads Hunspell dictionaries
      // from Google's CDN on first use and runs the checker over every word typed
      // into any page form — a background phone-home plus keystroke processing we
      // don't want. Pages lose red-squiggle spellcheck; the OS/input-method one
      // (macOS, etc.) still works and never leaves the machine.
      spellcheck: false,
      // Keep audio/video playing in detached (background) tabs — without this
      // Chromium throttles hidden views and media stops on tab switch.
      backgroundThrottling: false,
    },
  })

  if (incognito) {
    incognitoTabs.add(tabId)
    // Set up the incognito session if it hasn't been set up yet
    if (!viewSession._servesafeSetup) {
      setupSession(viewSession, { incognito: true })
      viewSession._servesafeSetup = true
    }
  }

  // ── Certificate error handler (proper warning, not silent ignore) ──
  view.webContents.on('certificate-error', (event, url, error, cert, callback) => {
    event.preventDefault()
    try {
      const hostname = new URL(url).hostname
      if (security.hasException(hostname)) { callback(true); return }
      const id = security.storeCertCallback(callback)
      sendToWindow(ws, 'cert-error', {
        id, tabId, url, error,
        certSubject: cert.subjectName || hostname,
      })
    } catch {
      callback(false)
    }
  })

  // ── Navigation events → renderer ──
  // Set the per-site User-Agent BEFORE the request leaves. will-navigate/will-redirect
  // cover link clicks and JS-driven navigation; programmatic loadURL calls set it
  // explicitly (initial load below, and the tab-navigate handler).
  view.webContents.on('will-navigate', (_, navUrl) => applyUserAgent(view, navUrl))
  view.webContents.on('will-redirect', (_, navUrl) => applyUserAgent(view, navUrl))
  // Track the main-frame redirect chain so did-navigate can purge any tracker host
  // we were bounced through (see purgeBounceHops).
  view.webContents.on('did-start-navigation', (_, navUrl, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) view._redirectChain = [navUrl]
  })
  view.webContents.on('did-redirect-navigation', (_, navUrl, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace && Array.isArray(view._redirectChain)) view._redirectChain.push(navUrl)
  })
  view.webContents.on('did-navigate', (_, navUrl) => {
    resetActivity()
    purgeBounceHops(view, navUrl)      // wipe state for any tracker host bounced through
    sendToWindow(ws, 'tab-navigated', { tabId, url: navUrl })
    sendToWindow(ws, 'tab-audio-changed', { tabId, audible: false })
    ws.trackerStats.set(tabId, 0)      // reset tracker count on full navigation
    ws.adStats.set(tabId, 0)           // reset ad count on full navigation
    ws.cryptoMiningStats.set(tabId, 0) // reset cryptomining count on full navigation
    view._cosmeticKey = null      // CSS cleared by navigation; allow re-inject on dom-ready
    if (tabId === ws.activeTabId) layoutBrowserView(ws, view)
    // Re-apply location on every full navigation — each cross-origin nav creates a
    // fresh renderer process that loses any previously set CDP override.
    const loc = store.get('location', null)
    if (loc && loc.id !== 'auto') applyLocationToView(view, loc)
  })
  // Cosmetic ad filtering — re-inject on each document load (insertCSS is per-document)
  view.webContents.on('dom-ready', () => applyCosmeticFilter(view))
  view.webContents.on('did-navigate-in-page', (_, navUrl) =>
    sendToWindow(ws, 'tab-navigated', { tabId, url: navUrl })
  )
  view.webContents.on('page-title-updated', (_, title) =>
    sendToWindow(ws, 'tab-title-updated', { tabId, title })
  )
  view.webContents.on('page-favicon-updated', (_, favicons) =>
    sendToWindow(ws, 'tab-favicon-updated', { tabId, favicon: favicons[0] || null })
  )
  view.webContents.on('did-start-loading', () =>
    sendToWindow(ws, 'tab-loading', { tabId, loading: true })
  )
  view.webContents.on('did-stop-loading', () => {
    sendToWindow(ws, 'tab-loading', { tabId, loading: false })
    sendToWindow(ws, 'tab-nav-state', {
      tabId,
      canGoBack: view.webContents.canGoBack(),
      canGoForward: view.webContents.canGoForward(),
    })
  })

  view.webContents.on('media-started-playing', () =>
    sendToWindow(ws, 'tab-audio-changed', { tabId, audible: true })
  )
  view.webContents.on('media-paused', () =>
    sendToWindow(ws, 'tab-audio-changed', { tabId, audible: false })
  )

  ws.browserViews.set(tabId, view)
  // Keyboard/mouse input inside the BrowserView resets the idle timer
  view.webContents.on('before-input-event', () => { resetActivity(); view._interacted = true })
  setupAntiFingerprint(view)  // inject fingerprint protection before first page load
  setupPrivacySignals(view)   // expose GPC / DNT signals to page JS
  if (url && url !== 'about:blank') {
    const safe = sanitizeURL(url)
    applyUserAgent(view, safe)
    if (background) {
      view._pendingUrl = safe  // defer load until tab is first shown
    } else {
      view.webContents.loadURL(safe)
    }
  }

  setupContextMenu(ws, view, tabId)
  return view
}

// ─── Context menu for BrowserViews ────────────────────────────────────────────
function openInNewTab(ws, url, switchTo = true, incognito = false, openerTabId = null) {
  const newTabId = `tab_${Date.now()}`
  createBrowserView(ws, newTabId, url, { incognito, background: !switchTo })
  if (switchTo) showTab(ws, newTabId)
  sendToWindow(ws, 'tab-created', { tabId: newTabId, url, incognito, switchTo, openerTabId })
}

function setupContextMenu(ws, view, tabId) {
  view.webContents.on('context-menu', (_, params) => {
    const sections = []

    // Link actions
    if (params.linkURL) {
      sections.push([
        { label: 'Open Link in Background Tab', click: () => openInNewTab(ws, params.linkURL, false, incognitoTabs.has(tabId), tabId) },
        { label: 'Open Link in New Tab', click: () => openInNewTab(ws, params.linkURL, false, incognitoTabs.has(tabId), tabId) },
        { label: 'Copy Link Address', click: () => clipboard.writeText(params.linkURL) },
      ])
    }

    // Image actions
    if (params.mediaType === 'image' && params.srcURL) {
      sections.push([
        { label: 'Open Image in New Tab', click: () => openInNewTab(ws, params.srcURL, true, incognitoTabs.has(tabId), tabId) },
        { label: 'Save Image As…', click: () => view.webContents.downloadURL(params.srcURL) },
        { label: 'Copy Image Address', click: () => clipboard.writeText(params.srcURL) },
      ])
    }

    // Editable field actions
    if (params.isEditable) {
      sections.push([
        { label: 'Cut', enabled: params.editFlags.canCut, click: () => view.webContents.cut() },
        { label: 'Copy', enabled: params.editFlags.canCopy, click: () => view.webContents.copy() },
        { label: 'Paste', enabled: params.editFlags.canPaste, click: () => view.webContents.paste() },
        { label: 'Select All', enabled: params.editFlags.canSelectAll, click: () => view.webContents.selectAll() },
      ])
    } else if (params.selectionText.trim()) {
      // Text selection in read-only area
      const preview = params.selectionText.trim().slice(0, 40)
      const label = params.selectionText.trim().length > 40 ? `${preview}…` : preview
      sections.push([
        { label: 'Copy', click: () => view.webContents.copy() },
        {
          label: `Search for "${label}"`,
          click: () => openInNewTab(
            ws,
            `https://www.google.com/search?q=${encodeURIComponent(params.selectionText.trim())}`,
            true,
            incognitoTabs.has(tabId),
            tabId
          ),
        },
      ])
    }

    // Navigation
    sections.push([
      { label: 'Back', enabled: view.webContents.canGoBack(), click: () => view.webContents.goBack() },
      { label: 'Forward', enabled: view.webContents.canGoForward(), click: () => view.webContents.goForward() },
      { label: 'Reload', click: () => view.webContents.reload() },
    ])

    // Page actions
    sections.push([
      { label: 'Save Page As…', click: () => view.webContents.downloadURL(params.pageURL) },
      { label: 'View Page Source', click: () => openInNewTab(ws, `view-source:${params.pageURL}`, true, incognitoTabs.has(tabId), tabId) },
    ])

    // Developer tools (dev only)
    if (isDev) {
      sections.push([
        { label: 'Inspect Element', click: () => view.webContents.inspectElement(params.x, params.y) },
      ])
    }

    const template = []
    sections.forEach(section => {
      if (!section.length) return
      if (template.length) template.push({ type: 'separator' })
      template.push(...section)
    })

    if (template.length) Menu.buildFromTemplate(template).popup({ window: ws.win })
  })
}

function sanitizeURL(input) {
  if (typeof input !== 'string') return 'about:blank'
  const trimmed = input.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/^localhost(:\d+)?(\/.*)?$/.test(trimmed)) return `http://${trimmed}`
  // Bare IP address (v4 or v6 literal) — prepend http://
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?(\/.*)?$/.test(trimmed)) return `http://${trimmed}`
  if (/^\[?[0-9a-f:]+\]?(:\d+)?(\/.*)?$/i.test(trimmed) && trimmed.includes(':')) return `http://${trimmed}`
  if (/^[\w-]+(\.[a-z]{2,})(\/.*)?$/i.test(trimmed)) return `https://${trimmed}`
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`
}

function showTab(ws, tabId) {
  ws.activeTabId = tabId
  const active = ws.browserViews.get(tabId)
  if (!active) return

  // Background tabs defer their load until first shown — load now.
  if (active._pendingUrl) {
    const pending = active._pendingUrl
    delete active._pendingUrl
    applyUserAgent(active, pending)
    active.webContents.loadURL(pending)
  }

  // While a full-window React surface owns the screen, don't surface any view.
  if (ws.overlayActive) {
    detachAllBrowserViews(ws)
    return
  }

  // Exactly one view is attached at a time. Detaching the others keeps the
  // compositor to a single BrowserView — stacking multiple full-size views
  // freezes pages and corrupts rendering across tabs. Detached webContents stay
  // alive (backgroundThrottling is off) so their audio keeps playing.
  ws.browserViews.forEach((view, id) => {
    if (id !== tabId) ws.win.removeBrowserView(view)
  })
  layoutBrowserView(ws, active)
}

// ─── History ───────────────────────────────────────────────────────────────────
function addHistory(url, title, tabId) {
  if (!isSafeUrl(url) || incognitoTabs.has(tabId)) return
  if (!historyBatch) historyBatch = store.get('history', [])
  const safeTitle = (typeof title === 'string' ? title : url).slice(0, MAX_TITLE_LENGTH)
  historyBatch.unshift({ url: url.slice(0, MAX_URL_LENGTH), title: safeTitle, visitedAt: Date.now() })
  clearTimeout(historyFlushTimer)
  historyFlushTimer = setTimeout(() => {
    store.set('history', historyBatch.slice(0, 5000))
    historyBatch = null
  }, 2000)
}

// ─── IPC: Tab management ───────────────────────────────────────────────────────
ipcMain.handle('tab-create', requireUnlocked((event, { url, background = false, tabId } = {}) => {
  const ws = getWS(event.sender)
  if (!ws) return
  const id = tabId || `tab_${Date.now()}`
  createBrowserView(ws, id, url, { background })
  if (!background) showTab(ws, id)
  return id
}))

ipcMain.handle('tab-create-incognito', requireUnlocked((event, { url } = {}) => {
  const ws = getWS(event.sender)
  if (!ws) return
  const tabId = `tab_incognito_${Date.now()}`
  createBrowserView(ws, tabId, url, { incognito: true })
  showTab(ws, tabId)
  return tabId
}))

ipcMain.handle('tab-close', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  if (!ws) return
  const view = ws.browserViews.get(tabId)
  if (view) {
    const wasIncognito = incognitoTabs.has(tabId)
    ws.win.removeBrowserView(view)
    view.webContents.destroy()
    ws.browserViews.delete(tabId)
    incognitoTabs.delete(tabId)
    ws.trackerStats.delete(tabId)
    ws.adStats.delete(tabId)
    ws.cryptoMiningStats.delete(tabId)
    // When the last incognito tab (across all windows) closes, wipe the shared
    // incognito partition so its cookies/storage can't leak into a later
    // incognito session opened within the same app run.
    if (wasIncognito && incognitoTabs.size === 0) {
      try { session.fromPartition('incognito').clearStorageData() } catch {}
    }
  }
}))

ipcMain.handle('tab-switch', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  if (ws && ws.browserViews.has(tabId)) showTab(ws, tabId)
}))

ipcMain.handle('tab-navigate', requireUnlocked((event, { tabId, url }) => {
  const ws = getWS(event.sender)
  if (!ws) return
  const view = ws.browserViews.get(tabId)
  if (view) {
    const safe = sanitizeURL(url)
    // Attach view immediately (may currently be detached for about:blank) so the
    // blank→loading→content transition plays in the BrowserView, not as the React
    // new-tab page disappearing mid-flight.
    if (tabId === ws.activeTabId && !ws.overlayActive && !ws.win.getBrowserViews().includes(view)) {
      ws.win.addBrowserView(view)
      const [w, h] = ws.win.getContentSize()
      view.setBounds({ x: 0, y: ws.chromeHeight, width: w, height: Math.max(1, h - ws.chromeHeight) })
    }
    applyUserAgent(view, safe)
    view.webContents.loadURL(safe)
    return safe
  }
}))

ipcMain.handle('tab-go-back', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  const view = ws?.browserViews.get(tabId)
  if (view && view.webContents.canGoBack()) view.webContents.goBack()
}))

ipcMain.handle('tab-go-forward', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  const view = ws?.browserViews.get(tabId)
  if (view && view.webContents.canGoForward()) view.webContents.goForward()
}))

ipcMain.handle('tab-reload', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  ws?.browserViews.get(tabId)?.webContents.reload()
}))

ipcMain.handle('tab-stop', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  ws?.browserViews.get(tabId)?.webContents.stop()
}))

ipcMain.handle('tab-get-url', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  const view = ws?.browserViews.get(tabId)
  return view ? view.webContents.getURL() : ''
}))

ipcMain.handle('tab-is-incognito', requireUnlocked((_, { tabId }) => incognitoTabs.has(tabId)))

// ─── IPC: History ──────────────────────────────────────────────────────────────
ipcMain.handle('history-get', requireUnlocked((_, { query } = {}) => {
  const all = store.get('history', [])
  if (!query) return all
  const q = query.toLowerCase()
  return all.filter(h => h.url.toLowerCase().includes(q) || (h.title || '').toLowerCase().includes(q))
}))

ipcMain.handle('history-add', requireUnlocked((_, { url, title, tabId }) => addHistory(url, title, tabId)))

ipcMain.handle('history-clear', requireUnlocked(() => store.set('history', [])))

ipcMain.handle('history-remove', requireUnlocked((_, { url }) => {
  store.set('history', store.get('history', []).filter(h => h.url !== url))
}))

ipcMain.on('renderer-navigated', (_, { url, title, tabId }) => addHistory(url, title, tabId))

// ─── IPC: Bookmarks ────────────────────────────────────────────────────────────
ipcMain.handle('bookmarks-get', requireUnlocked(() => store.get('bookmarks', [])))

ipcMain.handle('bookmarks-add', requireUnlocked((_, { url, title }) => {
  if (!isSafeUrl(url)) return store.get('bookmarks', [])
  const safeTitle = (typeof title === 'string' ? title : url).slice(0, MAX_TITLE_LENGTH)
  const bookmarks = store.get('bookmarks', [])
  if (!bookmarks.some(b => b.url === url)) {
    bookmarks.push({ url, title: safeTitle, addedAt: Date.now() })
    store.set('bookmarks', bookmarks)
  }
  return store.get('bookmarks', [])
}))

ipcMain.handle('bookmarks-remove', requireUnlocked((_, { url }) => {
  store.set('bookmarks', store.get('bookmarks', []).filter(b => b.url !== url))
  return store.get('bookmarks', [])
}))

// ─── IPC: Privacy ──────────────────────────────────────────────────────────────
ipcMain.handle('privacy-get', requireUnlocked(() => privacy.getSettings()))

ipcMain.handle('privacy-save', requireUnlocked(async (_, patch) => {
  // Only persist known setting keys — reject arbitrary renderer-supplied keys
  const ALLOWED_KEYS = ['doNotTrack', 'globalPrivacyControl', 'blockTrackers', 'blockAds', 'httpsOnly', 'blockThirdPartyCookies', 'blockJavaScript', 'blockDownloads', 'blockCryptoMining', 'antiFingerprinting', 'secureDns', 'blockBounceTracking', 'proxyEnabled', 'allowPrivateNetwork']
  const safePatch = {}
  for (const key of ALLOWED_KEYS) {
    if (key in patch && typeof patch[key] === 'boolean') safePatch[key] = patch[key]
  }
  // minTlsVersion is a string enum, not a boolean — validate against the allowed
  // set and drop anything else so the renderer can't inject an arbitrary value.
  if ('minTlsVersion' in patch && privacy.TLS_VERSIONS.includes(patch.minTlsVersion)) {
    safePatch.minTlsVersion = patch.minTlsVersion
  }
  // DNS resolver choice: provider must be a known preset or 'custom'; a custom URL
  // must be a bounded https:// string. Reject anything else.
  if ('dnsProvider' in patch && privacy.DNS_PROVIDERS.includes(patch.dnsProvider)) {
    safePatch.dnsProvider = patch.dnsProvider
  }
  if ('customDohUrl' in patch && typeof patch.customDohUrl === 'string' &&
      patch.customDohUrl.length <= 300 &&
      (patch.customDohUrl === '' || /^https:\/\/[^\s]+$/i.test(patch.customDohUrl))) {
    safePatch.customDohUrl = patch.customDohUrl.trim()
  }
  // Proxy URL: empty (clears it) or a bounded scheme://host:port string. The scheme
  // and host:port shape are re-validated at apply time by getProxyRules(), so a value
  // that slips past this still can't route traffic unless it's a real proxy URL.
  if ('proxyUrl' in patch && typeof patch.proxyUrl === 'string' &&
      patch.proxyUrl.length <= 200 &&
      (patch.proxyUrl === '' || /^(socks5|socks4|https?):\/\/[^\s/]+:\d{1,5}$/i.test(patch.proxyUrl.trim()))) {
    safePatch.proxyUrl = patch.proxyUrl.trim()
  }
  const updated = privacy.saveSettings(safePatch)
  // Live-apply Secure DNS (DoH) — reconfigure the host resolver and flush its cache.
  // Re-run when the on/off switch, the provider, or the custom URL changes.
  if ('secureDns' in safePatch || 'dnsProvider' in safePatch || 'customDohUrl' in safePatch) applySecureDns()
  // Live-apply the TLS floor to all open sessions
  if ('minTlsVersion' in safePatch) applyTlsConfig()
  // Live-apply the proxy when its toggle or URL changes (direct connection if the
  // toggle is off or the URL is invalid — never routes without an explicit, valid URL)
  if ('proxyEnabled' in safePatch || 'proxyUrl' in safePatch) applyProxyConfig()
  // Live-apply GPC / DNT DOM signals — re-register the content script and reload so
  // the new navigator.globalPrivacyControl / navigator.doNotTrack values take effect.
  // (The Sec-GPC / DNT request headers already follow the setting with no reload.)
  if ('globalPrivacyControl' in safePatch || 'doNotTrack' in safePatch) {
    for (const ws of windowStates.values()) {
      for (const view of ws.browserViews.values()) {
        try {
          await setupPrivacySignals(view)
          const url = view.webContents.getURL()
          if (url && url !== 'about:blank') view.webContents.reload()
        } catch {}
      }
    }
  }
  // Live-apply cosmetic ad filtering to every open view (no reload needed)
  if ('blockAds' in safePatch) {
    for (const ws of windowStates.values()) {
      for (const view of ws.browserViews.values()) {
        if (updated.blockAds) applyCosmeticFilter(view)
        else removeCosmeticFilter(view)
      }
    }
  }
  // Live-apply anti-fingerprinting: register/unregister the content script and swap
  // the User-Agent, then reload so the change takes effect on the current document.
  if ('antiFingerprinting' in safePatch) {
    for (const ws of windowStates.values()) {
      for (const view of ws.browserViews.values()) {
        try {
          if (updated.antiFingerprinting) await setupAntiFingerprint(view)
          else await teardownAntiFingerprint(view)
          const url = view.webContents.getURL()
          applyUserAgent(view, url)
          if (url && url !== 'about:blank') view.webContents.reload()
        } catch {}
      }
    }
  }
  // Reload all open tabs so the new JS-blocking CSP takes effect immediately
  if ('blockJavaScript' in safePatch) {
    for (const ws of windowStates.values()) {
      for (const view of ws.browserViews.values()) {
        try {
          const url = view.webContents.getURL()
          if (url && url !== 'about:blank') view.webContents.reload()
        } catch {}
      }
    }
  }
  return updated
}))

ipcMain.handle('clear-data', requireUnlocked(async (_, { history: clrHistory, cookies: clrCookies, cache: clrCache } = {}) => {
  if (clrHistory) store.set('history', [])
  // Clear both the main and incognito browsing sessions. Both are in-memory, so
  // this just drops RAM state — nothing was ever on disk to begin with.
  const sessions = [mainSession()]
  try { sessions.push(session.fromPartition('incognito')) } catch {}
  for (const sess of sessions) {
    if (clrCookies) await sess.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb'] })
    if (clrCache) await sess.clearCache()
  }
}))

// ─── IPC: Security / Certificates ─────────────────────────────────────────────
ipcMain.handle('cert-response', requireUnlocked((_, { id, proceed }) => {
  security.resolveCertCallback(id, proceed)
}))

ipcMain.handle('cert-add-exception', requireUnlocked((_, { hostname }) => {
  // Validate hostname format to prevent garbage cert exceptions
  if (typeof hostname !== 'string' || hostname.length === 0 || hostname.length > 253) return
  if (!/^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(hostname)) return
  security.addException(hostname)
}))

// ─── IPC: Permissions ──────────────────────────────────────────────────────────
ipcMain.handle('permission-response', requireUnlocked((_, { id, allow } = {}) => {
  const pending = pendingPermissions.get(id)
  if (!pending) return  // reject unknown or replayed request IDs
  pending.callback(allow === true)  // always boolean to the Electron callback
  pendingPermissions.delete(id)
  // Persist using the origin/types bound to this request in the main process —
  // NOT values echoed back by the renderer. A compromised renderer must not be able
  // to answer a prompt for origin A while silently saving a grant for origin B
  // (which setPermissionCheckHandler would then honor without any prompt).
  // Use bracket notation — dot-prop would split origin dots as path segments, enabling
  // path-collision attacks where 'https://bank' + 'com.camera' == 'https://bank.com' + 'camera'.
  const { origin, types } = pending
  if (!origin || typeof origin !== 'string' || origin.length > 256) return
  const perms = store.get('permissions', {})
  if (!perms[origin]) perms[origin] = {}
  for (const type of (types || [])) {
    if (typeof type === 'string' && type.length <= 64) perms[origin][type] = allow === true
  }
  store.set('permissions', perms)
}))

ipcMain.handle('permissions-get', requireUnlocked(() => store.get('permissions', {})))

ipcMain.handle('permissions-clear', requireUnlocked(() => store.delete('permissions')))

// Global per-type defaults (applied when a site has no explicit override)
ipcMain.handle('permission-defaults-get', requireUnlocked(() => getPermissionDefaults()))

ipcMain.handle('permission-defaults-set', requireUnlocked((_, patch) => {
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    const current = store.get('permissionDefaults', {}) || {}
    for (const [type, val] of Object.entries(patch)) {
      if (PERMISSION_TYPES.includes(type) && PERMISSION_POLICIES.includes(val)) current[type] = val
    }
    store.set('permissionDefaults', current)
  }
  return getPermissionDefaults()
}))

// Per-site override: set a single origin+type to allow (true) / block (false)
ipcMain.handle('permission-set', requireUnlocked((_, { origin, type, allow } = {}) => {
  if (typeof origin === 'string' && origin.length > 0 && origin.length <= 256 && PERMISSION_TYPES.includes(type)) {
    const perms = store.get('permissions', {})
    if (!perms[origin]) perms[origin] = {}
    perms[origin][type] = allow === true
    store.set('permissions', perms)
  }
  return store.get('permissions', {})
}))

// Per-site reset: remove a single origin+type override (reverts to the default)
ipcMain.handle('permission-remove', requireUnlocked((_, { origin, type } = {}) => {
  const perms = store.get('permissions', {})
  if (origin && perms[origin] && type in perms[origin]) {
    delete perms[origin][type]
    if (Object.keys(perms[origin]).length === 0) delete perms[origin]
    store.set('permissions', perms)
  }
  return store.get('permissions', {})
}))

// ─── IPC: Downloads ────────────────────────────────────────────────────────────
ipcMain.handle('downloads-get', requireUnlocked(() => downloads))

ipcMain.handle('download-open', requireUnlocked((_, { savePath }) => {
  // Only open a path that matches a completed download recorded in this session
  if (typeof savePath === 'string' && downloads.some(d => d.savePath === savePath && d.state === 'completed')) {
    shell.openPath(savePath)
  }
}))

ipcMain.handle('download-show', requireUnlocked((_, { savePath }) => {
  if (typeof savePath === 'string' && downloads.some(d => d.savePath === savePath)) {
    shell.showItemInFolder(savePath)
  }
}))

// ─── IPC: Download prompt response ────────────────────────────────────────────
// Renderer sends action: 'copy' | 'save' | 'cancel'
ipcMain.handle('download-prompt-response', requireUnlocked(async (event, { id, action }) => {
  const pending = pendingDownloads.get(id)
  if (!pending) return
  pendingDownloads.delete(id)

  const { url, filename, sess } = pending

  if (action === 'copy') {
    clipboard.writeText(url)
    return
  }

  if (action === 'cancel') return

  // action === 'save' — ask for save location, then re-trigger the download so
  // will-download fires again; the second firing sees confirmedSavePaths and
  // auto-saves to the chosen path without re-prompting.
  const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow()
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: filename,
    title: 'Save file',
  })

  if (canceled || !filePath) return

  sess._confirmedSavePaths.set(url, filePath)
  sess.downloadURL(url)
}))

// ─── IPC: Tracker stats ────────────────────────────────────────────────────────
ipcMain.handle('tracker-stats-get', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  return ws?.trackerStats.get(tabId) || 0
}))

// ─── IPC: Ad stats ─────────────────────────────────────────────────────────────
ipcMain.handle('ad-stats-get', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  return ws?.adStats.get(tabId) || 0
}))

// ─── IPC: Cryptomining stats ───────────────────────────────────────────────────
ipcMain.handle('cryptomining-stats-get', requireUnlocked((event, { tabId }) => {
  const ws = getWS(event.sender)
  return ws?.cryptoMiningStats.get(tabId) || 0
}))

// ─── IPC: Session persistence ─────────────────────────────────────────────────
ipcMain.handle('session-get', requireUnlocked(() => store.get('lastSession', null)))
ipcMain.handle('session-clear', requireUnlocked(() => store.delete('lastSession')))

// ─── IPC: New-tab shortcuts ────────────────────────────────────────────────────
ipcMain.handle('shortcuts-get', requireUnlocked(() =>
  store.get('shortcuts', DEFAULT_SHORTCUTS)
))

ipcMain.handle('shortcuts-set', requireUnlocked((_, shortcuts) => {
  if (!Array.isArray(shortcuts)) return store.get('shortcuts', DEFAULT_SHORTCUTS)
  const safe = shortcuts
    .filter(s => s && typeof s === 'object' && isSafeUrl(s.url))
    .slice(0, 20)
    .map(s => ({
      id:    String(s.id    || Date.now()).slice(0, 32),
      label: String(s.label || '').slice(0, 64),
      icon:  String(s.icon  || '🔗').slice(0, 8),
      url:   String(s.url).slice(0, MAX_URL_LENGTH),
    }))
  store.set('shortcuts', safe)
  return safe
}))

// ─── IPC: Overlay (hide BrowserView so React panels render over it) ────────────
ipcMain.handle('overlay-open', requireUnlocked((event) => {
  const ws = getWS(event.sender)
  if (!ws) return
  ws.overlayActive = true
  detachAllBrowserViews(ws)
}))

ipcMain.handle('overlay-close', requireUnlocked((event) => {
  const ws = getWS(event.sender)
  if (!ws) return
  ws.overlayActive = false
  if (ws.activeTabId && ws.browserViews.has(ws.activeTabId)) {
    showTab(ws, ws.activeTabId)  // restore active on top + inactive media tabs behind
  }
}))

// ─── IPC: Chrome height (renderer → main so BrowserView is positioned correctly) ──
ipcMain.on('set-chrome-height', (event, cssHeight) => {
  if (typeof cssHeight !== 'number' || cssHeight <= 0 || cssHeight > 300) return
  const ws = getWS(event.sender)
  if (!ws) return
  ws.chromeHeight = Math.ceil(cssHeight)
  // Debounce layout updates — rapid calls (e.g. from ResizeObserver) would otherwise
  // trigger setBounds while Blink is still processing the previous layout, causing
  // "Message rejected by blink.mojom.WidgetHost" IPC errors.
  clearTimeout(ws.chromeHeightTimer)
  ws.chromeHeightTimer = setTimeout(() => {
    if (ws.activeTabId && ws.browserViews.has(ws.activeTabId)) {
      layoutBrowserView(ws, ws.browserViews.get(ws.activeTabId))
    }
  }, 50)
})

// ─── Geolocation override via Chrome DevTools Protocol ────────────────────────
async function applyLocationToView(view, loc) {
  if (!view || view.webContents.isDestroyed()) return
  try {
    if (!view.webContents.debugger.isAttached()) {
      view.webContents.debugger.attach('1.3')
    }
    if (!loc || loc.id === 'auto') {
      await view.webContents.debugger.sendCommand('Emulation.clearGeolocationOverride')
    } else {
      await view.webContents.debugger.sendCommand('Emulation.setGeolocationOverride', {
        latitude: loc.lat,
        longitude: loc.lng,
        accuracy: 100,
      })
    }
  } catch (err) {
    // DevTools may already be attached or view may not support it — non-fatal
  }
}

// ─── Cosmetic ad filtering ───────────────────────────────────────────────────
// Hides leftover ad containers whose network requests were already blocked, so
// pages don't show empty gaps or collapsed placeholders. CSS is injected per
// document (cleared on navigation) and tracked by key so it can be removed live
// when the user disables ad blocking without requiring a reload.
async function applyCosmeticFilter(view) {
  if (!view || view.webContents.isDestroyed()) return
  if (!privacy.getSettings().blockAds) { await removeCosmeticFilter(view); return }
  if (view._cosmeticKey) return // already applied to current document
  // Per-site element-hiding rules + scriptlets from the ads filter engine
  // (falls back to the static selector CSS until the engine has loaded).
  const { styles, scripts } = filterEngine.getCosmetics(view.webContents.getURL())
  try {
    if (styles) view._cosmeticKey = await view.webContents.insertCSS(styles)
  } catch { /* document may have navigated away mid-insert */ }
  // Scriptlets (anti-adblock defusing, element removal, etc.) — injected once per
  // document. Best-effort: page CSP or a mid-flight navigation may reject them.
  if (scripts.length) {
    try { await view.webContents.executeJavaScript(scripts.join('\n'), true) } catch {}
  }
}

async function removeCosmeticFilter(view) {
  if (!view || view.webContents.isDestroyed() || !view._cosmeticKey) return
  try {
    await view.webContents.removeInsertedCSS(view._cosmeticKey)
  } catch { /* key already invalidated by navigation */ }
  view._cosmeticKey = null
}


// Registers the anti-fingerprint script to run at document-start in every page
// context, before any page JS. Survives cross-origin navigations because the
// registration lives on the webContents (not the renderer process). Gated on the
// `antiFingerprinting` setting; idempotent so it can be re-run on a live toggle.
async function setupAntiFingerprint(view) {
  if (!view || view.webContents.isDestroyed()) return
  if (!privacy.getSettings().antiFingerprinting) return
  if (view._afpScriptId != null) return  // already registered
  try {
    if (!view.webContents.debugger.isAttached()) {
      view.webContents.debugger.attach('1.3')
    }
    const { identifier } = await view.webContents.debugger.sendCommand(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: fingerprint.clientSource() }
    )
    view._afpScriptId = identifier
  } catch (_) {
    // Non-fatal — view may not support DevTools (e.g. sandboxed subframes)
  }
}

// Removes the registered anti-fingerprint script (live toggle off).
async function teardownAntiFingerprint(view) {
  if (!view || view.webContents.isDestroyed() || view._afpScriptId == null) return
  try {
    if (view.webContents.debugger.isAttached()) {
      await view.webContents.debugger.sendCommand(
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier: view._afpScriptId }
      )
    }
  } catch (_) {}
  view._afpScriptId = null
}

// Exposes the Global Privacy Control / Do-Not-Track signals to page JavaScript so
// consent-management platforms and sites that read them via the DOM (not just the
// Sec-GPC / DNT request headers, which onBeforeSendHeaders already sends) honour
// the opt-out. navigator.globalPrivacyControl is defined by the GPC spec; Chromium
// does not expose it natively, so we inject it at document-start. Each property is
// only defined when its toggle is on, matching a browser without the signal when
// off. Re-run (with a reload) whenever either toggle changes.
async function setupPrivacySignals(view) {
  if (!view || view.webContents.isDestroyed()) return
  await teardownPrivacySignals(view)
  const s = privacy.getSettings()
  const parts = []
  if (s.globalPrivacyControl === true) {
    parts.push("try{Object.defineProperty(Navigator.prototype,'globalPrivacyControl',{get:function(){return true;},configurable:true,enumerable:true});}catch(e){}")
  }
  if (s.doNotTrack === true) {
    parts.push("try{Object.defineProperty(Navigator.prototype,'doNotTrack',{get:function(){return '1';},configurable:true,enumerable:true});}catch(e){}")
  }
  if (parts.length === 0) return
  const source = '(function(){' + parts.join('') + '})();'
  try {
    if (!view.webContents.debugger.isAttached()) view.webContents.debugger.attach('1.3')
    const { identifier } = await view.webContents.debugger.sendCommand(
      'Page.addScriptToEvaluateOnNewDocument', { source }
    )
    view._signalsScriptId = identifier
  } catch (_) {
    // Non-fatal — view may not support DevTools (e.g. sandboxed subframes)
  }
}

async function teardownPrivacySignals(view) {
  if (!view || view.webContents.isDestroyed() || view._signalsScriptId == null) return
  try {
    if (view.webContents.debugger.isAttached()) {
      await view.webContents.debugger.sendCommand(
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier: view._signalsScriptId }
      )
    }
  } catch (_) {}
  view._signalsScriptId = null
}

// Applies the per-session, per-site User-Agent for the page being loaded so the
// network UA matches the platform/GPU/userAgentData the injected script exposes.
// When anti-fingerprinting is off, restores the view's original (Electron) UA.
function applyUserAgent(view, url) {
  if (!view || view.webContents.isDestroyed()) return
  try {
    if (view._defaultUA == null) view._defaultUA = view.webContents.getUserAgent()
    if (privacy.getSettings().antiFingerprinting) {
      const ua = fingerprint.uaForUrl(url)
      if (ua) view.webContents.setUserAgent(ua)
    } else {
      view.webContents.setUserAgent(view._defaultUA)
    }
  } catch (_) {}
}

// ─── Bounce-tracking storage purge ──────────────────────────────────────────────
// Called on every committed main-frame navigation. Wipes cookies/storage for any
// tracker host we passed THROUGH without stopping on — both server-redirect hops
// (captured in view._redirectChain) and quick JS redirects (a tracker host that we
// navigated away from, to a different site, with no user interaction). This is the
// Firefox Bounce Tracking Protection behaviour: bounce trackers never get to keep
// a first-party identifier.
function hostOf(url) { try { return new URL(url).hostname } catch { return '' } }

function purgeBounceHops(view, finalUrl) {
  if (!privacy.getSettings().blockBounceTracking) return
  const sess = view.webContents.session
  const finalHost = hostOf(finalUrl)
  const now = Date.now()

  // 1. Server-redirect chain: every intermediate hop that isn't the final host.
  const chain = view._redirectChain || []
  view._redirectChain = []
  const seen = new Set()
  for (const hopUrl of chain) {
    const h = hostOf(hopUrl)
    if (!h || h === finalHost || seen.has(h)) continue
    seen.add(h)
    if (bounceTracker.isBounceTrackerHost(h)) bounceTracker.purgeHost(sess, h)
  }

  // 2. JS bounce: left a tracker host for a different site, fast, no interaction.
  const prev = view._lastNav
  if (prev && prev.host && prev.host !== finalHost && !view._interacted &&
      (now - prev.time) < 8000 && !seen.has(prev.host) &&
      bounceTracker.isBounceTrackerHost(prev.host)) {
    bounceTracker.purgeHost(sess, prev.host)
  }
  view._lastNav = { host: finalHost, time: now }
  view._interacted = false
}

// ─── IPC: Location ─────────────────────────────────────────────────────────────
ipcMain.handle('location-get', requireUnlocked(() => store.get('location', null)))

ipcMain.handle('location-set', requireUnlocked(async (_, loc) => {
  // Validate before storing — CDP rejects invalid values and we don't want garbage in the store
  if (loc !== null && loc !== undefined) {
    if (typeof loc !== 'object' || Array.isArray(loc)) return null
    if (typeof loc.lat !== 'number' || !Number.isFinite(loc.lat) || loc.lat < -90  || loc.lat > 90)  return null
    if (typeof loc.lng !== 'number' || !Number.isFinite(loc.lng) || loc.lng < -180 || loc.lng > 180) return null
  }
  const safeLoc = loc
    ? { id: String(loc.id || 'custom').slice(0, 64), lat: loc.lat, lng: loc.lng, label: String(loc.label || '').slice(0, 128) }
    : null
  store.set('location', safeLoc)
  for (const ws of windowStates.values()) {
    for (const view of ws.browserViews.values()) {
      await applyLocationToView(view, safeLoc)
    }
  }
  return safeLoc
}))
ipcMain.handle('get-theme', () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'))

// ─── Third-party cookie helper ─────────────────────────────────────────────────
// Enforcement lives entirely at the request layer: onBeforeSendHeaders strips the
// Cookie header on third-party sub-requests and onHeadersReceived drops third-party
// Set-Cookie, both gated on the live `blockThirdPartyCookies` setting. No per-session
// state needs to be toggled, so there is no apply step on startup or on save.

// ─── App menu ──────────────────────────────────────────────────────────────────
function buildMenu() {
  const template = [
    ...(process.platform === 'darwin'
      ? [{ label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit' }] }]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => createWindow() },
        { type: 'separator' },
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => sendToRenderer('menu-new-tab', {}) },
        { label: 'New Incognito Tab', accelerator: 'CmdOrCtrl+Shift+N', click: () => sendToRenderer('menu-new-incognito', {}) },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => sendToRenderer('menu-close-tab', {}) },
        { type: 'separator' },
        { role: process.platform === 'darwin' ? 'close' : 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => sendToRenderer('menu-reload', {}) },
        { label: 'Force Reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => sendToRenderer('menu-force-reload', {}) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { label: 'Toggle DevTools', accelerator: 'F12', click: () => {
          const focusedWin = BrowserWindow.getFocusedWindow()
          const ws = focusedWin ? windowStates.get(focusedWin.id) : null
          if (ws) ws.browserViews.get(ws.activeTabId)?.webContents.toggleDevTools()
        }},
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ─── App lock: data wipe ───────────────────────────────────────────────────────
async function nukeAllData() {
  // Wipe all electron-store data: history, bookmarks, settings, permissions, session, etc.
  store.clear()

  // Delete the encryption key file — next launch generates a fresh key so the wiped
  // store ciphertext is permanently unrecoverable even if the bytes are recovered.
  storeKey.deleteKey()

  // Wipe Chromium session data: cookies, localStorage, IndexedDB, service workers, cache
  const storages = [
    'appcache', 'cookies', 'filesystem', 'indexdb',
    'localstorage', 'shadercache', 'websql', 'serviceworkers', 'cachestorage',
  ]
  const sessionsToClear = [mainSession()]
  try { sessionsToClear.push(session.fromPartition('incognito')) } catch {}

  for (const sess of sessionsToClear) {
    try { await sess.clearStorageData({ storages }) } catch {}
    try { await sess.clearCache() } catch {}
    try { await sess.clearAuthCache() } catch {}
    try { await sess.clearHostResolverCache() } catch {}
  }
}

// ─── App lock: system authentication ──────────────────────────────────────────
// Uses macOS LocalAuthentication (Touch ID → system password fallback).
// Tracks failed attempts persistently; wipes all data after 3 failures.
const MAX_AUTH_ATTEMPTS = 3

// ── Passphrase auth (cross-platform) ────────────────────────────────────────────
// Touch ID (promptTouchID) is macOS-only, so on Windows/Linux — and on a Mac with
// no enrolled Touch ID — the lock is gated by a passphrase. It's verified against a
// salted scrypt hash kept (inside the already-encrypted store) under 'lockPass'. The
// passphrase gates the UI exactly as Touch ID does; it is not mixed into the store
// encryption key (that stays OS-keychain-bound), matching Touch ID's role today.
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 }
const MIN_PASSPHRASE_LEN = 6

function touchIDAvailable() {
  if (process.platform !== 'darwin') return false
  try { return systemPreferences.canPromptTouchID() } catch { return false }
}

function authMethod() { return touchIDAvailable() ? 'touchid' : 'passphrase' }

function hasPassphrase() {
  const p = store.get('lockPass', null)
  return !!(p && p.salt && p.hash)
}

function setPassphrase(pass) {
  if (typeof pass !== 'string' || pass.length < MIN_PASSPHRASE_LEN || pass.length > 256) return false
  const salt = randomBytes(16)
  const hash = scryptSync(pass, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p })
  store.set('lockPass', { salt: salt.toString('hex'), hash: hash.toString('hex') })
  return true
}

function checkPassphrase(pass) {
  if (typeof pass !== 'string' || pass.length === 0) return false
  const rec = store.get('lockPass', null)
  if (!rec || !rec.salt || !rec.hash) return false
  try {
    const computed = scryptSync(pass, Buffer.from(rec.salt, 'hex'), SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p })
    const stored = Buffer.from(rec.hash, 'hex')
    return computed.length === stored.length && timingSafeEqual(computed, stored)
  } catch { return false }
}

function attemptsLeft() {
  return Math.max(0, MAX_AUTH_ATTEMPTS - store.get('failedAuthAttempts', 0))
}

// Shared success/failure bookkeeping used by BOTH Touch ID and passphrase paths, so
// the 3-strike wipe behaves identically regardless of auth method.
function onAuthSuccess() {
  store.delete('failedAuthAttempts')
  isAppLocked = false
  resetActivity()
  restoreAllActiveViews()
  return { success: true, attemptsLeft: MAX_AUTH_ATTEMPTS }
}

async function onAuthFailure() {
  const failed = store.get('failedAuthAttempts', 0) + 1
  const left = MAX_AUTH_ATTEMPTS - failed
  if (left <= 0) {
    await nukeAllData()
    setTimeout(() => app.quit(), 5000)  // fallback if renderer doesn't call app-quit
    return { success: false, wiped: true, attemptsLeft: 0 }
  }
  store.set('failedAuthAttempts', failed)
  return { success: false, attemptsLeft: left }
}

// Touch ID on macOS (when available). On every other platform this reports that the
// renderer must use the passphrase flow instead — it NEVER auto-unlocks.
ipcMain.handle('app-auth', async () => {
  if (!touchIDAvailable()) {
    return { success: false, needsPassphrase: true, passphraseSet: hasPassphrase(), attemptsLeft: attemptsLeft() }
  }
  try {
    await systemPreferences.promptTouchID('unlock ServeSafe Browser')
    return onAuthSuccess()
  } catch {
    return onAuthFailure()
  }
})

// Verify an entered passphrase (Windows/Linux, or macOS fallback).
ipcMain.handle('app-auth-passphrase', async (_, { passphrase } = {}) => {
  if (!hasPassphrase()) return { success: false, needsSetup: true }
  if (checkPassphrase(passphrase)) return onAuthSuccess()
  return onAuthFailure()
})

// Create (first run) or change (while unlocked) the passphrase. A locked client with
// a passphrase ALREADY set cannot overwrite it — that would be a lock bypass. On a
// fresh install (none set yet) creating one also unlocks, bootstrapping the lock.
ipcMain.handle('app-set-passphrase', (_, { passphrase } = {}) => {
  // While locked, bootstrapping a passphrase is allowed ONLY on platforms whose lock
  // method is actually the passphrase, and only when none exists yet. On a Touch ID
  // Mac a locked client must not set a passphrase to unlock — that bypasses Touch ID.
  if (isAppLocked && (authMethod() !== 'passphrase' || hasPassphrase())) {
    return { success: false, error: 'locked' }
  }
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LEN) {
    return { success: false, error: 'too-short', minLength: MIN_PASSPHRASE_LEN }
  }
  if (!setPassphrase(passphrase)) return { success: false, error: 'invalid' }
  if (isAppLocked) return onAuthSuccess()   // first-run create-and-unlock (passphrase platforms)
  return { success: true }
})

ipcMain.handle('app-auth-state', () => ({
  attemptsLeft: attemptsLeft(),
  appLockEnabled: store.get('appLockEnabled', true),
  isLocked: isAppLocked,
  authMethod: authMethod(),       // 'touchid' (macOS w/ Touch ID) or 'passphrase'
  passphraseSet: hasPassphrase(),
}))

ipcMain.handle('app-lock-enabled-get', () => store.get('appLockEnabled', true))

ipcMain.handle('app-lock-enabled-set', (_, enabled) => {
  if (typeof enabled !== 'boolean') return
  store.set('appLockEnabled', enabled)
  if (!enabled) {
    // Disabling lock — immediately unlock and clear failed-attempt counter
    isAppLocked = false
    store.delete('failedAuthAttempts')
  }
  return enabled
})

ipcMain.handle('app-quit', () => app.quit())

// Activity ping from renderer (throttled at source) — resets the idle timer
ipcMain.on('activity-ping', () => resetActivity())

// ─── Auto-lock timeout setting ─────────────────────────────────────────────────
const VALID_AUTOLOCK_MINUTES = [0, 1, 5, 10, 15, 30]  // 0 = disabled

ipcMain.handle('autolock-get', () => store.get('autoLockMinutes', 5))

ipcMain.handle('autolock-set', (_, minutes) => {
  const m = VALID_AUTOLOCK_MINUTES.includes(minutes) ? minutes : 5
  store.set('autoLockMinutes', m)
  return m
})

const SUPPORTED_LANGUAGES = new Set(['en','ar','de','es','fr','hi','ja','ko','pt','zh'])

ipcMain.handle('language-get', () => store.get('language', 'en'))

ipcMain.handle('language-set', (_, lang) => {
  if (typeof lang !== 'string' || !SUPPORTED_LANGUAGES.has(lang)) return store.get('language', 'en')
  store.set('language', lang)
  return lang
})

// ─── App lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  // Initialize the encrypted store FIRST — everything else reads from it
  await storeKey.init()
  store = storeKey.getStore()

  // Respect the user's app-lock preference — default enabled
  isAppLocked = store.get('appLockEnabled', true)

  // Start idle auto-lock timer (checks every 30 s; skips when already locked)
  idleCheckTimer = setInterval(() => {
    if (isAppLocked) return
    if (!store.get('appLockEnabled', true)) return  // lock feature disabled
    const minutes = store.get('autoLockMinutes', 5)
    if (minutes === 0) return  // 0 = disabled
    if (Date.now() - lastActivity >= minutes * 60_000) {
      isAppLocked = true
      // Hide every BrowserView in each window so the lock screen is visible.
      for (const ws of windowStates.values()) {
        ws.overlayActive = true
        detachAllBrowserViews(ws)
        sendToWindow(ws, 'lock-app', {})
      }
    }
  }, 30_000)

  // Set up the in-memory browsing session once. Mark it so createBrowserView
  // doesn't try to re-run setup (mirrors the incognito guard).
  const main = mainSession()
  setupSession(main)
  main._servesafeSetup = true

  // Route all DNS over HTTPS (DoH) per the Secure-DNS setting. Must run after
  // the ready event, which app.whenReady() guarantees.
  applySecureDns()

  // Load the ad/tracker filter engines (cache-first; builds in the background).
  // Non-blocking: request filtering falls back to the static lists until ready.
  filterEngine.init()

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  clearInterval(idleCheckTimer)
  if (process.platform !== 'darwin') app.quit()
})
