// The settings dialog: one page of rows in three groups, Receiving, General and Updates. A row has its icon, its name with
// an optional grey line under it, and its control at the right edge. The dialog's ground is the app's grey and each box is
// white on it. Every setting takes effect as soon as it is changed, so there is no Save.
//
// Geometry is here; what a state changes (hover, focus, on and off) is in theme.css, because an inline value would beat
// the class's.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { eventToAccelerator, acceleratorRejectReason } from '@shared/accelerator'
import { OFFLINE_KEEP_PRESETS } from '@shared/offline-keep'
import { updateAction, updateLineText } from '@shared/update'
import type { AutoAcceptSettings, LangPref, ReceiveDirInfo, UpdatesView } from '@shared/ipc'
import type { TKey } from '@shared/i18n/dict'
import { limitBytes, limitText } from './auto-accept-limit'
import { useI18n } from './i18n'
import {
  CameraIcon,
  ChevronsUpDownIcon,
  ClockIcon,
  DownloadIcon,
  FolderOpenIcon,
  GlobeIcon,
  InfoIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  XIcon
} from './icons'

/** The dimmed ground under a dialog. Above the full-size picture and its menu (2000, 2001): the application menu can open Settings over them */
export const modalMask: CSSProperties = { position: 'fixed', inset: 0, zIndex: 2002, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(2px)' }

export function SettingsDialog(props: {
  autoAccept: AutoAcceptSettings
  updates: UpdatesView | null
  /** A change asks for the Updates group to be scrolled into view; 0: Settings was opened as usual */
  updatesRequest: number
  /** Another dialog lies over this one, so Esc is not for this one */
  covered: boolean
  onSetAutoAccept: (s: Partial<AutoAcceptSettings>) => void
  onSetAutoCheck: (on: boolean) => void
  onInstallUpdate: () => void
  onClose: () => void
}): JSX.Element {
  const { t } = useI18n()
  const [recvDir, setRecvDir] = useState<ReceiveDirInfo | null>(null)
  useEffect(() => {
    void window.transfer.getReceiveDir().then(setRecvDir)
  }, [])

  const { covered, onClose } = props
  useEffect(() => {
    if (covered) return
    // On the document and stopped there: a full-size picture under Settings listens on the window and stays open
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [covered, onClose])

  // The Updates group is the last one, so the end of the rows shows it. Again once the receive folder is known: its
  // notice makes the rows above taller.
  const rowsRef = useRef<HTMLDivElement | null>(null)
  const rowsComplete = recvDir !== null && props.updates !== null
  useLayoutEffect(() => {
    const rows = rowsRef.current
    if (props.updatesRequest > 0 && rows) rows.scrollTop = rows.scrollHeight
  }, [props.updatesRequest, rowsComplete])

  return (
    <div style={modalMask} data-testid="settings-mask" onClick={onClose}>
      <div
        role="dialog"
        aria-modal
        aria-labelledby="settings-title"
        className="tf-set"
        style={S.dialog}
        data-testid="settings"
        onClick={(e) => e.stopPropagation()}
      >
        <div style={S.head}>
          <h3 id="settings-title" style={S.title}>
            {t('settings.title')}
          </h3>
          <button
            className="tf-icon-btn"
            style={{ ...S.iconBtn, marginRight: -6 }}
            data-testid="btn-close-settings"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <XIcon size={17} />
          </button>
        </div>
        <div ref={rowsRef} style={S.rows} data-testid="settings-rows">
          <ReceivingGroup
            autoAccept={props.autoAccept}
            onSetAutoAccept={props.onSetAutoAccept}
            recvDir={recvDir}
            onRecvDir={setRecvDir}
          />
          <GeneralGroup />
          {props.updates && (
            <UpdatesGroup
              updates={props.updates}
              onSetAutoCheck={props.onSetAutoCheck}
              onInstall={props.onInstallUpdate}
            />
          )}
        </div>
      </div>
    </div>
  )
}

// ── The parts of a page ───────────────────────────────────────────────────

/** `below`: what stands under the box and still belongs to it */
function Group(props: { title: string; testid?: string; below?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <section style={S.group} data-testid={props.testid}>
      <h4 style={S.groupTitle}>{props.title}</h4>
      <div style={S.box}>{props.children}</div>
      {props.below}
    </section>
  )
}

/** The colours of the icon tiles (--tile-* in theme.css) */
type TileColour = 'green' | 'blue' | 'violet' | 'amber' | 'indigo' | 'teal' | 'slate'

function Row(props: {
  /** Without one the row keeps the tile's space free: it only matters while the row above is on */
  tile?: { icon: JSX.Element; colour: TileColour }
  name: string
  hint?: ReactNode
  hintIsError?: boolean
  /** The hint comes and goes while the dialog is open and is read out when it does */
  hintIsStatus?: boolean
  /** The whole row works its control */
  label?: boolean
  /** Greyed out */
  off?: boolean
  children?: ReactNode
}): JSX.Element {
  const Tag = props.label ? 'label' : 'div'
  const dim = props.off ? S.dim : undefined
  return (
    <Tag className="tf-set-row" style={S.row}>
      {props.tile ? (
        <span aria-hidden className="tf-set-tile" style={{ ...S.tile, background: `var(--tile-${props.tile.colour})` }}>
          {props.tile.icon}
        </span>
      ) : (
        <span style={S.noTile} />
      )}
      {/* The line to the next row starts where the names start, so it belongs to this part and not to the row */}
      <div className="tf-set-row-main" style={S.rowMain}>
        <div style={{ ...S.rowText, ...dim }}>
          <div style={S.rowName}>{props.name}</div>
          {(props.hint || props.hintIsStatus) && (
            <div
              role={props.hintIsStatus ? 'status' : undefined}
              style={{ ...S.rowHint, marginTop: props.hint ? 1 : 0, color: props.hintIsError ? 'var(--danger)' : 'var(--ink-2)' }}
            >
              {props.hint}
            </div>
          )}
        </div>
        <div style={{ ...S.rowControl, ...dim }}>{props.children}</div>
      </div>
    </Tag>
  )
}

function Switch(props: { on: boolean; onChange: (on: boolean) => void }): JSX.Element {
  return (
    <input
      type="checkbox"
      role="switch"
      className="tf-switch"
      checked={props.on}
      onChange={(e) => props.onChange(e.target.checked)}
    />
  )
}

function Select(props: {
  label: string
  value: string | number
  disabled?: boolean
  onChange: (value: string) => void
  children: ReactNode
}): JSX.Element {
  return (
    <span style={S.selectBox}>
      <select
        className="tf-btn"
        aria-label={props.label}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value)}
        style={S.select}
      >
        {props.children}
      </select>
      <span style={S.selectMark}>
        <ChevronsUpDownIcon size={14} />
      </span>
    </span>
  )
}

// ── Receiving ─────────────────────────────────────────────────────────────

function ReceivingGroup(props: {
  autoAccept: AutoAcceptSettings
  onSetAutoAccept: (s: Partial<AutoAcceptSettings>) => void
  /** null until main has answered */
  recvDir: ReceiveDirInfo | null
  onRecvDir: (info: ReceiveDirInfo) => void
}): JSX.Element {
  const { t } = useI18n()
  const { autoAccept, onSetAutoAccept, recvDir, onRecvDir } = props
  /** The folder was changed while this dialog has been open: says that earlier files stay where they are */
  const [justMoved, setJustMoved] = useState(false)
  return (
    <Group
      title={t('settings.sectionReceive')}
      below={
        <>
          {recvDir?.notice && (
            <div style={S.notice} data-testid="receive-dir-notice">
              <span style={S.noticeIcon}>
                <TriangleAlertIcon size={14} />
              </span>
              <div style={S.noticeText}>
                <div style={S.noticeTitle}>{t('settings.receiveDir.noticeTitle')}</div>
                <div style={S.noticeBody}>{t('settings.receiveDir.noticeBody')}</div>
              </div>
              <button
                className="tf-link-btn tf-link-btn-warn"
                style={S.noticeAction}
                data-testid="btn-dismiss-receive-dir-notice"
                onClick={async () => onRecvDir(await window.transfer.dismissReceiveDirNotice())}
              >
                {t('settings.receiveDir.dismiss')}
              </button>
            </div>
          )}
          {justMoved && (
            <div style={S.note} data-testid="receive-dir-moved">
              {t('settings.receiveDir.movedNote')}
            </div>
          )}
        </>
      }
    >
      <Row
        label
        tile={{ icon: <DownloadIcon size={16} />, colour: 'green' }}
        name={t('settings.autoAcceptLabel')}
        hint={t('settings.autoAcceptHint')}
      >
        <Switch on={autoAccept.enabled} onChange={(enabled) => onSetAutoAccept({ enabled })} />
      </Row>
      <LimitRow
        enabled={autoAccept.enabled}
        maxBytes={autoAccept.maxBytes}
        onSet={(maxBytes) => onSetAutoAccept({ maxBytes })}
      />
      <Row
        tile={{ icon: <FolderOpenIcon size={16} />, colour: 'blue' }}
        name={t('settings.receiveDirLabel')}
        hint={
          // direction:rtl puts the ellipsis on the left, so a long path loses its start and keeps its last folder name.
          // The leading "/" is a neutral character, which the bidi algorithm would then move to the end, so the path is
          // a left-to-right run of its own inside <bdi>. Making the whole element left-to-right moves the ellipsis too.
          <span style={S.path} title={recvDir?.path ?? ''}>
            <bdi>{recvDir?.path ?? '…'}</bdi>
          </span>
        }
      >
        {/* Not there for the default folder, where it would do nothing */}
        {recvDir && !recvDir.isDefault && (
          <button
            className="tf-link-btn"
            data-testid="btn-reset-receive-dir"
            onClick={async () => {
              onRecvDir(await window.transfer.resetReceiveDir())
              setJustMoved(false)
            }}
          >
            {t('settings.receiveDir.reset')}
          </button>
        )}
        <button
          className="tf-btn"
          style={S.btn}
          data-testid="btn-change-receive-dir"
          onClick={async () => {
            // Whether it changed is main's to say: only main sees the choice before and after
            const { info, changed } = await window.transfer.pickReceiveDir()
            onRecvDir(info)
            setJustMoved(changed)
          }}
        >
          {t('settings.receiveDir.change')}
        </button>
        <button
          className="tf-icon-btn"
          style={S.iconBtn}
          data-testid="btn-open-receive-dir"
          title={t('settings.openFolderTitle')}
          aria-label={t('settings.openFolderTitle')}
          onClick={() => window.transfer.openReceiveDir()}
        >
          <FolderOpenIcon size={17} />
        </button>
      </Row>
    </Group>
  )
}

/**
 * The size limit takes effect when the field is left, on Enter, and when the dialog closes, not at each digit: 5 on the
 * way to 500 is no limit the user chose. A field left empty goes back to the limit in force.
 */
function LimitRow(props: { enabled: boolean; maxBytes: number; onSet: (maxBytes: number) => void }): JSX.Element {
  const { t } = useI18n()
  /** What has been typed and has not taken effect; null: the field shows the limit in force */
  const [draft, setDraft] = useState<string | null>(null)
  const commit = (): void => {
    if (draft === null) return
    const bytes = limitBytes(draft)
    if (bytes !== null && bytes !== props.maxBytes) props.onSet(bytes)
    setDraft(null)
  }
  const latest = useRef(commit)
  useLayoutEffect(() => {
    latest.current = commit
  })
  useEffect(() => () => latest.current(), []) // Esc closes the dialog without the field being left
  return (
    <Row label off={!props.enabled} name={t('settings.maxSizeLabel')}>
      <input
        type="number"
        min={0}
        className="tf-set-number"
        value={draft ?? limitText(props.maxBytes)}
        disabled={!props.enabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
        }}
        style={S.number}
      />
      MB
    </Row>
  )
}

// ── General ───────────────────────────────────────────────────────────────

function GeneralGroup(): JSX.Element {
  const { t, pref: langPref, setPref: setLangPref } = useI18n()
  const [offlineKeep, setOfflineKeep] = useState<number | null>(null)
  useEffect(() => {
    void window.transfer.getOfflineKeep().then(setOfflineKeep)
  }, [])
  return (
    <Group title={t('settings.sectionGeneral')}>
      <ShortcutRow />
      <Row
        tile={{ icon: <ClockIcon size={16} />, colour: 'amber' }}
        name={t('settings.offlineKeepLabel')}
        hint={t('settings.offlineKeepHint')}
      >
        <Select
          label={t('settings.offlineKeepLabel')}
          value={offlineKeep ?? ''}
          disabled={offlineKeep === null}
          onChange={(value) => {
            const minutes = Number(value)
            setOfflineKeep(minutes)
            void window.transfer.setOfflineKeep(minutes).then(setOfflineKeep)
          }}
        >
          {OFFLINE_KEEP_PRESETS.map((p) => (
            <option key={p.minutes} value={p.minutes}>
              {t(p.labelKey as TKey)}
            </option>
          ))}
        </Select>
      </Row>
      <Row
        tile={{ icon: <GlobeIcon size={16} />, colour: 'indigo' }}
        name={t('settings.languageLabel')}
        hint={langPref === 'system' ? t('settings.lang.systemHint') : undefined}
      >
        <Select
          label={t('settings.languageLabel')}
          value={langPref}
          onChange={(value) => setLangPref(value as LangPref)}
        >
          <option value="system">{t('settings.lang.system')}</option>
          <option value="zh">{t('settings.lang.zh')}</option>
          <option value="en">{t('settings.lang.en')}</option>
        </Select>
      </Row>
    </Group>
  )
}

/**
 * The screenshot shortcut: a click on the box waits for the next combination, and one that registers is in force at once.
 * Esc, or the box losing focus, ends the waiting without a change. Whatever there is to say stands under the row's name.
 *
 * When the system refused the saved combination at startup (another application holds it), the row says what a refused
 * change says from the moment Settings opens, until a combination that registers is set; a message of its own (how to
 * choose, a refused change) takes that one's place meanwhile (screenshot::REQ-001/AC-05).
 */
function ShortcutRow(): JSX.Element {
  const { t } = useI18n()
  const [accel, setAccel] = useState<string | null>(null) // the combination in force; null until main has answered
  const [waiting, setWaiting] = useState(false)
  const [message, setMessage] = useState<{ text: TKey; error?: boolean } | null>(null)
  const [conflict, setConflict] = useState(false) // the system refused the saved combination at startup

  useEffect(() => {
    void window.transfer.getShortcut().then((s) => {
      setAccel(s.accel)
      setConflict(s.conflict)
    })
  }, [])

  const stopWaiting = (): void => {
    setWaiting(false)
    setMessage(null)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (!waiting) return
    e.preventDefault()
    e.stopPropagation() // its Esc does not close the dialog
    if (e.key === 'Escape') return stopWaiting()
    const keys = { ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, key: e.key }
    const next = eventToAccelerator(keys)
    if (!next) {
      const reason = acceleratorRejectReason(keys)
      setMessage({
        text:
          reason === 'need-modifier'
            ? 'shortcut.hintNeedModifier'
            : reason === 'unsupported'
              ? 'shortcut.hintUnsupported'
              : 'shortcut.hintContinue'
      })
      return
    }
    setWaiting(false)
    setMessage({ text: 'shortcut.saving' })
    void window.transfer.setShortcut(next).then((r) => {
      if (r.ok) {
        setAccel(r.accel)
        setConflict(false)
        setMessage(null)
      } else {
        setMessage({ text: r.reason === 'conflict' ? 'shortcut.errConflict' : 'shortcut.errInvalid', error: true })
      }
    })
  }

  const shown = message ?? (conflict ? { text: 'shortcut.errConflict' as const, error: true } : null)
  return (
    <Row
      tile={{ icon: <CameraIcon size={16} />, colour: 'violet' }}
      name={t('shortcut.captureLabel')}
      hint={shown && t(shown.text)}
      hintIsError={shown?.error}
      hintIsStatus
    >
      <button
        className="tf-btn"
        style={{ ...S.btn, ...S.shortcut, ...(waiting ? S.shortcutWaiting : {}) }}
        onClick={() => {
          setWaiting(true)
          setMessage({ text: 'shortcut.waitingHint' })
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // Only while waiting: once a combination is caught, what became of it stays readable
          if (waiting) stopWaiting()
        }}
      >
        {waiting ? t('shortcut.waiting') : (accel ?? '…')}
      </button>
    </Row>
  )
}

// ── Updates ───────────────────────────────────────────────────────────────

/** app-update::REQ-003, app-update::REQ-004, app-update::REQ-006 */
function UpdatesGroup(props: {
  updates: UpdatesView
  onSetAutoCheck: (on: boolean) => void
  onInstall: () => void
}): JSX.Element {
  const { t } = useI18n()
  const { copy, version, autoCheck, state } = props.updates
  const { action, enabled } = updateAction(state.phase)
  const line = updateLineText(props.updates)
  const install = action === 'install'
  return (
    <Group title={t('settings.sectionUpdates')} testid="updates-section">
      {copy === 'self' && (
        <Row
          label
          tile={{ icon: <RefreshCwIcon size={16} />, colour: 'teal' }}
          name={t('settings.update.auto')}
          hint={t('settings.update.autoHint')}
        >
          <Switch on={autoCheck} onChange={props.onSetAutoCheck} />
        </Row>
      )}
      <Row
        tile={{ icon: <InfoIcon size={16} />, colour: 'slate' }}
        name={t('settings.update.currentVersion')}
        hint={
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>
            {version}
            {(copy !== 'self' || line) && ' · '}
            {copy === 'self' ? (
              <span role="status" style={{ color: line?.danger ? 'var(--danger)' : 'inherit' }}>
                {line && t(line.key, line.version === undefined ? undefined : { version: line.version })}
              </span>
            ) : (
              t(copy === 'store' ? 'settings.update.byStore' : 'settings.update.fromSource')
            )}
          </span>
        }
      >
        {copy === 'self' && (
          <button
            className="tf-btn"
            style={{ ...S.btn, ...(install ? S.btnAccent : {}), ...(enabled ? {} : S.btnOff) }}
            disabled={!enabled}
            onClick={() => (install ? props.onInstall() : void window.transfer.checkForUpdates())}
          >
            {t(install ? 'settings.update.installNow' : 'settings.update.checkNow')}
          </button>
        )}
      </Row>
    </Group>
  )
}

/** A control 28 high */
const control: CSSProperties = { height: 28, boxSizing: 'border-box', border: '1px solid var(--line-strong)', borderRadius: 8, background: 'var(--card)', color: 'var(--ink)', fontSize: 12.5, fontWeight: 500 }

const S = {
  // 560 leaves room on both sides in the main window at its narrowest (640). The title's line stays and the rows under it
  // scroll when the window is too short for them (app-update::REQ-003/AC-05).
  dialog: { width: 560, maxHeight: 'calc(100% - 12px)', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', background: 'var(--bg)', color: 'var(--ink)', border: '1px solid var(--line)', borderRadius: 16, boxShadow: 'var(--shadow-lg)' },
  head: { flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 22px 8px 24px' },
  title: { margin: 0, fontSize: 17, lineHeight: '28px', fontWeight: 680 },
  // The scrollbar's 9px come out of the right padding and are kept free without a scrollbar too, so the boxes keep one width
  rows: { minHeight: 0, overflowY: 'auto', scrollbarGutter: 'stable', display: 'flex', flexDirection: 'column', gap: 12, padding: '0 12px 14px 21px' },
  group: { flex: 'none' },
  groupTitle: { margin: '0 2px 7px', fontSize: 13, lineHeight: '18px', fontWeight: 650 },
  box: { background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, overflow: 'hidden' },
  row: { display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 14 },
  tile: { flex: 'none', width: 28, height: 28, borderRadius: 8, display: 'grid', placeItems: 'center' },
  noTile: { flex: 'none', width: 28 },
  rowMain: { flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 12, boxSizing: 'border-box', minHeight: 44, padding: '7px 14px 7px 0' },
  rowText: { flex: 1, minWidth: 0 },
  rowName: { fontSize: 13.5, lineHeight: '19px', fontWeight: 550 },
  rowHint: { fontSize: 12, lineHeight: '16px', textWrap: 'pretty' },
  rowControl: { flex: 'none', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--ink-2)' },
  dim: { opacity: 0.45 },
  number: { ...control, width: 72, padding: '0 6px', textAlign: 'center' },
  btn: { ...control, padding: '0 12px', whiteSpace: 'nowrap', cursor: 'pointer' },
  // The edge, because the soft fill alone fades into the box in the dark
  btnAccent: { border: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)', background: 'var(--accent-soft)', color: 'var(--accent)' },
  btnOff: { opacity: 0.5, cursor: 'default' },
  shortcut: { minWidth: 132, padding: '0 6px', fontWeight: 600, textAlign: 'center' },
  shortcutWaiting: { border: '1px solid var(--accent)', color: 'var(--accent)', fontWeight: 500 },
  selectBox: { position: 'relative', width: 132 },
  select: { ...control, width: '100%', padding: '0 26px 0 11px', appearance: 'none', cursor: 'pointer' },
  selectMark: { position: 'absolute', right: 9, top: 7, display: 'grid', pointerEvents: 'none' },
  // No background: .tf-icon-btn gives it (an inline one would beat its hover)
  iconBtn: { flex: 'none', width: 28, height: 28, padding: 0, border: 'none', borderRadius: 8, display: 'grid', placeItems: 'center', color: 'var(--ink-2)', cursor: 'pointer' },
  path: { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl', textAlign: 'left' },
  notice: { display: 'flex', gap: 8, marginTop: 8, padding: '9px 12px', borderRadius: 10, background: 'var(--warn-soft)', border: '1px solid var(--warn)', color: 'var(--warn)' },
  noticeIcon: { flex: 'none', display: 'grid', marginTop: 1, alignSelf: 'flex-start' },
  noticeText: { flex: 1, minWidth: 0 },
  noticeTitle: { fontSize: 12, fontWeight: 600 },
  noticeBody: { fontSize: 12, lineHeight: 1.45, marginTop: 2, color: 'var(--ink)' },
  noticeAction: { flex: 'none', alignSelf: 'flex-start' },
  note: { marginTop: 8, padding: '9px 12px', borderRadius: 10, fontSize: 12, lineHeight: 1.45, background: 'var(--accent-soft)', color: 'var(--ink-2)' }
} satisfies Record<string, CSSProperties>
