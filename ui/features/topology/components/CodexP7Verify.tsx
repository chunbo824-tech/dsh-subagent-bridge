import { useEffect, useState } from 'react'
import { useStudio } from '@/app/context'
import { diagnostic, t, type Issue } from '@/i18n'
import { useFailure } from '@/i18n/hooks/useFailure'
import { asIssue, call } from '@/services/runtime'
import { Button } from '@/components/ui/Controls'
import { Picker } from '@/components/ui/Combobox'
import s from '@/styles/studio.module.css'

type Mode = 'direct' | 'review'

type Lookup = {
  id: string
  cwdMatches: boolean
  projectMatches: boolean
  firstUserMessageMatches: boolean
}

type Checks = {
  sameHandoffReplay: string
  postRevokeDifferentHandoff: string
  postRevokePreflightOnly: boolean
  temporaryGrantCleared: boolean
}

type Result = {
  at: string
  phase: 'complete' | 'failed'
  threadId?: string
  lookup?: Lookup
  verified?: boolean
  checks?: Checks
  error?: NonNullable<Issue['diagnostic']>
  diagnostics?: { phase?: string; reason?: string }
  reportFile: string
  reportWritten: boolean
}

type Status = {
  available: boolean
  reason?: string
  project: string
  projectLabel: string
  projectId: string
  appId: string
  handoffId: string
  receiptText: string
  hasBundle: boolean
  mode: Mode
  reviewReceiptText?: string
  state: string
  busy: boolean
  used: boolean
  sessionId?: string
  reportFile: string
  record?: { phase: string; threadId?: string }
  last?: Result
}

function directoryKey(value: string) {
  return value.replace(/[\\/]+$/, '').replaceAll('/', '\\').toLowerCase()
}

export function CodexP7Verify() {
  const { host, lang } = useStudio()
  const [status, setStatus] = useState<Status>()
  const [busy, wait] = useState(false)
  const [mode, setMode] = useState<Mode>('direct')
  const [error, fail] = useFailure()
  const current = host.currentSession()
  const same = current !== undefined && status !== undefined
    && directoryKey(current.cwd) === directoryKey(status.project)
  const locked = busy || status?.busy === true || status?.used === true
  const selectedMode: Mode = status !== undefined && (status.busy || status.used)
    ? (status.mode === 'review' ? 'review' : 'direct')
    : (mode === 'review' && status?.hasBundle === true ? 'review' : 'direct')
  const receipt = status === undefined ? undefined
    : (status.busy || status.used ? status.receiptText
      : selectedMode === 'review' ? status.reviewReceiptText : status.receiptText)

  async function fetchStatus(signal: AbortSignal) {
    const value = await call<Status>('codexWindow', { action: 'p7Status' }, signal)
    if (!signal.aborted) setStatus(value)
  }

  async function refresh() {
    if (busy) return
    wait(true)
    fail(undefined)
    const controller = new AbortController()
    try {
      await fetchStatus(controller.signal)
    } catch (e) {
      if (!controller.signal.aborted) fail(asIssue(e))
    } finally {
      wait(false)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    wait(true)
    fail(undefined)
    void fetchStatus(controller.signal).catch((e) => {
      if (!controller.signal.aborted) fail(asIssue(e))
    }).finally(() => {
      if (!controller.signal.aborted) wait(false)
    })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!status?.busy) return
    const controller = new AbortController()
    const timer = setInterval(() => {
      void call<Status>('codexWindow', { action: 'p7Status' }, controller.signal)
        .then((value) => { if (!controller.signal.aborted) setStatus(value) })
        .catch(() => { /* The next status refresh will report a real failure. */ })
    }, 1000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [status?.busy])

  async function verify() {
    if (busy || !current || !same || !status?.available || status.busy || status.used
        || (selectedMode === 'review' && !status.hasBundle)) return
    wait(true)
    fail(undefined)
    try {
      const value = await call<Status>('codexWindow',
        { action: 'p7Verify', sessionId: current.id, locale: lang, mode: selectedMode }, host.signal)
      setStatus(value)
    } catch (e) {
      fail(asIssue(e))
    } finally {
      wait(false)
    }
  }

  const shown = status?.last
  const openId = status?.sessionId ?? current?.id

  return (
    <section>
      <div className={s.line}>
        <strong>{t('codexP7Title')}</strong>
      </div>
      <p>{t('codexP7Description')}</p>
      <p>{t('codexP7Modes')}</p>
      {status === undefined && <p>{t('reading')}</p>}
      {status && !status.available && (
        <p role="status">{t('codexP7Unavailable', status.reason ?? '')}</p>
      )}
      {status?.available && (
        <>
          {status.hasBundle ? (
            <>
              <div className={s.line}>
                <span>{t('codexP7Mode')}</span>
                <Picker
                  compact
                  disabled={locked}
                  value={selectedMode}
                  label={t('codexP7Mode')}
                  items={[
                    { value: 'direct', label: t('codexP7Direct') },
                    { value: 'review', label: t('codexP7Review') },
                  ]}
                  onPick={(value) => {
                    if (locked) return
                    setMode(value === 'review' && status.hasBundle ? 'review' : 'direct')
                    fail(undefined)
                  }}
                >
                  {t(selectedMode === 'review' ? 'codexP7Review' : 'codexP7Direct')}
                </Picker>
              </div>
              <p>
                <bdi dir="ltr">{t('codexP7Path', t(selectedMode === 'review' ? 'codexP7Review' : 'codexP7Direct'))}</bdi>
              </p>
            </>
          ) : (
            <p role="status">{t('codexP7NoBundle')}</p>
          )}
          <p><bdi dir="ltr">{t('codexP7Project', status.project)}</bdi></p>
          <p><bdi dir="ltr">{t('codexP7ProjectId', status.projectId)}</bdi></p>
          <p><bdi dir="ltr">{t('codexP7AppId', status.appId)}</bdi></p>
          <p><bdi dir="ltr">{t('codexP7Handoff', status.handoffId)}</bdi></p>
          {receipt && <p><bdi dir="ltr">{t('codexP7Receipt', receipt)}</bdi></p>}
          {current
            ? <p><bdi dir="ltr">{t('codexP7Session', current.id)}</bdi></p>
            : <p>{t('codexP7NoSession')}</p>}
          {current && !same && <p role="status">{t('codexP7WrongSession')}</p>}
          {status.busy && <p role="status">{t('codexP7Running')}</p>}
          {status.busy && openId && (
            <p>
              {t('codexP7Pending')}{' '}
              <Button onClick={() => host.session(openId, true)}>{t('codexP7Open')}</Button>
            </p>
          )}
          {status.used && !status.busy && <p role="status">{t('codexP7Used')}</p>}
          {status.record && (
            <p>
              <bdi dir="ltr">{t('codexP7Record', status.record.phase, status.record.threadId ?? '')}</bdi>
            </p>
          )}
        </>
      )}
      <div className={s.line}>
        {status?.available && (
          <Button disabled={busy || status.busy || status.used || !current || !same} onClick={() => void verify()}>
            {t('codexP7Run')}
          </Button>
        )}
        <Button disabled={busy} onClick={() => void refresh()}>{t('refresh')}</Button>
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}
      {shown && (
        <>
          {shown.phase === 'complete' ? (
            <>
              <p role="status">{t('codexP7Complete', shown.threadId ?? '')}</p>
              {shown.lookup && shown.lookup.cwdMatches && shown.lookup.projectMatches
                && shown.lookup.firstUserMessageMatches && <p>{t('codexP7LookupOk')}</p>}
              {shown.checks && (
                <p>
                  <bdi dir="ltr">{t('codexP7ChecksCodes',
                    shown.checks.sameHandoffReplay, shown.checks.postRevokeDifferentHandoff)}</bdi>
                </p>
              )}
              {shown.verified && <p>{t('codexP7Verified')}</p>}
            </>
          ) : (
            <p className={s.error} role="alert">
              {diagnostic({ issue: t('codexP7Failed'), diagnostic: shown.error })}
            </p>
          )}
          {shown.diagnostics?.reason && (
            <p role="status">{t('codexP7Diagnostics', shown.diagnostics.reason)}</p>
          )}
          <p><bdi dir="ltr">{t('codexP7Report', shown.reportFile)}</bdi></p>
          {!shown.reportWritten && (
            <p className={s.error} role="alert">{t('codexP7NotWritten')}</p>
          )}
        </>
      )}
    </section>
  )
}
