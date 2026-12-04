import { createElement as h, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { GroupMonitor } from './group-monitor.js'
import { MonitorIcon } from './icons.js'

const button = (text, click, disabled) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: click, disabled }, text)
const field = (label, props) => h('label', { className: 'bt-computer-row' }, label, h('input', props))
const statusText = {
  ready: 'Running', starting: 'Starting', stopped: 'Stopped', unknown: 'Status unknown',
  stopping: 'Stopping desktop', maintenance: 'Stopped for maintenance', protected: 'Low disk space',
  waiting: 'Waiting for capacity', deleting: 'Deleting desktop', 'cleanup-pending': 'Group desktops awaiting cleanup',
  recovery: 'Needs recovery',
}
const ticketFor = (record, tickets) => record.controller === 'human' && !record.humanExpired
  && tickets[record.id]?.generation === record.generation ? tickets[record.id].token : undefined
const empty = () => ({ name: '', description: '', retention: 'normal', policy: { cpu: 2, memoryMiB: 4096, network: 'open', domains: [] } })

function DesktopEditor({ record, disabled, savingBlocked, images, persistentSupported, save, cancel }) {
  const [draft, set] = useState(() => record ? { ...record } : empty())
  const [requestId] = useState(() => crypto.randomUUID())
  const change = patch => set({ ...draft, ...patch })
  const policy = patch => change({ policy: { ...draft.policy, ...patch } })
  return h('form', { className: 'bt-group-editor', onSubmit: e => { e.preventDefault(); if (!disabled && !savingBlocked) save({ ...draft, policy: { ...draft.policy, domains: draft.policy.domains.filter(Boolean) }, requestId }) } },
    field(t('Name'), { required: true, maxLength: 80, value: draft.name, onChange: e => change({ name: e.target.value }) }),
    field(t('Description'), { maxLength: 500, value: draft.description, onChange: e => change({ description: e.target.value }) }),
    h('fieldset', { disabled: disabled || Boolean(record && record.phase !== 'stopped') },
      field(t('CPU cores'), { type: 'number', min: 1, max: 32, value: draft.policy.cpu, onChange: e => policy({ cpu: Number(e.target.value) }) }),
      field(t('Memory (MiB)'), { type: 'number', min: 512, max: 65536, step: 256, value: draft.policy.memoryMiB, onChange: e => policy({ memoryMiB: Number(e.target.value) }) }),
      h('label', null, t('Network access'), h('select', { value: draft.policy.network, onChange: e => policy({ network: e.target.value }) },
        ...[['open', 'Open internet'], ['offline', 'Offline'], ['restricted', 'Allowed domains only']].map(([value, label]) => h('option', { key: value, value }, t(label))))),
      draft.policy.network === 'restricted' ? field(t('Allowed domains (one per line)'), { value: draft.policy.domains.join(' '), onChange: e => policy({ domains: e.target.value.toLowerCase().split(/[,\s]+/) }) }) : null,
      !record && images.length ? h('label', null, t('Desktop image'), h('select', { value: draft.image ?? images[0], onChange: e => change({ image: e.target.value }) },
        ...images.map(id => h('option', { key: id, value: id }, id.slice(0, 19))))) : null),
    field(t('Persistent desktop'), { type: 'checkbox', disabled: disabled || persistentSupported === false, checked: draft.retention === 'persistent', onChange: e => change({ retention: e.target.checked ? 'persistent' : 'normal' }) }),
    persistentSupported === false ? h('p', { className: 'bt-muted' }, t('Persistent group desktops require a supported Docker runtime.')) : null,
    draft.retention === 'persistent' ? h('p', { className: 'bt-muted' }, t('Keeps running without tasks and uses one desktop slot. Deleting the desktop or group removes its files.')) : null,
    h('button', { type: 'submit', className: 'bt-soft', disabled: disabled || savingBlocked }, t('Save')), button(t('Cancel'), cancel, disabled))
}

export function GroupResources({ room, actions, readOnly }) {
  const [state, setState] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState(null), [view, setView] = useState(null), [tickets, setTickets] = useState({})
  const serial = useRef(0), locked = useRef(false), polling = useRef(false)
  const call = actions.computerCall
  const refresh = async () => {
    if (locked.current || polling.current) return
    polling.current = true
    const id = serial.current
    try {
      const next = await call('group-list', { roomId: room.id })
      if (serial.current !== id) return
      setState(next)
      setTickets(previous => {
        const current = {}
        for (const r of next.resources) {
          if (ticketFor(r, previous)) current[r.id] = previous[r.id]
        }
        return current
      })
    }
    catch (e) { if (serial.current === id) setError(e.message) }
    finally { polling.current = false }
  }
  useEffect(() => {
    let disposed = false, timer
    const poll = async () => {
      await refresh()
      if (!disposed) timer = setTimeout(poll, 5000)
    }
    void poll()
    return () => { disposed = true; clearTimeout(timer); serial.current++ }
  }, [room.id, call])
  const change = async (action, record, args = {}) => {
    if (locked.current) return
    locked.current = true; serial.current++; setBusy(true); setError('')
    try {
      const next = await call('group-change', { ...args, roomId: room.id, action, resourceId: record?.id, expectedGeneration: record?.generation })
      setState(next); setEdit(null)
      if (record) setTickets(previous => {
        const updated = { ...previous }
        if (action === 'takeover') updated[record.id] = { generation: record.generation, token: next.controlToken }
        else delete updated[record.id]
        return updated
      })
    } catch (e) {
      setError(e.message)
      if (e.code === 'bot/computer-conflict') setEdit(null)
      if (action === 'release' && e.code === 'bot/computer-stale-control') setTickets(previous => {
        const updated = { ...previous }; delete updated[record.id]; return updated
      })
    }
    finally { locked.current = false; setBusy(false); void refresh() }
  }
  const disabled = busy || readOnly || state?.offline
  const recover = async r => {
    const impact = state.recovery.impact
    if (locked.current || !impact) return
    const message = [t('Recover the desktop service for this entire host? All desktop control tickets will be revoked.'),
      t('Desktops to stop:') + ' ' + (impact.stop.join(', ') || '—'),
      t('Persistent desktops to keep running:') + ' ' + (impact.keep.join(', ') || '—')].join('\n')
    if (!globalThis.confirm(message)) return
    locked.current = true; serial.current++; setBusy(true); setError('')
    try { await call('reconnect', { roomId: room.id, resourceId: r.id, expectedGeneration: r.generation, expectedRecovery: state.recovery.version, expectedImpact: impact.version }); setTickets({}) }
    catch (e) { setError(e.message) } finally { locked.current = false; setBusy(false); void refresh() }
  }
  const selected = state?.resources.find(r => r.id === view)
  const phaseLabel = r => t(statusText[r.status ?? r.phase] ?? 'Status unknown')
  const lifecycle = r => r.phase === 'stopped'
    ? button(t('Start'), () => change('start', r), disabled || r.status === 'stopping')
    : button(t('Stop'), () => change('stop', r), disabled || r.phase === 'deleting' || r.status === 'stopping')
  const canRecover = state?.recovery?.supported && (state.recovery.disconnected || state.recovery.status === 'failed')
  const recovery = r => canRecover ? button(t('Recover desktop service'), () => recover(r), disabled || r.phase === 'deleting') : null
  const forgetTicket = r => setTickets(previous => {
    if (previous[r.id]?.token !== ticketFor(r, tickets)) return previous
    const updated = { ...previous }; delete updated[r.id]; return updated
  })
  if (selected && !readOnly && !state.offline) return h(GroupMonitor, {
    key: selected.id, room, record: selected, phase: phaseLabel(selected), ticket: ticketFor(selected, tickets),
    change, lifecycle: lifecycle(selected), recovery: recovery(selected), refresh, call, busy, error,
    back: () => setView(null), forget: () => forgetTicket(selected),
  })
  return h('section', { className: 'bt-group-resources', 'aria-label': t('Group resources') },
    h('header', { className: 'bt-group-header' },
      h('div', null, h('h3', null, t('Group resources')),
        state?.limits ? h('p', { className: 'bt-muted' }, t('Running desktops') + ': ' + (state.running ?? '—') + ' / ' + state.limits.maxRunning) : null),
      button(t('Add group desktop'), () => setEdit('new'), disabled || !state || Boolean(state.creationBlocked))),
    error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null,
    state?.offline ? h('p', null, t('Prepare the private desktop runtime first.'), room.members?.[0] && actions.openComputer ? button(t('Private desktop'), () => actions.openComputer(room.members[0])) : null) : null,
    state && !state.resources.length ? h('p', null, t('This group has no desktops yet.')) : null,
    state?.creationBlocked ? h('p', { role: 'status' }, state.creationBlocked === 'upgrade'
      ? t('Update the Computer runtime to add group desktops.') : t('Connect the desktop runtime to add group desktops.')) : null,
    edit === 'new' ? h(DesktopEditor, { key: 'new', disabled, savingBlocked: Boolean(state.creationBlocked), persistentSupported: state.persistentSupported, images: state?.images ?? [], cancel: () => setEdit(null), save: args => change('create', null, args) }) : null,
    ...(state?.resources ?? []).map(r => h('article', { key: r.id, className: 'bt-group-card', 'aria-label': r.name },
      h('div', { className: 'bt-group-header' },
        h('span', { className: 'bt-group-icon' }, h(MonitorIcon)),
        h('div', { className: 'bt-group-title' }, h('strong', null, r.name),
          h('p', { className: 'bt-muted' }, [r.retention === 'persistent' ? t('Persistent desktop') : t('Normal'),
            r.lastActive ? t('Last active') + ' ' + new Date(r.lastActive).toLocaleTimeString() : null].filter(Boolean).join(' · '))),
        h('span', { className: 'bt-group-phase', 'data-ready': r.phase === 'ready' || undefined }, phaseLabel(r))),
      r.description ? h('p', null, r.description) : null,
      r.controller ? h('p', { className: 'bt-muted' }, r.controller === 'human' ? t(ticketFor(r, tickets) ? 'You have the computer' : 'Bot paused. Take control here, or stop the desktop to recover.') : r.controller) : null,
      r.tasks?.length ? h('p', null, t('Tasks') + ': ' + r.tasks.join(', ')) : null,
      r.problem ? h('p', { role: 'status' }, r.problem) : null,
      h('div', { className: 'bt-computer-row' },
        button(t('Live desktop'), () => { setEdit(null); setView(r.id) }, readOnly || state.offline || r.phase === 'deleting'),
        lifecycle(r), recovery(r),
        r.status === 'cleanup-pending' && !readOnly && !state.offline ? button(t('Retry'), () => change('delete', r, { confirm: r.id }), busy) : null,
        button(t('Edit'), () => setEdit(r), disabled || r.phase === 'deleting'),
        button(t('Delete'), () => { if (globalThis.confirm(t('Delete this desktop and its files?') + '\n' + [room.name + ' / ' + r.name, r.controller, ...(r.tasks ?? [])].filter(Boolean).join(' · '))) void change('delete', r, { confirm: r.id }) }, disabled || r.phase === 'deleting')),
      edit?.id === r.id ? h(DesktopEditor, { key: r.id, record: edit, persistentSupported: state.persistentSupported, images: [], disabled, cancel: () => setEdit(null), save: args => change('update', edit, args) }) : null)),
    state && !state.offline ? h('p', { className: 'bt-muted' }, t('Keep persistent files in /home/cua.')) : null)
}
