# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately via GitHub's **"Report a vulnerability"** (Security → Advisories) rather than opening a public issue. Include reproduction steps and the affected version/commit.

---

## Threat model

ServeSafe is a privacy-first desktop browser. Its protections are designed around one principle: **what you do stays on your machine.**

**What ServeSafe defends against**

- **Network observers** (ISP, LAN, captive portals): DNS is sent over HTTPS (DoH) with no plaintext fallback and no bootstrap lookup; HTTPS-only mode and a configurable TLS floor refuse weak transport.
- **Cross-site tracking & fingerprinting**: per-site/per-session identity (canvas/audio/WebGL noise, UA rotation), Client-Hint stripping, WebGPU disabled, timer coarsening, third-party cookie/storage isolation, bounce-tracking protection.
- **Other local applications reading your data**: browsing network state (cookies, cache, storage, host-resolver cache) is held **in memory only** and never written to disk; deliberate user data (history, bookmarks, settings) is stored in a single **AES-256-GCM** file whose key lives in the OS credential store and is HMAC-bound to this app, so another app that reads the same keychain entry cannot reconstruct it.
- **On-disk tampering with the app**: packaged builds flip Electron fuses (`RunAsNode`, `NODE_OPTIONS`, inspector all disabled) and enable embedded ASAR integrity validation.
- **Telemetry / phone-home**: all background Chromium networking is disabled; the app itself sends nothing.

**What ServeSafe does _not_ protect against (out of scope)**

- A compromised OS, kernel, or an attacker with root / your user session actively running while the app is unlocked.
- Your **IP address** being visible to the sites you visit and to your DNS resolver operator (see residuals below). ServeSafe is not an anonymity network (no Tor/VPN).
- Malware already running as your user that can read process memory.

---

## Known residual risks

These are accepted limitations, documented deliberately rather than silently.

- **Memory residency / swap.** In-memory cookies/cache and the decrypted store key can be paged to disk by the OS virtual-memory system (swap / compressed memory). ServeSafe does not pin or `mlock` these pages — doing so reliably requires a native module and, on macOS, entitlements the app does not claim. On a machine with encrypted swap (FileVault on macOS, dm-crypt/BitLocker elsewhere) this is mitigated at rest; without it, sensitive bytes may transiently reach disk. **Enable full-disk / swap encryption.**
- **DNS resolver trust.** DoH hides your queries from the network, but the resolver you select (Cloudflare / Quad9 / Google, or a custom endpoint) still sees the full list of domains you visit. Choose an operator you trust, or point the custom-resolver field at your own.
- **ASAR integrity needs signing to be tamper-proof.** The integrity fuse is only enforced against a valid code signature; an unsigned/ad-hoc build can be re-signed after tampering by a local attacker. Distribute **signed + notarized** builds.
- **Worker-thread timing.** `performance.now()` is coarsened on the main thread; dedicated/shared Web Workers have their own global that the document-start content script cannot reach, so worker-side high-resolution timing is not coarsened.

---

## Supply chain

- The committed `package-lock.json` is authoritative. CI installs with **`npm ci`** (fails if `package.json` and the lockfile disagree) and runs **`npm audit`** to surface vulnerable dependencies. See [`.github/workflows/ci.yml`](.github/workflows/ci.yml).
- Chromium's component updater and all background update channels are disabled (`disable-component-update`, `disable-background-networking`). **ServeSafe ships no auto-updater.** If one is ever added, it must use a signed update channel with signature verification before apply — never an unauthenticated fetch — to preserve the fuse/ASAR-integrity guarantees above.
- Release builds should be code-signed and notarized (macOS `hardenedRuntime`, Windows Authenticode). Signing credentials are supplied via environment/CI secrets and are never committed.
