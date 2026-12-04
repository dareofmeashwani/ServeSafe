import React, { useState, useEffect } from 'react'
import { useT } from '../LanguageContext.jsx'
import { LockIcon, AlertTriangleIcon } from './Icons.jsx'

export function LockScreen({ onUnlock, onExit }) {
  // mode: 'touchid' | 'enter' (verify passphrase) | 'create' (first-run set)
  const [mode, setMode] = useState(null)
  const [status, setStatus] = useState('idle')  // idle | loading | error | wiped
  const [errorMsg, setErrorMsg] = useState('')
  const [attemptsLeft, setAttemptsLeft] = useState(3)
  const [pass, setPass] = useState('')
  const [confirm, setConfirm] = useState('')
  const t = useT()

  // Handle the common result shape from any auth call (Touch ID / passphrase).
  const handleResult = (result) => {
    if (result?.success) { onUnlock(); return }
    if (result?.wiped) {
      setStatus('wiped'); setAttemptsLeft(0)
      setTimeout(() => window.browser?.quitApp?.(), 4000)
      return
    }
    const left = result?.attemptsLeft ?? Math.max(0, attemptsLeft - 1)
    setAttemptsLeft(left)
    setStatus('error')
    setErrorMsg(`${t.authFailed} ${t.attemptsRemaining(left)}`)
  }

  const touchId = async () => {
    setStatus('loading'); setErrorMsg('')
    try {
      const result = await window.browser?.authenticateSystem('Unlock ServeSafe Browser')
      // macOS with no enrolled Touch ID falls back to passphrase.
      if (result?.needsPassphrase) {
        setMode(result.passphraseSet ? 'enter' : 'create')
        setStatus('idle')
        return
      }
      handleResult(result)
    } catch {
      setStatus('error'); setErrorMsg(t.authUnavailable)
    }
  }

  const submitEnter = async (e) => {
    e?.preventDefault()
    if (!pass) return
    setStatus('loading'); setErrorMsg('')
    try {
      const result = await window.browser?.authenticatePassphrase(pass)
      setPass('')
      if (result?.needsSetup) { setMode('create'); setStatus('idle'); return }
      handleResult(result)
    } catch {
      setStatus('error'); setErrorMsg(t.authUnavailable)
    }
  }

  const submitCreate = async (e) => {
    e?.preventDefault()
    if (pass.length < 6) { setStatus('error'); setErrorMsg(t.passphraseTooShort); return }
    if (pass !== confirm) { setStatus('error'); setErrorMsg(t.passphraseMismatch); return }
    setStatus('loading'); setErrorMsg('')
    try {
      const result = await window.browser?.setPassphrase(pass)
      setPass(''); setConfirm('')
      if (result?.error === 'too-short') { setStatus('error'); setErrorMsg(t.passphraseTooShort); return }
      handleResult(result)
    } catch {
      setStatus('error'); setErrorMsg(t.authUnavailable)
    }
  }

  useEffect(() => {
    let cancelled = false
    window.browser?.getAuthState?.().then(s => {
      if (cancelled || !s) return
      if (s.attemptsLeft !== undefined) setAttemptsLeft(s.attemptsLeft)
      if (s.authMethod === 'touchid') {
        setMode('touchid')
      } else {
        setMode(s.passphraseSet ? 'enter' : 'create')
      }
    }).catch(() => setMode('enter'))
    return () => { cancelled = true }
  }, [])

  // Kick off Touch ID automatically once we know that's the method.
  useEffect(() => { if (mode === 'touchid' && status === 'idle') touchId() }, [mode])

  if (status === 'wiped') {
    return (
      <div className="lock-screen">
        <div className="lock-card">
          <div className="lock-icon lock-icon-danger"><AlertTriangleIcon size={52} /></div>
          <h1 className="lock-title">{t.allDataErased}</h1>
          <p className="lock-subtitle">{t.tooManyAttempts}<br />{t.dataDeleted}</p>
          <p className="lock-wipe-notice">{t.appWillClose}</p>
        </div>
      </div>
    )
  }

  const inputStyle = {
    width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 6,
    border: '1px solid var(--border, #444)', background: 'var(--input-bg, rgba(127,127,127,0.1))',
    color: 'inherit', font: 'inherit', marginTop: 8,
  }

  return (
    <div className="lock-screen">
      <div className="lock-card">
        <div className="lock-icon"><LockIcon size={52} /></div>
        <h1 className="lock-title">ServeSafe</h1>

        {mode === 'touchid' && (
          <>
            <p className="lock-subtitle">{status === 'loading' ? t.waitingAuth : t.verifyIdentity}</p>
            {attemptsLeft < 3 && status !== 'loading' && (
              <p className={`lock-attempts${attemptsLeft === 1 ? ' lock-attempts-danger' : ''}`}>{t.attemptsRemaining(attemptsLeft)}</p>
            )}
            {status === 'error' && errorMsg && <p className="lock-error">{errorMsg}</p>}
            <div className="lock-actions">
              <button className="lock-btn" onClick={touchId} disabled={status === 'loading'}>
                {status === 'loading' ? t.authenticating : t.unlock}
              </button>
              <button className="lock-exit-btn" onClick={onExit}>{t.exit}</button>
            </div>
          </>
        )}

        {mode === 'enter' && (
          <form onSubmit={submitEnter}>
            <p className="lock-subtitle">{t.enterPassphrase}</p>
            <input type="password" autoFocus value={pass} onChange={e => setPass(e.target.value)}
              placeholder={t.passphrase} style={inputStyle} />
            {attemptsLeft < 3 && (
              <p className={`lock-attempts${attemptsLeft === 1 ? ' lock-attempts-danger' : ''}`}>{t.attemptsRemaining(attemptsLeft)}</p>
            )}
            {status === 'error' && errorMsg && <p className="lock-error">{errorMsg}</p>}
            <div className="lock-actions">
              <button type="submit" className="lock-btn" disabled={status === 'loading' || !pass}>
                {status === 'loading' ? t.authenticating : t.unlock}
              </button>
              <button type="button" className="lock-exit-btn" onClick={onExit}>{t.exit}</button>
            </div>
          </form>
        )}

        {mode === 'create' && (
          <form onSubmit={submitCreate}>
            <p className="lock-subtitle">{t.createPassphraseDesc}</p>
            <input type="password" autoFocus value={pass} onChange={e => setPass(e.target.value)}
              placeholder={t.passphrase} style={inputStyle} />
            <input type="password" value={confirm} onChange={e => setConfirm(e.target.value)}
              placeholder={t.confirmPassphrase} style={inputStyle} />
            {status === 'error' && errorMsg && <p className="lock-error">{errorMsg}</p>}
            <div className="lock-actions">
              <button type="submit" className="lock-btn" disabled={status === 'loading' || !pass || !confirm}>
                {t.setPassphraseUnlock}
              </button>
              <button type="button" className="lock-exit-btn" onClick={onExit}>{t.exit}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
