import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { desktopPolicy } from '../../../computer-runtime/broker/policy.mjs'
import { checkId, refused } from './contract.js'
import { createComputerStore } from './store.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const members = (state, id) => Object.values(state.computers).filter(r => r.ownerKind === 'room' && r.roomId === id)
const manifest = rows => digest(rows.map(r => [r.id, r.generation]).sort())
const conflict = () => refused('conflict', 'Group desktops changed. Refresh before continuing.')
function writable(rt) {
  if (rt.readOnly() !== undefined) throw refused('read-only', 'This host does not own the Bot team.')
}
export function desktopStore(rt) {
  return rt.desktopRegistry ?? createComputerStore(join(rt.home, 'computers', 'registry.json'), { writable: () => writable(rt) })
}
function upgrade(draft) {
  if (draft.version === 2) return
  Object.assign(draft, { version: 2, teamKey: randomUUID(), groupRequests: {}, closedRooms: [] })
}
// This journal must also be accessible when the provider is offline. Do not infer a deletion from a missing room.
const closing = new WeakMap()
export const pendingGroupClose = rt => closing.get(rt)
export function closeGroupDesktops(rt, roomId, confirmation) {
  const work = (closing.get(rt) ?? Promise.resolve()).then(() => journalClose(rt, roomId, confirmation))
  const settled = work.catch(() => {})
  closing.set(rt, settled)
  void settled.then(() => { if (closing.get(rt) === settled) closing.delete(rt) })
  return work
}
async function journalClose(rt, roomId, confirmation) {
  if (!rt.home) return
  const store = desktopStore(rt)
  await store.flush()
  if (!members(await store.load(), roomId).length) return
  await store.update(draft => {
    const rows = members(draft, roomId)
    if (rows.length && !draft.closedRooms?.includes(roomId) && confirmation !== manifest(rows)) throw refused('confirmation', 'Confirm the group desktops to delete in Group resources.')
    upgrade(draft)
    if (!draft.closedRooms.includes(roomId)) draft.closedRooms.push(roomId)
    for (const r of rows) { r.deleting = true; r.desiredState = 'stopped' }
  })
  rt.computer?.groups?.blockRoom(roomId)
}

export function groupResources(rt, { store, provider, ready, limits, barrier, block, reserveRuntime, administration, controls, humanExpired, held, touched, now, recoveryView, manageRecord }) {
  const problems = new Map()
  let sweeping = false
  function room(id) {
    checkId(id)
    if (!rt.roomOf(id) || rt.closingDesktopRooms?.has(id)) throw refused('owner-denied', 'This group no longer accepts desktop operations.')
  }
  function get(state, roomId, id) {
    room(roomId)
    const r = state.computers[checkId(id)]
    if (!r || r.ownerKind !== 'room' || r.roomId !== roomId || r.deleting || state.closedRooms?.includes(roomId)) throw refused('owner-denied', 'This desktop is not available in this group.')
    return r
  }
  async function engine() {
    if (!provider.groupEngine || !provider.destroyGroup) throw refused('unsupported', 'Update the Computer runtime to use group desktops.')
    return provider.groupEngine()
  }
  function status(r, phase, error, inspecting) {
    if (r.deleting) return error || !inspecting ? 'cleanup-pending' : 'deleting'
    if (r.stopPending) return 'stopping'
    if (phase === 'unknown') return 'unknown'
    if (r.diskProtection && phase === 'stopped') return 'protected'
    if (error?.code === 'bot/computer-resource-limit' && phase === 'stopped') return 'waiting'
    if (error || phase === 'error') return 'recovery'
    if (phase === 'stopped' && r.stopReason === 'maintenance') return 'maintenance'
    if (phase === 'stopped' && r.desiredState === 'running' && r.retention === 'persistent') return 'starting'
    return phase
  }
  async function list(roomId, inspect = true, showCapacity = false) {
    room(roomId)
    // A read-only host must read the writer's durable state, not a cached snapshot.
    const readOnly = rt.readOnly() !== undefined
    if (!readOnly && inspect) await ready(true)
    const state = readOnly ? await createComputerStore(store.path, { writable: () => writable(rt) }).load() : await store.load()
    const rows = members(state, roomId)
    const observed = new Map()
    const resources = await Promise.all(rows.map(async r => {
      let phase = 'unknown'
      let problem = problems.get(r.id)?.message
      if (inspect && !readOnly && !r.deleting) {
        try { phase = (await provider.inspect(r)).phase; observed.set(r.id, phase) } catch (e) { problem = e.message }
      }
      return { id: r.id, name: r.name, description: r.description, policy: r.policy, retention: r.retention,
        status: status(r, phase, problems.get(r.id), inspect && !readOnly), waiting: problems.get(r.id)?.code === 'bot/computer-resource-limit' && r.desiredState === 'running', protected: Boolean(r.diskProtection),
        tasks: linkedTasks(r).map(task => task.title), lastActive: touched.get(r.id), desiredState: r.desiredState, phase: r.deleting ? 'deleting' : phase, generation: r.generation,
        controller: readOnly ? null : controls.get(r.id) === 'human' ? 'human' : (held.has(r.id) ? rt.selfOf(held.get(r.id).sessionId) : null),
        humanExpired: !readOnly && humanExpired(r.id),
        problem: r.diskProtection ? 'Low disk space. Free space and start manually.' : problem }
    }))
    let creationBlocked = null
    let running = null
    if (showCapacity && !readOnly) {
      try { await engine() } catch (error) {
        creationBlocked = error.code === 'bot/computer-unsupported' ? 'upgrade' : 'unavailable'
      }
      try {
        let count = 0
        for (const r of Object.values(state.computers)) {
          const phase = observed.get(r.id) ?? (await provider.inspect(r)).phase
          if (!['stopped', 'ready', 'starting'].includes(phase)) throw new Error()
          if (phase !== 'stopped') count++
        }
        running = count
      } catch { /* An unreachable engine cannot give an accurate count. */ }
    }
    return { running, creationBlocked, persistentSupported: provider.persistentGroups !== false, resources, recovery: recoveryView(showCapacity && !readOnly ? state : null), confirmation: manifest(rows), limits: { ...limits(), ...state.limits }, images: provider.images ?? [] }
  }
  async function start(r) {
    const state = await store.load()
    r = get(state, r.roomId, r.id)
    if (r.desiredState !== 'running' || r.diskProtection) return
    let info = await provider.inspect(r)
    if ((r.homeEstablished || r.startPending) && info.homeExists === false) throw refused('recovery-required', 'The original desktop home is missing.')
    if (info.phase === 'error' && info.inputRecoveryRequired && r.homeEstablished && r.retention === 'persistent') {
      // A failed input release can leave the live container fenced. Revoke its
      // tickets and verify the same desktop before resuming the preview.
      await barrier(r)
      info = await provider.inspect(r)
      if (info.phase !== 'ready') throw refused('unavailable', 'The engine has not confirmed desktop readiness.')
      controls.set(r.id, r.humanPaused ? 'human' : 'none')
    }
    if (info.phase === 'stopped') {
      await barrier(r)
      await reserveRuntime(r, async () => {
        const current = get(await store.load(), r.roomId, r.id)
        writable(rt)
        if (current.generation !== r.generation || current.desiredState !== 'running') throw conflict()
        const first = !current.homeEstablished && !current.startPending
        if (first) {
          await store.update(d => { get(d, r.roomId, r.id).startPending = true })
        }
        try { await provider.start(current) } catch (error) {
          if (first && info.homeExists === false && error.code === 'bot/computer-start-preflight') {
            await store.update(d => { delete d.computers[r.id].startPending })
          }
          throw error
        }
      })
      controls.set(r.id, r.humanPaused ? 'human' : 'none')
      touched.set(r.id, now())
    } else if (info.phase === 'ready' && controls.get(r.id) === 'blocked') {
      await barrier(r)
      controls.set(r.id, r.humanPaused ? 'human' : 'none')
    } else if (info.phase !== 'ready') throw refused('unavailable', 'The engine has not confirmed desktop readiness.')
    if (!r.homeEstablished || r.startPending) await store.update(d => {
      const current = d.computers[r.id]
      current.homeEstablished = true
      delete current.startPending
    })
    problems.delete(r.id)
  }
  function linkedTasks(r) {
    return [...(rt.taskOwners?.values() ?? [])].filter(owner => owner.roomId === r.roomId)
      .flatMap(owner => (rt.botOf(owner.botId)?.tasks ?? []).filter(task => task.id === owner.taskId && task.resourceId === r.id)
        .map(task => ({ botId: owner.botId, id: task.id, title: task.title })))
  }
  async function collect(r) {
    for (const task of linkedTasks(r)) await rt.stopTask(task.botId, task.id, 'The assigned group desktop was deleted.')
    await barrier(r)
    writable(rt)
    if (!(await provider.destroyGroup(r))?.removed) throw refused('recovery-required', 'Desktop cleanup has not been confirmed.')
    await store.update(d => {
      if (!d.computers[r.id]?.deleting) throw conflict()
      for (const [id, op] of Object.entries(d.operations)) if (op.computerId === r.id) delete d.operations[id]
      delete d.computers[r.id]
    })
    problems.delete(r.id); controls.delete(r.id); touched.delete(r.id)
  }
  async function reconcile() {
    if (sweeping || rt.readOnly() !== undefined) return
    sweeping = true
    try {
      const snapshot = await store.load()
      if (snapshot.version !== 2) return
      await ready()
      for (const item of Object.values(snapshot.computers).filter(r => r.ownerKind === 'room')) {
        try {
          await administration(item.id, async () => {
            const r = (await store.load()).computers[item.id]
            if (!r) return
            if (r.deleting) return collect(r)
            if (r.stopPending) return stop(r)
            if (r.retention === 'persistent' && r.desiredState === 'running') await start(r)
          })
        } catch (e) { problems.set(item.id, e) }
      }
    } finally { sweeping = false }
  }
  async function remove(args) {
    const { roomId, resourceId: id, expectedGeneration } = args
    checkId(id)
    writable(rt)
    room(roomId)
    if (args.confirm !== id) throw refused('confirmation', 'Confirm the desktop to delete.')
    await administration(id, async () => {
      const state = await store.load()
      const key = digest(['delete', roomId, id, expectedGeneration])
      if (state.groupRequests?.[key]?.id === id && !state.computers[id]) return
      const previous = state.computers[id]
      if (!previous?.deleting) {
        await store.update(d => {
          const r = get(d, roomId, id)
          if (r.generation !== expectedGeneration) throw conflict()
          r.deleting = true
          r.desiredState = 'stopped'
          d.groupRequests[key] = { id, deleted: true }
        })
      } else if (previous.roomId !== roomId || previous.generation !== expectedGeneration) throw conflict()
      const r = (await store.load()).computers[id]
      block(r)
      try { await ready(); await collect(r) } catch (e) { problems.set(id, e) }
    })
    return list(roomId, true, true)
  }
  async function stop(r) {
    await barrier(r)
    await provider.stop(r)
    await store.update(d => {
      const current = d.computers[r.id]
      if (current.stopPending) current.generation++
      delete current.stopPending
      current.humanPaused = false
    })
    problems.delete(r.id)
    controls.set(r.id, 'none')
  }
  async function command(action, args) {
    const { roomId, resourceId } = args
    if (action === 'list') return list(roomId, true, true)
    if (action === 'delete') return remove(args)
    await ready()
    room(roomId)
    if (action === 'create') {
      const engineKey = await engine()
      const policy = desktopPolicy(args.policy)
      if (policy.network === 'restricted' && provider.restrictedNetwork === false) throw refused('unsupported', 'Restricted networking is unavailable.')
      const image = args.image || provider.image
      if (image && !(provider.images ?? [provider.image]).includes(image)) throw refused('invalid', 'Unknown prepared image.')
      const fields = details(args)
      const request = digest([roomId, checkId(args.requestId)])
      const signature = digest([fields, policy, image])
      const record = await store.update(d => {
        room(roomId)
        upgrade(d)
        if (d.closedRooms.includes(roomId)) throw conflict()
        const receipt = d.groupRequests[request]
        if (receipt) {
          if (receipt.signature !== signature || !d.computers[receipt.id] || d.computers[receipt.id].deleting) throw conflict()
          return d.computers[receipt.id]
        }
        if (members(d, roomId).some(r => r.name.toLowerCase() === fields.name.toLowerCase())) throw refused('conflict', 'A desktop with that name already exists.')
        const id = 'cmp_' + randomUUID()
        d.groupRequests[request] = { id, signature }
        return d.computers[id] = { id, roomId, ownerKind: 'room', teamKey: d.teamKey, engineKey, policy, ...fields,
          grant: 'operate', approvalMode: 'required', executionPolicy: 'assisted', generation: 1, archived: false,
          runtimeImage: image, homeQuotaBytes: limits().newHomeQuotaBytes || undefined, desiredState: fields.retention === 'persistent' ? 'running' : 'stopped' }
      })
      if (record.retention === 'persistent') await administration(record.id, () => start(record)).catch(e => problems.set(record.id, e))
      return list(roomId, true, true)
    }
    const id = checkId(resourceId)
    const result = await administration(id, async () => {
      const r = get(await store.load(), roomId, id)
      if (r.generation !== args.expectedGeneration) throw conflict()
      if (action === 'stop') {
        const target = await store.update(d => {
          const current = get(d, roomId, id)
          current.desiredState = 'stopped'
          current.stopPending = true
          current.stopReason = 'maintenance'
          return current
        })
        try { await stop(target) } catch (e) { problems.set(id, e) }
        return
      }
      if (r.stopPending) throw refused('busy', 'Wait for the pending desktop stop to finish.')
      if (['takeover', 'release'].includes(action)) return manageRecord(action, args, r)
      if (!['update', 'start'].includes(action)) throw refused('invalid', 'Unknown group desktop action.')
      const fields = action === 'update' ? details(args) : {}
      const policy = action === 'update' && args.policy ? desktopPolicy(args.policy) : r.policy
      if (action === 'update' && members(await store.load(), roomId).some(other => other.id !== id && other.name.toLowerCase() === fields.name.toLowerCase())) throw conflict()
      const policyChanged = JSON.stringify(policy) !== JSON.stringify(r.policy)
      if (policyChanged && (r.desiredState !== 'stopped' || (await provider.inspect(r)).phase !== 'stopped')) throw refused('not-stopped', 'Stop the desktop before changing its settings.')
      if (policyChanged && (!provider.configure || (policy.network === 'restricted' && provider.restrictedNetwork === false))) throw refused('unsupported', 'This runtime does not support the selected policy.')
      await barrier(r)
      if (policyChanged) await provider.configure(r, { policy })
      const updated = await store.update(d => {
        const v = get(d, roomId, id)
        if (v.generation !== args.expectedGeneration) throw conflict()
        if (action === 'update') {
          if (members(d, roomId).some(other => other.id !== id && other.name.toLowerCase() === fields.name.toLowerCase())) throw conflict()
          if (v.retention !== fields.retention && fields.retention === 'persistent' && !v.diskProtection && v.stopReason !== 'maintenance') v.desiredState = 'running'
          Object.assign(v, fields, { policy })
        }
        if (action === 'start') { delete v.stopReason; delete v.stopPending; v.desiredState = 'running'; delete v.diskProtection }
        v.generation++
        return v
      })
      controls.set(id, updated.humanPaused ? 'human' : 'none'); touched.set(id, now()); problems.delete(id)
      if (action === 'start' || updated.retention === 'persistent') await start(updated).catch(e => { problems.set(id, e); if (updated.retention !== 'persistent') throw e })
      else await provider.inspect(updated)
    })
    return { ...await list(roomId, true, true), ...(result?.controlToken ? { controlToken: result.controlToken } : {}) }
  }
  function details(args) {
    const name = typeof args.name === 'string' ? args.name.trim() : ''
    const description = args.description ?? ''
    if (!name || name.length > 80 || typeof description !== 'string' || description.length > 500 || !['normal','persistent'].includes(args.retention)) throw refused('invalid', 'Choose a desktop name and retention policy.')
    if (args.retention === 'persistent' && provider.persistentGroups === false) throw refused('unsupported', 'Persistent group desktops require a supported Docker runtime.')
    return { name, description, retention: args.retention }
  }
  function pending(state) {
    return Object.values(state.computers).filter(r => r.ownerKind === 'room' && r.deleting)
      .map(r => ({ id: r.id, roomId: r.roomId, name: r.name, problem: problems.get(r.id)?.message }))
  }
  function blockRoom(roomId) {
    for (const r of members(store.snapshot(), roomId)) block(r)
  }
  return { command, list, reconcile, get, pending, blockRoom }
}

export async function offlineGroupList(rt, roomId) {
  checkId(roomId)
  if (!rt.roomOf(roomId)) throw refused('owner-denied', 'Unknown group.')
  const rows = members(await createComputerStore(join(rt.home, 'computers', 'registry.json'), { writable: () => writable(rt) }).load(), roomId)
  return { offline: true, resources: rows.map(r => ({ id: r.id, generation: r.generation, name: r.name, retention: r.retention, phase: 'unknown' })), confirmation: manifest(rows) }
}
