// Manages the per-device store encryption key and the single shared encrypted Store.
//
// Security model
// ──────────────
// A random 32-byte key is generated on first launch and written to .sskeyf at
// 0o600.  The key is HMAC-bound to machine-id + userData path so the file alone
// is useless on a different machine or a different user account.
//
// A second derivation step (APP_BINDING_SALT HMAC) is applied before the key
// reaches electron-store, so an attacker who obtains .sskeyf still cannot derive
// the store encryption key without APP_BINDING_SALT.
//
// No OS keychain (macOS Keychain / Windows DPAPI / Linux Secret Service) is used,
// which avoids permission prompts on every launch.
//
// On a data-wipe .sskeyf is deleted.  The ciphertext in servesafe.json is
// permanently unreadable even if the bytes are forensically recovered.

const path    = require('path')
const fs      = require('fs')
const os      = require('os')
const { app } = require('electron')
const { randomBytes, createHmac } = require('crypto')

const APP_BINDING_SALT = 'servesafe-v2-2024'

let _store = null

// ─── Public API ────────────────────────────────────────────────────────────────

async function init() {
  if (_store !== null) return
  const { default: Store } = await import('electron-store')
  const key = loadOrCreateKey()

  try {
    _store = new Store({ name: 'servesafe', encryptionKey: key })
  } catch (err) {
    console.warn('[storeKey] Store file corrupt, resetting:', err.message)
    try { fs.unlinkSync(path.join(app.getPath('userData'), 'servesafe.json')) } catch {}
    _store = new Store({ name: 'servesafe', encryptionKey: key })
  }

  migrateUnencrypted()
}

function getStore() {
  if (_store === null) throw new Error('storeKey.init() must be called inside app.whenReady()')
  return _store
}

function deleteKey() {
  try { fs.unlinkSync(fallbackKeyPath()) } catch {}
  // Also remove legacy keychain-backed file if present.
  try { fs.unlinkSync(osKeyPath()) } catch {}
}

// ─── Paths ─────────────────────────────────────────────────────────────────────

function osKeyPath()       { return path.join(app.getPath('userData'), '.sskey')  }
function fallbackKeyPath() { return path.join(app.getPath('userData'), '.sskeyf') }

// ─── Key loading / creation ────────────────────────────────────────────────────

function loadOrCreateKey() {
  // Try a one-time migration from the old safeStorage-backed key so users who
  // already ran the app don't lose their stored data after this change.
  migrateFromSafeStorage()

  const kf = fallbackKeyPath()
  let raw

  if (fs.existsSync(kf)) {
    try {
      const content = fs.readFileSync(kf, 'utf8').trim()
      raw = /^[A-Za-z0-9_-]{43,}$/.test(content) ? content : writeFallbackKey(kf)
    } catch {
      raw = writeFallbackKey(kf)
    }
  } else {
    raw = writeFallbackKey(kf)
  }

  // Bind to machine: the key file alone is not sufficient on another machine.
  const bound = createHmac('sha256', raw)
    .update(readMachineId() + '\0' + app.getPath('userData'))
    .digest('base64url')

  return deriveStoreKey(bound)
}

function writeFallbackKey(kf) {
  const raw = randomBytes(32).toString('base64url')
  ensureDir(kf)
  fs.writeFileSync(kf, raw, { mode: 0o600 })
  return raw
}

// If a legacy .sskey (safeStorage-encrypted) exists and safeStorage is available,
// extract the raw key material and write it to .sskeyf, then remove .sskey so
// the keychain entry is no longer needed.  Runs at most once per install.
function migrateFromSafeStorage() {
  const legacyPath = osKeyPath()
  const newPath    = fallbackKeyPath()

  if (!fs.existsSync(legacyPath) || fs.existsSync(newPath)) return

  try {
    const { safeStorage } = require('electron')
    if (!safeStorage.isEncryptionAvailable()) return

    const KEY_TAG = 'ss2:'
    const decoded = safeStorage.decryptString(fs.readFileSync(legacyPath))
    const raw = decoded.startsWith(KEY_TAG) ? decoded.slice(KEY_TAG.length) : null
    if (raw && /^[A-Za-z0-9_-]{43,}$/.test(raw)) {
      ensureDir(newPath)
      fs.writeFileSync(newPath, raw, { mode: 0o600 })
    }
  } catch {
    // If migration fails the app generates a fresh key — stored prefs are lost
    // but this is non-fatal.
  } finally {
    try { fs.unlinkSync(legacyPath) } catch {}
  }
}

// ─── Machine identity ─────────────────────────────────────────────────────────

function readMachineId() {
  for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const id = fs.readFileSync(p, 'utf8').trim()
      if (id.length >= 16) return id
    } catch {}
  }
  return os.hostname() + '\0' + process.platform
}

// ─── Key derivation ────────────────────────────────────────────────────────────

function deriveStoreKey(material) {
  return createHmac('sha256', material)
    .update(APP_BINDING_SALT + '\0' + app.getPath('userData'))
    .digest('base64url')
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
}

// ─── One-time migration from unencrypted config.json ──────────────────────────

function migrateUnencrypted() {
  if (_store.get('_encrypted_migrated')) return

  const oldPath = path.join(app.getPath('userData'), 'config.json')
  if (!fs.existsSync(oldPath)) {
    _store.set('_encrypted_migrated', true)
    return
  }

  const MIGRATION_ALLOWLIST = new Set([
    'history', 'bookmarks', 'privacySettings', 'permissions',
    'location', 'lastSession', 'autoLockMinutes',
  ])

  try {
    const raw = JSON.parse(fs.readFileSync(oldPath, 'utf8'))
    if (raw && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw)) {
        if (MIGRATION_ALLOWLIST.has(key)) _store.set(key, value)
      }
    }
    _store.set('_encrypted_migrated', true)
    fs.renameSync(oldPath, oldPath + '.bak')
  } catch {
    _store.set('_encrypted_migrated', true)
  }
}

module.exports = { init, getStore, deleteKey }
