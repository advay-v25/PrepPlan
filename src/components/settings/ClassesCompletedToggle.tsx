"use client"

import { useLayoutEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { PlanImpactSummary, isNotable, type PlanImpact } from '../onboarding/PlanImpactSummary'

export function ClassesCompletedToggle({ classesCompletedAt }: { classesCompletedAt: string | null }) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [unconfirmed, setUnconfirmed] = useState(false)
  // The effect is read before anything changes; `data` null means no accepted session is affected.
  const [preview, setPreview] = useState<{ data: PlanImpact | null } | null>(null)
  const [previewFailed, setPreviewFailed] = useState(false)
  const done = classesCompletedAt != null
  const confirmButton = useRef<HTMLButtonElement>(null)
  const toggleButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)
  useLayoutEffect(() => {
    if (preview) confirmButton.current?.focus()
    else if (returnFocus.current) { returnFocus.current = false; toggleButton.current?.focus() }
  }, [preview])

  const post = (body: object) => fetch('/api/profile/classes-completed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

  async function check() {
    setBusy(true); setError(''); setPreviewFailed(false)
    try {
      const res = await post({ done: !done, preview: true })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok) setPreview({ data: data.impact })
      else { setError(data?.error || 'The effect of this change could not be previewed. Nothing was saved.'); setPreviewFailed(res.status >= 500) }
    } catch { setError('The connection dropped while checking what this changes. Nothing was saved.') } finally { setBusy(false) }
  }

  async function toggle() {
    setBusy(true); setError(''); setPreviewFailed(false)
    try {
      const res = await post({ done: !done })
      if (res.ok) { setPreview(null); router.refresh(); return }
      const refusal = res.status < 500 ? (await res.json().catch(() => null))?.error : null
      setPreview(null)
      if (refusal) setError(refusal); else setUnconfirmed(true)
    // No reply, or a server failure, is not proof that nothing was saved: the student checks the saved setting before choosing again.
    } catch { setPreview(null); setUnconfirmed(true) } finally {
      setBusy(false)
    }
  }

  return (
    <div className="settings-classes-done">
      <p className="fine-print">
        {done
          ? `Marked finished on ${classesCompletedAt}. From then on your roadmap plans consolidation and revision like a self-study plan. Your accepted week, finished work and class history are unchanged; review any adjustment to unfinished work in Calendar.`
          : "If your classes finished without a known end date, mark them done — your roadmap moves into consolidation and revision instead of waiting on a class it no longer expects."}
      </p>
      {error && <p role="alert" className="review-error">{error}</p>}
      {unconfirmed && <p role="alert" className="review-error">We could not confirm whether this saved. <button type="button" className="text-button" onClick={() => window.location.reload()}>Reload to see the saved setting</button></p>}
      {previewFailed && <button type="button" className="text-button" onClick={toggle} disabled={busy}>Save without a preview</button>}
      {preview ? (
        <div role="group" aria-label="Check before saving" data-setup-preview>
          <p><strong>Nothing is saved yet.</strong> {isNotable(preview.data) ? '' : 'The sessions and study time in your accepted week are not affected.'}</p>
          {isNotable(preview.data) && <PlanImpactSummary impact={preview.data} saved={false} />}
          <button ref={confirmButton} type="button" className="primary-button" onClick={toggle} disabled={busy}>{done ? 'Confirm: classes are ongoing' : 'Confirm: classes have finished'}</button>
          <button type="button" className="text-button" disabled={busy} onClick={() => { returnFocus.current = true; setPreview(null) }}>Keep as it is</button>
        </div>
      ) : (
        <button ref={toggleButton} type="button" className="secondary-button" onClick={check} disabled={busy || unconfirmed}>
          {done ? 'Undo — classes are still ongoing' : 'Mark my classes as finished'}
        </button>
      )}
    </div>
  )
}
