import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFakeComputer } from '../src/host/computer/providers/fake.js'
import { createComputerService } from '../src/host/computer/service.js'
import { closeGroupDesktops, desktopStore } from '../src/host/computer/group-resources.js'

async function fixture(t, overrides = {}) {
  const home = await mkdtemp(join(tmpdir(), 'group-desktop-'))
  const rooms = { one: { members: ['a','b'] }, two: { members: ['a'] } }
  const groupOwners = new Map([['a1',{ roomId: 'one', botId: 'a' }], ['b1',{ roomId: 'one', botId: 'b' }], ['a2',{ roomId: 'two', botId: 'a' }]])
  const rt = { home, load: async () => {}, readOnly: () => undefined, config: { computer: { maxRunning: 2, idleStopMs: 900_000 } },
    groupOwners, live: new Map(['a','a1','b1','a2'].map(id => [id,{turn:1}])), isBotSession: id => rt.live.has(id),
    selfOf: id => groupOwners.get(id)?.botId ?? id, botOf: id => ['a','b'].includes(id) ? { id } : undefined, roomOf: id => rooms[id],
    ctx: { llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) }, get: () => ({ saveImage: async () => ({ attachmentId: 'frame', width:64, height:48, mediaType:'image/png' }) }) } }
  let time = 1000
  const provider = Object.assign(createFakeComputer(), overrides), service = createComputerService(rt, provider, { now: () => time })
  rt.computer = service
  t.after(async () => { await service.dispose(); await rm(home,{ recursive:true,force:true }) })
  const exec = id => ({ agent:{ id, session:{ id, requestHeader: () => ({ config:{provider:'mock',model:'vision'} }) } } })
  const create = (roomId,name,retention='persistent',requestId=name) => service.groups.command('create',{ roomId,name,retention,requestId })
  const change = (action, r, args={}) => service.groups.command(action,{ roomId:'one',resourceId:r.id,expectedGeneration:r.generation,...args })
  return { rt, provider, service, create, change, exec, advance: () => { time += 900001 } }
}

test('groups have distinct desktops, request receipts and a recoverable dissolution manifest', async t => {
  const { rt, provider, service, create, change } = await fixture(t)
  const personal = await service.bind({ botId:'a',expectedRevision:0 })
  const first = (await create('one','QA')).resources[0]
  assert.equal((await create('one','QA')).resources[0].id,first.id)
  await assert.rejects(create('one','changed','normal','QA'), /changed/i)
  const other = (await create('two','QA','normal')).resources[0]
  const dev = (await create('one','Dev')).resources.find(r => r.name==='Dev')
  const manifest = (await service.groups.list('one')).confirmation
  await change('delete', first,{confirm:first.id})
  await assert.rejects(create('one','QA'), /changed/i)
  await assert.rejects(closeGroupDesktops(rt,'one',manifest), /Confirm/)
  await closeGroupDesktops(rt,'one',(await service.groups.list('one')).confirmation)
  const destroy = provider.destroyGroup
  provider.destroyGroup = async () => { throw new Error('offline') }
  await service.groups.reconcile()
  assert.equal((await desktopStore(rt).load()).computers[dev.id].deleting,true)
  provider.destroyGroup = destroy
  await service.groups.reconcile()
  assert.deepEqual(Object.keys((await desktopStore(rt).load()).computers).sort(), [personal.id,other.id].sort())
})

test('persistent resources share capacity, survive idle, and respect manual stop', async t => {
  const { service, create, change, advance } = await fixture(t)
  const keep = (await create('one','Dev')).resources[0]
  const normal = (await create('one','QA','normal')).resources.find(r=>r.name==='QA')
  await change('start',normal)
  const waiting = (await create('one','Release')).resources.find(r=>r.name==='Release')
  assert.equal(waiting.phase,'stopped'); assert.match(waiting.problem,/limit/)
  advance(); await service.reapIdle(); await service.groups.reconcile()
  const rows = (await service.groups.list('one')).resources
  assert.equal(rows.find(r=>r.id===normal.id).phase,'stopped')
  assert.equal(rows.find(r=>r.id===keep.id).phase,'ready')
  assert.equal(rows.find(r=>r.id===waiting.id).phase,'ready')
  await change('stop',keep); await service.groups.reconcile()
  assert.equal((await service.groups.list('one')).resources.find(r=>r.id===keep.id).phase,'stopped')
})

test('explicit group selection: private sessions and other rooms are refused; takeover revokes member access', async t => {
  const { service, create, change, exec, rt } = await fixture(t)
  const qa = (await create('one','QA')).resources[0]
  const dev = (await create('one','Dev')).resources.find(r=>r.name==='Dev')
  await assert.rejects(service.observe(exec('a'),false,qa.id), /group/)
  await assert.rejects(service.observe(exec('a2'),false,qa.id), /group/)
  await service.observe(exec('a1'),false,qa.id)
  await assert.rejects(service.observe(exec('b1'),false,qa.id), /Another Session/)
  await service.observe(exec('b1'),false,dev.id)
  const { controlToken } = await change('takeover',qa)
  await assert.rejects(service.observe(exec('a1'),false,qa.id), /paused/)
  await change('release',qa,{controlToken})
  rt.roomOf('one').members=['b']
  await assert.rejects(service.observe(exec('a1'),false,qa.id), /owns|member/)
})

test('an old broker cannot create a group desktop', async t => {
  const { create, rt, provider, service } = await fixture(t)
  delete provider.groupEngine
  assert.equal((await service.groups.command('list', { roomId: 'one' })).creationBlocked, 'upgrade')
  await assert.rejects(create('one','Dev'),/Update/)
  assert.deepEqual((await desktopStore(rt).load()).computers,{})
})

test('deletion survives an offline engine, is visible after dissolution, and cannot delete a replacement', async t => {
  const { create, change, rt, provider, service } = await fixture(t)
  const old = (await create('one', 'QA')).resources[0]
  const destroy = provider.destroyGroup
  provider.destroyGroup = async () => { throw new Error('engine offline') }
  const pending = await change('delete', old, { confirm: old.id })
  assert.equal(pending.resources[0].phase, 'deleting')
  assert.equal((await service.state()).pendingGroupCleanup[0].problem, 'engine offline')
  await assert.rejects(service.preview({ resourceId: old.id, roomId: 'one', expectedGeneration: old.generation }), /not available/)
  provider.destroyGroup = destroy
  await service.groups.reconcile()
  const replacement = (await create('one', 'QA', 'normal', 'replacement')).resources[0]
  assert.notEqual(replacement.id, old.id)
  await change('delete', old, { confirm: old.id })
  assert.equal((await service.groups.list('one')).resources[0].id, replacement.id)
  await closeGroupDesktops(rt, 'one', (await service.groups.list('one')).confirmation)
  rt.roomOf = () => undefined
  assert.deepEqual((await service.state()).pendingGroupCleanup.map(r => r.id), [replacement.id])
  await service.groups.reconcile()
  assert.deepEqual((await service.state()).pendingGroupCleanup, [])
})

test('a read-only host sees writer changes without talking to the engine', async t => {
  const { rt, create } = await fixture(t)
  const readerRt = { ...rt, readOnly: () => 'another host' }
  const provider = createFakeComputer()
  let inspected = 0
  provider.inspect = provider.groupEngine = async () => { inspected++; throw new Error('unexpected engine call') }
  const reader = createComputerService(readerRt, provider)
  try {
    assert.deepEqual((await reader.groups.command('list', { roomId: 'one' })).resources, [])
    await create('one', 'QA', 'normal')
    assert.deepEqual((await reader.groups.list('one')).resources.map(r => r.name), ['QA'])
    await assert.rejects(reader.groups.command('create', { roomId: 'one' }), /does not own/)
    assert.equal(inspected, 0)
  } finally { await reader.dispose() }
})

test('a background task can only use its live assignment; a replacement or private desktop cannot substitute', async t => {
  const { rt, create, service, exec } = await fixture(t)
  const qa = (await create('one', 'QA')).resources[0]
  const dev = (await create('one', 'Dev')).resources.find(r => r.id !== qa.id)
  const task = { id: 'task', sessionId: 'task-session', status: 'running', roomId: 'one', resourceId: qa.id }
  const bot = { id: 'a', tasks: [task] }
  rt.botOf = id => id === 'a' ? bot : undefined
  rt.selfOf = () => 'a'
  rt.live.set(task.sessionId, { turn: 1 })
  rt.taskOwners = new Map([[task.sessionId, { botId: 'a', roomId: 'one', taskId: 'task' }]])
  const execution = exec(task.sessionId)
  assert.deepEqual((await service.memberResources(execution)).map(r => r.id), [qa.id])
  await service.observe(execution, false, qa.id)
  await assert.rejects(service.observe(execution, false, dev.id), /assigned to this task/)
  await assert.rejects(service.observe(execution), /assigned to this task/)
  task.status = 'stopped'
  await assert.rejects(service.observe(execution, false, qa.id), /active group desktop assignment/)
})

test('policy edits require a stopped desktop and a fresh generation; the original home may not be replaced', async t => {
  const { create, change, provider, service } = await fixture(t)
  const qa = (await create('one', 'QA')).resources[0]
  const fields = { name: 'Testing', description: 'QA', retention: 'persistent', policy: { cpu: 1, memoryMiB: 1024, network: 'offline' } }
  await assert.rejects(change('update', qa, fields), /Stop the desktop/)
  const stopped = (await change('stop', qa)).resources[0]
  const updated = (await change('update', stopped, fields)).resources[0]
  assert.deepEqual([updated.id, updated.phase, updated.policy.network], [qa.id, 'stopped', 'offline'])
  await assert.rejects(change('update', stopped, fields), /changed/)
  let starts = 0
  provider.start = async () => { starts++ }
  provider.inspect = async () => ({ phase: 'stopped', homeExists: false })
  const result = await change('start', updated)
  await service.groups.reconcile()
  assert.match(result.resources[0].problem, /original desktop home is missing/)
  assert.equal(starts, 0)
})

test('a lost first start reply is reconciled from the engine and never replays input or recreates a missing home', async t => {
  const { provider, service, create } = await fixture(t)
  let starts = 0, homeExists = false
  provider.inspect = async () => ({ phase: 'stopped', homeExists })
  provider.start = async () => { starts++; throw new Error('reply lost') }
  const { resources: [qa] } = await create('one', 'QA')
  assert.match(qa.problem, /reply lost/)
  await service.groups.reconcile()
  assert.match((await service.groups.list('one')).resources[0].problem, /original desktop home is missing/)
  assert.equal(starts, 1)
  homeExists = true
  provider.inspect = async () => ({ phase: 'ready', homeExists })
  await service.groups.reconcile()
  assert.equal((await service.groups.list('one')).resources[0].problem, undefined)
  assert.equal(starts, 1)
})

test('only the current group lease can deliver input, and revocation during approval never reaches the driver', async t => {
  const { rt, provider, create, service, exec } = await fixture(t)
  const qa = (await create('one', 'QA')).resources[0]
  const dev = (await create('one', 'Dev')).resources.find(r => r.id !== qa.id)
  const input = (id, callId) => {
    const e = exec(id)
    e.callId = callId
    e.agent.session.deriveMessages = () => [{ content: [{ type: 'image', attachment: { attachmentId: 'frame' } }] }]
    return e
  }
  const a = input('a1', 'input-a'), b = input('b1', 'input-b')
  const [qaFrame, devFrame] = await Promise.all([service.observe(a, false, qa.id), service.observe(b, false, dev.id)])
  const click = (record, result) => ({ resourceId: record.id, observationId: JSON.parse(result.text).observationId, actions: [{ type: 'click', x: 5, y: 5 }] })
  const qaClick = click(qa, qaFrame), devClick = click(dev, devFrame)
  await assert.rejects(service.act(qaClick, b), /Observe this desktop/)
  const { promise: waiting, resolve: entered } = Promise.withResolvers()
  const get = rt.ctx.get
  rt.ctx.get = name => name === 'approval' ? { request: async ({ signal, callId }) => {
    if (callId === 'input-a') {
      entered()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    }
    return 'allowed-once'
  } } : get(name)
  const pending = service.act(qaClick, a)
  await waiting
  assert.equal((await service.act(devClick, b)).outcome, 'completed')
  rt.roomOf('one').members = ['b']
  service.revokeMember('one', 'a1')
  await assert.rejects(pending)
  assert.equal(provider.targets.get(qa.id).actions.length, 0)
  assert.equal(provider.targets.get(dev.id).actions.length, 1)
})

test('low disk stops a persistent environment and clearing the threshold requires an explicit start', async t => {
  const { provider, service, create, change } = await fixture(t)
  const qa = (await create('one', 'QA')).resources[0]
  provider.diagnostics = async () => ({})
  provider.diskSpace = async () => ({ freeBytes: 1 })
  await service.sampleResources()
  const [held] = (await service.groups.list('one')).resources
  assert.equal(held.protected, true)
  assert.equal(held.phase, 'stopped')
  provider.diskSpace = async () => ({ freeBytes: 20 * 1024 ** 3 })
  await service.groups.reconcile()
  assert.equal((await service.groups.list('one')).resources[0].phase, 'stopped')
  assert.equal((await change('start', qa)).resources[0].phase, 'ready')
})

test('an offline maintenance stop persists its intent before revocation and is not undone by reconciliation', async t => {
  const { provider, service, create, change } = await fixture(t)
  const qa = (await create('one', 'QA')).resources[0]
  const revoke = provider.revoke
  provider.revoke = async () => { throw new Error('offline') }
  const [pending] = (await change('stop', qa)).resources
  assert.equal(pending.desiredState, 'stopped')
  assert.ok(pending.problem)
  provider.revoke = revoke
  await service.groups.reconcile()
  const [stopped] = (await service.groups.list('one')).resources
  assert.equal(stopped.phase, 'stopped')
  assert.ok(stopped.generation > qa.generation)
  await assert.rejects(change('start', qa), /changed/)
})

test('editing a group desktop preserves maintenance stop and human takeover', async t => {
  const { create, change, exec, service } = await fixture(t)
  const [qa] = (await create('one', 'QA', 'normal')).resources
  const [started] = (await change('start', qa)).resources
  const { controlToken } = await change('takeover', started)
  const [renamed] = (await change('update', started, { name: 'QA 2', retention: 'normal' })).resources
  assert.equal(renamed.controller, 'human')
  await assert.rejects(service.observe(exec('a1'), false, qa.id), /paused/)
  await assert.rejects(change('release', renamed, { controlToken }), /expired/)
  const [stopped] = (await change('stop', renamed)).resources
  const [persistent] = (await change('update', stopped, { name: 'QA 2', retention: 'persistent' })).resources
  await service.groups.reconcile()
  assert.equal(persistent.status, 'maintenance')
  assert.equal((await service.groups.list('one')).resources[0].phase, 'stopped')
})

test('disk protection remains effective when revocation fails before stop', async t => {
  const { provider, service, create } = await fixture(t)
  await create('one', 'Release')
  provider.diagnostics = async () => ({})
  provider.diskSpace = async () => ({ freeBytes: 1 })
  const revoke = provider.revoke
  provider.revoke = async () => { throw new Error('engine unavailable') }
  await assert.rejects(service.sampleResources())
  assert.equal((await service.groups.list('one')).resources[0].status, 'stopping')
  provider.revoke = revoke
  provider.diskSpace = async () => ({ freeBytes: 20 * 1024 ** 3 })
  await service.groups.reconcile()
  assert.equal((await service.groups.list('one')).resources[0].status, 'protected')
})


test('a confirmed first-start preflight failure retries the original desktop after repair', async t => {
  const { create, change, provider, service } = await fixture(t)
  const start = provider.start, inspect = provider.inspect
  provider.inspect = async r => ({ ...await inspect(r), homeExists: provider.targets.get(r.id)?.running === true })
  let attempts = 0
  provider.start = async r => {
    if (++attempts === 1) throw Object.assign(new Error('Image unavailable'), { code: 'bot/computer-start-preflight' })
    return start(r)
  }
  const [qa] = (await create('one', 'QA', 'normal')).resources
  await assert.rejects(change('start', qa), /Image unavailable/)
  const [retry] = (await service.groups.list('one')).resources
  const [running] = (await change('start', retry)).resources
  assert.equal(running.id, qa.id)
  assert.equal(running.phase, 'ready')
  assert.equal(attempts, 2)
})

test('host recovery revokes desktop tickets but retains human control on running persistent desktops', async t => {
  const { create, change, exec, service } = await fixture(t, {
    recoverySupported: true, reconnect: async () => {}, connectionState: () => 'disconnected',
  })
  await service.bind({ botId: 'a', expectedRevision: 0 })
  const [qa] = (await create('one', 'QA')).resources
  const { controlToken } = await change('takeover', qa)
  const preview = async () => (await service.groups.command('list', { roomId: 'one' })).recovery
  const consent = r => ({ roomId: 'one', resourceId: qa.id, expectedGeneration: qa.generation,
    expectedRecovery: r.version, expectedImpact: r.impact.version })
  const stale = consent(await preview())
  await create('two', 'Development', 'normal')
  await assert.rejects(service.reconnect(stale), /Affected desktops changed/)
  const before = await preview()
  assert.deepEqual(before.impact.keep, ['one / QA'])
  assert.deepEqual(before.impact.stop.sort(), ['a', 'two / Development'])
  await service.reconnect(consent(before))
  for (let i = 0; i < 200 && (await preview()).status === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await preview()).status, 'completed')
  const [kept] = (await service.groups.list('one')).resources
  assert.equal(kept.phase, 'ready')
  assert.equal(kept.controller, 'human')
  await assert.rejects(change('release', kept, { controlToken }), /expired/)
  await assert.rejects(service.observe(exec('a1'), false, kept.id), /paused/)
  const fresh = await change('takeover', kept)
  await change('release', kept, { controlToken: fresh.controlToken })
  await service.observe(exec('a1'), false, kept.id)
})

test('a lost interactive viewer recovers its running group desktop only after input is released', async t => {
  const { create, change, service, provider, exec } = await fixture(t)
  const [desktop] = (await create('one', 'Development')).resources
  const { controlToken } = await change('takeover', desktop)
  const inspect = provider.inspect
  let pending = true, releaseWorks = false
  provider.inspect = async r => pending ? { phase: 'error', homeExists: true, inputRecoveryRequired: true } : inspect(r)
  provider.revoke = async () => {
    if (!releaseWorks) throw new Error('Cannot confirm input release')
    pending = false
  }
  const lifecycle = []
  provider.start = () => lifecycle.push('start')
  provider.stop = () => lifecycle.push('stop')
  await service.groups.reconcile()
  assert.equal((await service.groups.list('one')).resources[0].status, 'recovery')
  const identity = { roomId: 'one', resourceId: desktop.id, expectedGeneration: desktop.generation }
  await assert.rejects(service.preview({ ...identity, controlToken }), /expired/)
  releaseWorks = true
  await service.groups.reconcile()
  const [restored] = (await service.groups.list('one')).resources
  assert.equal(restored.status, 'ready')
  assert.equal(restored.generation, desktop.generation)
  assert.equal(restored.controller, 'human')
  assert.equal(restored.humanExpired, true)
  await assert.rejects(service.observe(exec('a1'), false, desktop.id), /paused/)
  const fresh = await change('takeover', desktop)
  assert.ok((await service.preview({ ...identity, controlToken: fresh.controlToken })).frameId)
  assert.deepEqual(lifecycle, [])
})
