import { useEffect, useState } from 'react'
import { useStudio } from '@/app/context'
import { t } from '@/i18n'
import { useFailure } from '@/i18n/hooks/useFailure'
import { asIssue, call } from '@/services/runtime'
import { Button } from '@/components/ui/Controls'
import { Picker } from '@/components/ui/Combobox'
import { Modal } from '@/components/ui/Dialog'
import { Icon } from '@/components/ui/Icon'
import { CodexWindowObservation } from './CodexWindowObservation'
import { CodexP7Verify } from './CodexP7Verify'
import s from '@/styles/studio.module.css'

type Grant = { sessionId: string; project: string; action: string; grantedAt: number }
type Status = { available: boolean; reason?: 'host' | 'journal'; grant?: Grant }
type Choice = { id: string; label: string; cwd: string }

export function CodexDesktopGrant({ project }: { project: string }) {
  const { host, lang } = useStudio()
  const [show, open] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [choices, setChoices] = useState<Choice[]>([])
  const [sessionId, choose] = useState('')
  const [busy, wait] = useState(false)
  const [asking, askingNow] = useState(false)
  const [error, fail] = useFailure()

  function sync(value: Status) {
    const rows = host.sessionChoices()
    setStatus(value)
    setChoices(rows)
    choose((current) => {
      if (value.grant?.sessionId && rows.some(row => row.id === value.grant!.sessionId)) return value.grant!.sessionId
      if (current && rows.some(row => row.id === current)) return current
      return rows[0]?.id ?? ''
    })
  }

  async function load(signal?: AbortSignal) {
    wait(true)
    fail(undefined)
    try {
      const value = await call<Status>('codexWindow', { action: 'status' }, signal ?? host.signal)
      if (!signal?.aborted && !host.signal.aborted) sync(value)
    } catch (e) {
      if (!signal?.aborted) fail(asIssue(e))
    } finally {
      if (!signal?.aborted) wait(false)
    }
  }

  useEffect(() => {
    if (!show) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [show])

  async function authorize() {
    if (busy || !project || !sessionId) return
    wait(true)
    askingNow(true)
    fail(undefined)
    try {
      const value = await call<Status>('codexWindow', { action: 'authorize', sessionId, project, locale: lang }, host.signal)
      sync(value)
      askingNow(false)
    } catch (e) {
      askingNow(false)
      fail(asIssue(e))
    } finally {
      wait(false)
    }
  }

  async function revoke() {
    if (busy) return
    wait(true)
    fail(undefined)
    try {
      sync(await call<Status>('codexWindow', { action: 'revoke' }, host.signal))
      askingNow(false)
    } catch (e) {
      fail(asIssue(e))
    } finally {
      wait(false)
    }
  }

  const active = status?.grant
  const same = active?.project === project && active?.sessionId === sessionId
  const unavailable = status?.available === false
  const label = unavailable
    ? t('codexWindowUnavailable')
    : active
      ? t('codexWindowActive')
      : t('codexWindowOff')
  return (
    <>
      <Button onClick={() => open(true)} title={t('codexWindow')}>
        <Icon name="review" />
        {t('codexWindow')}
        <Icon name="down" size={13} />
      </Button>
      {show && (
        <Modal title={t('codexWindowTitle')} close={() => open(false)}>
          <p>{t('codexWindowDescription')}</p>
          <p>{t('codexWindowRisk')}</p>
          <div className={s.line}>
            <strong>{t('codexWindowScope')}</strong>
            <span>{t('codexWindowAction')}</span>
          </div>
          <div className={s.line}>
            {t('codexWindowProject')}
            <bdi dir="ltr">{project || t('codexWindowProjectFirst')}</bdi>
          </div>
          <div className={s.line}>
            {t('codexWindowSession')}
            {choices.length > 0 ? (
              <Picker
                value={sessionId}
                label={t('codexWindowPickSession')}
                items={choices.map(choice => ({ value: choice.id, label: choice.label, detail: choice.cwd || choice.id }))}
                onPick={(value) => {
                  choose(value)
                  fail(undefined)
                }}
              >
                {choices.find(choice => choice.id === sessionId)?.label ?? t('codexWindowPickSession')}
              </Picker>
            ) : (
              <span>{t('codexWindowNoSessions')}</span>
            )}
          </div>
          <div className={s.line}>
            {t('codexWindowStatus')}
            <strong>{label}</strong>
          </div>
          {active && <p>{t('codexWindowActiveFor', active.project, active.sessionId)}</p>}
          {active && !same && <p>{t('codexWindowReplace')}</p>}
          {unavailable && <p role="alert">{t(status?.reason === 'journal' ? 'codexWindowJournalUnavailable' : 'codexWindowUnavailable')}</p>}
          <p>{t('codexWindowHost')}</p>
          {error && <p className={s.error} role="alert">{error}</p>}
          {asking && (
            <p role="status">
              {t('codexWindowPending')}{' '}
              <Button disabled={!sessionId} onClick={() => host.session(sessionId, true)}>
                {t('codexWindowOpen')}
              </Button>
            </p>
          )}
          <CodexWindowObservation />
          <CodexP7Verify />
          <footer>
            <Button disabled={busy} onClick={() => void load()}>
              {t('refresh')}
            </Button>
            {active && (
              <Button disabled={busy} onClick={() => void revoke()}>
                {t('codexWindowRevoke')}
              </Button>
            )}
            <Button
              variant="default"
              disabled={busy || unavailable || !project || !sessionId || same}
              onClick={() => void authorize()}
            >
              {t('codexWindowAuthorize')}
            </Button>
          </footer>
        </Modal>
      )}
    </>
  )
}
