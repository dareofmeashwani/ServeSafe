import React from 'react'
import { useT } from '../LanguageContext.jsx'
import { DownloadIcon, XIcon } from './Icons.jsx'

export function DownloadPromptDialog({ prompt, onDone }) {
  const t = useT()
  if (!prompt) return null

  const respond = (action) => {
    window.browser.respondToDownloadPrompt(prompt.id, action)
    onDone()
  }

  return (
    <div className="dialog-overlay" onClick={() => respond('cancel')}>
      <div className="download-prompt-card" onClick={e => e.stopPropagation()}>
        <div className="download-prompt-header">
          <DownloadIcon size={18} />
          <span>{t.downloadPromptTitle}</span>
          <button className="download-prompt-close" onClick={() => respond('cancel')}>
            <XIcon size={14} />
          </button>
        </div>

        <div className="download-prompt-filename" title={prompt.filename}>
          {prompt.filename}
        </div>
        <div className="download-prompt-url" title={prompt.url}>
          {prompt.url}
        </div>

        <div className="download-prompt-actions">
          <button className="download-prompt-btn download-prompt-btn-secondary"
            onClick={() => respond('copy')}>
            {t.downloadPromptCopy}
          </button>
          <button className="download-prompt-btn download-prompt-btn-primary"
            onClick={() => respond('save')}>
            {t.downloadPromptSave}
          </button>
          <button className="download-prompt-btn download-prompt-btn-cancel"
            onClick={() => respond('cancel')}>
            {t.downloadPromptCancel}
          </button>
        </div>
      </div>
    </div>
  )
}
