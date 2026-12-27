import { useEffect, useState } from 'react'
import { useStudio } from '@/app/context'
import { diagnostic, t, type Issue } from '@/i18n'
import { useFailure } from '@/i18n/hooks/useFailure'
import { asIssue, call } from '@/services/runtime'
import { Button } from '@/components/ui/Controls'
import s from '@/styles/studio.module.css'

type ObservationSummary = { windowsTotal: number; windowsParsed: number; editors: number; invokeControls: number }
type ObservationResult = {
  at: string
  phase: 'complete' | 'failed'
  project: string
  projectLabel: string
  sessionId: string
  timeoutMs: number
  reportFile: string
  reportWritten: boolean
  error?: NonNullable<Issue['diagnostic']>
  summary?: ObservationSummary
}
type ObservationStatus = {
  available: boolean
  reason?: 'missing' | 'invalid' | 'disabled'
  project?: string
  projectLabel?: string
  timeoutMs?: number
  busy?: boolean
  reportFile: string
  last?: ObservationResult
}

export function CodexWindowObservation() {
  const { host } = useStudio()
  const [status, setStatus] = useState<ObservationStatus>()
  const [result, setResult] = useState<ObservationResult>()
  const [busy, wait] = useState(false)
  const [error, fail] = useFailure()
  const current = host.currentSession()

  async function load(signal: AbortSignal) {
    try {
      const value = await call<ObservationStatus>('codexWindow', { action: 'observation' }, signal)
      if (signal.aborted) return
      setStatus(value)
      setResult(value.last)
    } catch (e) {
      if (!signal.aborted) fail(asIssue(e))
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    wait(true)
    fail(undefined)
    void load(controller.signal).finally(() => {
      if (!controller.signal.aborted) wait(false)
    })
    return () => controller.abort()
  }, [])

  async function refresh() {
    if (busy) return
    wait(true)
    fail(undefined)
    try {
      await load(host.signal)
    } finally {
      wait(false)
    }
  }

  async function observe() {
    if (busy || !current) return
    wait(true)
    fail(undefined)
    try {
      const value = await call<ObservationResult>('codexWindow',
        { action: 'observe', sessionId: current.id }, host.signal)
      setResult(value)
      setStatus((previous) => previous ? { ...previous, busy: false, last: value } : previous)
    } catch (e) {
      fail(asIssue(e))
    } finally {
      wait(false)
    }
  }

  const running = busy || status?.busy === true
  const shown = result
  return (
    <section>
      <div className={s.line}>
        <strong>{t('codexObservationTitle')}</strong>
      </div>
      <p>{t('codexObservationDescription')}</p>
      {status === undefined && <p>{t('reading')}</p>}
      {status && !status.available && (
        <p role="status">
          {t(status.reason === 'invalid'
            ? 'codexObservationInvalid'
            : status.reason === 'disabled'
              ? 'codexObservationDisabled'
              : 'codexObservationMissing')}
        </p>
      )}
      {status?.available && (
        <>
          <p><bdi dir="ltr">{t('codexObservationOnly', status.project ?? '')}</bdi></p>
          {current
            ? <p><bdi dir="ltr">{t('codexObservationSame', current.id)}</bdi></p>
            : <p>{t('codexObservationNoSession')}</p>}
          {status.busy && <p role="status">{t('codexObservationBusy')}</p>}
          <div className={s.line}>
            <Button disabled={!current || running} onClick={() => void observe()}>
              {running ? t('codexObservationRunning') : t('codexObservationRun')}
            </Button>
            <Button disabled={busy} onClick={() => void refresh()}>{t('refresh')}</Button>
          </div>
          {!shown && (
            <p><bdi dir="ltr">{t('codexObservationFile', status.reportFile)}</bdi></p>
          )}
        </>
      )}
      {error && <p className={s.error} role="alert">{error}</p>}
      {shown && (
        <>
          {shown.phase === 'complete' && shown.summary && (
            <p>
              {t('codexObservationSummary', shown.summary.windowsTotal, shown.summary.windowsParsed,
                shown.summary.editors, shown.summary.invokeControls)}
            </p>
          )}
          {shown.phase === 'failed' && shown.error && (
            <p role="alert">{diagnostic({ issue: t('codexObservationFailed'), diagnostic: shown.error })}</p>
          )}
          <p><bdi dir="ltr">{t('codexObservationFile', shown.reportFile)}</bdi></p>
          {!shown.reportWritten && (
            <p className={s.error} role="alert">{t('codexObservationNotWritten')}</p>
          )}
        </>
      )}
    </section>
  )
}
