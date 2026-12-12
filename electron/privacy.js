const { getStore } = require('./storeKey')
const { isTracker, TRACKER_DOMAINS } = require('./trackerData')
const { isAd } = require('./adData')

// Accepted minimum-TLS values, in ascending order. These are exactly the strings
// Electron's session.setSSLConfig({ minVersion }) understands. 'tls1.2' is the
// sane default floor (TLS 1.0/1.1 are deprecated and insecure); a user who needs
// to reach an old intranet host can lower it, and a user who wants to refuse
// anything below TLS 1.3 can raise it.
const TLS_VERSIONS = ['tls1', 'tls1.1', 'tls1.2', 'tls1.3']

// Which encrypted-DNS resolver the browser trusts. Even over DoH the resolver
// operator sees the full list of domains you visit, so this is a trust choice, not
// just a reliability one. Built-in presets use IP-literal endpoints (no bootstrap
// lookup leaks to the OS); 'custom' lets the user point at their own resolver.
const DNS_PROVIDERS = ['cloudflare', 'quad9', 'google', 'custom']

const DEFAULT_SETTINGS = {
  doNotTrack: true,
  globalPrivacyControl: true,
  blockTrackers: true,
  blockAds: true,
  httpsOnly: false,
  blockThirdPartyCookies: true,
  blockJavaScript: false,
  blockDownloads: false,
  blockCryptoMining: true,
  antiFingerprinting: true,
  secureDns: true,
  blockBounceTracking: true,
  minTlsVersion: 'tls1.2',
  dnsProvider: 'cloudflare',
  customDohUrl: '',
  proxyEnabled: false,
  proxyUrl: '',
  allowPrivateNetwork: false,
}

function getSettings() {
  return { ...DEFAULT_SETTINGS, ...getStore().get('privacySettings', {}) }
}

function saveSettings(patch) {
  const current = getSettings()
  getStore().set('privacySettings', { ...current, ...patch })
  return getSettings()
}

module.exports = { getSettings, saveSettings, isTracker, isAd, TRACKER_DOMAINS, TLS_VERSIONS, DNS_PROVIDERS }
