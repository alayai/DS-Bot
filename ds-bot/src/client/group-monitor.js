import { createElement as h, useEffect, useCallback, useMemo, useRef, useState } from 'react'
import { t } from './i18n.js'
import { imagePoint, freshFrame } from './computer-model.js'
import { importDesktopFiles, exportDesktopFile } from './computer-files.js'
import { ComputerScreen } from './computer-stream.js'

import { desktopKeyboard } from './computer-keyboard.js'
import { useEscape } from './overlay-hooks.js'
import { ChevronLeftIcon, MonitorIcon } from './icons.js'

const button = (text, click, disabled) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: click, disabled }, text)
function GroupFiles({ identity, call, onTransfer, onFailure }) {
  const [files, setFiles] = useState([]), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const job = useRef(null)
  useEffect(() => () => { job.current = null }, [])
  async function run(work) {
    if (job.current) return
    const token = job.current = {}
    const check = () => { if (job.current !== token) throw new Error('Transfer stopped. Check the destination before retrying.') }
    const request = args => { check(); return call('files', { ...identity, ...args }) }
    onTransfer(true); setBusy(true); setError('')
    try {
      await work(request, { check })
      const result = await request({ operation: 'list' })
      check(); setFiles(result.files)
    } catch (e) { if (job.current === token) { setError(e.message); onFailure(e) } }
    finally { if (job.current === token) { job.current = null; onTransfer(false); setBusy(false) } }
  }
  return h('details', { className: 'bt-group-files' }, h('summary', null, t('Transfer files')),
    h('p', { className: 'bt-muted' }, '/home/cua/DSBot'),
    button(t('List files'), () => run(async () => {}), busy),
    h('input', { type: 'file', multiple: true, disabled: busy, 'aria-label': t('Upload selected files'), onChange: event => {
      const selected = Array.from(event.target.files)
      event.target.value = ''
      if (selected.length) void run((request, options) => importDesktopFiles(request, selected, options))
    } }),
    ...files.map(file => h('p', { key: file.name }, file.name, ' ', button(t('Download'), () => run(async (request, options) => {
      const blob = await exportDesktopFile(request, file.name, options)
      options.check()
      const url = URL.createObjectURL(blob), link = document.createElement('a')
      link.href = url; link.download = file.name; link.click()
      setTimeout(() => URL.revokeObjectURL(url), 30_000)
    }), busy))), error ? h('p', { role: 'alert' }, error) : null)
}

function MonitorSession({ roomId, record, ticket, call, busy, refresh, forget }) {
  const identity = useMemo(() => ({ roomId, resourceId: record.id, expectedGeneration: record.generation,
    ...(ticket ? { controlToken: ticket } : {}) }), [roomId, record.id, record.generation, ticket])
  const [snapshot, setSnapshot] = useState(false), [attempt, setAttempt] = useState(0)
  const [frame, setFrame] = useState(null), [presented, setPresented] = useState(null)
  const [capturing, setCapturing] = useState(false)
  const [controls, setControls] = useState(null), [notice, setNotice] = useState('')
  const [key, setKey] = useState('Enter'), [text, setText] = useState('')
  const work = useRef({ mounted: true, reading: false, writing: false, transfer: false })
  const latestFailure = useRef(null)
  latestFailure.current = error => {
    if (!work.current.mounted) return
    setFrame(null); setNotice(error.message)
    if (error.code === 'bot/computer-stale-control') forget()
  }
  const capture = useCallback(async () => {
    const job = work.current
    if (!job.mounted || job.reading || job.writing || job.transfer || document.hidden) return
    job.reading = true; setCapturing(true)
    try {
      const shot = await call('preview', ticket ? identity : { ...identity, passive: true })
      if (job.mounted && !document.hidden) setFrame({ ...shot, receivedAt: Date.now() })
    } catch (err) { latestFailure.current(err) }
    finally { job.reading = false; if (job.mounted) setCapturing(false) }
  }, [call, identity, ticket])
  useEffect(() => {
    work.current.mounted = true
    return () => { work.current.mounted = false }
  }, [])
  useEffect(() => {
    if (!snapshot) return
    void capture()
    const tick = setInterval(capture, 2000)
    const visibility = () => { setFrame(null); if (!document.hidden) void capture() }
    document.addEventListener('visibilitychange', visibility)
    return () => { clearInterval(tick); document.removeEventListener('visibilitychange', visibility) }
  }, [capture, snapshot])
  const inputReady = Boolean(ticket && !busy && !document.hidden && (snapshot
    ? !capturing && freshFrame(frame) && presented === frame.data : controls))
  async function input(action) {
    const job = work.current
    if (!inputReady || job.writing || job.transfer || document.hidden) return
    if (!snapshot) {
      if (action.type === 'text') controls.text(action.text)
      else controls.key(action.key)
      return
    }
    if (!freshFrame(frame) || job.reading) return
    job.writing = true
    setFrame(null); setNotice('')
    try {
      const receipt = await call('input', { ...identity, actions: [action], frameId: frame.frameId, requestId: crypto.randomUUID() })
      if (job.mounted && receipt.outcome !== 'completed') setNotice(t(receipt.outcome === 'rejected'
        ? 'Input was refused. Review the desktop.' : 'Input was sent, but its effect is unconfirmed. Review the desktop before doing it again.'))
    } catch (err) { latestFailure.current(err) }
    finally { job.writing = false; await capture() }
  }
  function pointer(event, type) {
    if (!snapshot || !inputReady) return
    event.preventDefault()
    const point = imagePoint(frame, event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY)
    if (point) void input({ type, ...point, ...(type === 'click' ? { button: event.type === 'contextmenu' ? 'right' : 'left' } : { deltaY: event.deltaY > 0 ? 3 : -3 }) })
  }
  function toggleMode() {
    setFrame(null); setPresented(null); setControls(null); setNotice(''); setSnapshot(!snapshot)
  }
  return h('div', { className: 'bt-group-session' },
    h('div', { className: 'bt-computer-screen', 'data-control': inputReady || undefined },
      h(ComputerScreen, { key: attempt, live: !snapshot, botId: record.id, generation: record.generation, channelOptions: identity,
        controlToken: snapshot ? undefined : ticket, frame, onPresented: setPresented, onControls: setControls,
        onPointer: pointer, onFallback: () => setSnapshot(true),
        onLost: detail => { if (ticket && detail?.code === 'control' && work.current.mounted) forget() } })),
    h('div', { className: 'bt-computer-row' },
      button(t('Refresh'), () => { void refresh(); if (snapshot) void capture(); else setAttempt(n => n + 1) }, busy),
      ticket || snapshot ? button(t(!ticket ? 'Retry live stream' : snapshot ? 'Use live control' : 'Use snapshot control'), toggleMode, busy) : null),
    snapshot && !ticket ? h('p', { className: 'bt-muted' }, t('Live desktop streaming is unavailable. Showing PNG snapshots instead.')) : null,
    desktopKeyboard({ key, setKey, text, setText, input, inputReady, button: (label, click, disabled) => button(t(label), click, disabled) }),
    notice ? h('p', { role: 'status' }, notice) : null,
    ticket ? h(GroupFiles, { identity, call, onFailure: err => latestFailure.current(err),
      onTransfer: value => { work.current.transfer = value; setFrame(null); if (!value && snapshot) void capture() } })
      : h('span', { className: 'bt-group-files bt-muted' }, t('Transfer files')))
}

export function GroupMonitor({ room, record, phase, ticket, change, lifecycle, recovery, refresh, call, busy, error, back, forget }) {
  const surface = useRef(null)
  const [full, setFull] = useState(false), [problem, setProblem] = useState('')
  const ready = record.phase === 'ready' && record.status !== 'stopping'
  useEffect(() => {
    const sync = () => setFull(document.fullscreenElement === surface.current)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])
  async function toggleFull() {
    try {
      if (document.fullscreenElement === surface.current) await document.exitFullscreen()
      else await surface.current.requestFullscreen()
    } catch (err) { setProblem(err.message) }
  }
  useEscape(() => { if (full) void toggleFull(); else back() }, true, { priority: 1 })
  return h('section', { ref: surface, className: 'bt-computer bt-group-monitor', 'aria-label': t('Live desktop') },
    h('div', { className: 'bt-group-header' },
      h('button', { type: 'button', className: 'bt-group-back', onClick: back }, h(ChevronLeftIcon), t('Group resources')),
      button(t(full ? 'Exit full screen' : 'Full screen'), toggleFull)),
    h('div', { className: 'bt-group-header' }, h('span', { className: 'bt-group-icon' }, h(MonitorIcon)),
      h('div', { className: 'bt-group-title' }, h('span', { className: 'bt-muted' }, room.name), h('h3', null, record.name)),
      h('span', { className: 'bt-group-phase', 'data-ready': ready || undefined }, phase)),
    h('div', { className: 'bt-computer-row' },
      button(t(ticket ? 'Release control' : 'Take control'), () => ticket
        ? change('release', record, { controlToken: ticket }) : change('takeover', record), busy || !ready),
      lifecycle, recovery),
    ready ? h('p', { className: 'bt-muted', role: 'status' }, t(ticket
      ? 'You control this desktop. Closing the panel keeps the Bot paused.'
      : record.controller === 'human' ? 'Bot paused. Take control here, or stop the desktop to recover.'
        : 'Read-only preview. Take control to send input or transfer files.')) : null,
    error || problem || record.problem ? h('p', { className: 'bt-error', role: 'alert' }, error || problem || record.problem) : null,
    ready ? h(MonitorSession, { key: record.generation + ':' + (ticket ?? ''), roomId: room.id, record, ticket, call, busy, refresh, forget }) : null)
}
