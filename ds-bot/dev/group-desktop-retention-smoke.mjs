// Run against a disposable Linux Docker engine: node dev/group-desktop-retention-smoke.mjs IMAGE SOCKET EXTRACTED_PLUGIN
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const [image, socket, pkg] = process.argv.slice(2)
if (!/^sha256:[0-9a-f]{64}$/.test(image) || !socket?.startsWith('/') || !pkg) throw Error('Pass an immutable image ID, a disposable engine socket and the extracted plugin.')
const load = file => import(pathToFileURL(resolve(pkg, 'src/host/computer', file)).href)
const { createComputerService } = await load('service.js')
const { createBrokerProvider } = await load('providers/broker.js')
const { closeGroupDesktops } = await load('group-resources.js')
const { install: installRoster } = await load('../roster.js')
const home = await mkdtemp(join(tmpdir(), 'group-retention-'))
const link = join(home, 'broker.sock')
await symlink(socket, link)
process.env.DOCKER_HOST = 'unix://' + link
delete process.env.DOCKER_CONTEXT
const docker = (...args) => execFileSync('docker', ['--host', 'unix://' + socket, ...args], { encoding: 'utf8' }).trim()
const rooms = Object.fromEntries(['labs', 'other'].map(id => [id, { id, members: [] }]))
const rt = { home, config: { computer: { maxRunning: 2, idleStopMs: 60000 } }, ctx: {}, load: async () => {},
  readOnly: () => undefined, botOf: id => id === 'personal' ? { id } : undefined, roomOf: id => rooms[id],
  state: { rooms, switching: {} }, sessionOfRoom: room => room.id, roomInbox: new Map(),
  save: async () => {}, archiveGroupMemory: async () => {}, dropGroupLines() {} }
rt.ctx.workspaceRegistry = { archiveSession: async () => {} }
installRoster(rt)
let provider, service
function open() {
  provider = createBrokerProvider({ native: true, entrypoint: resolve(pkg, 'computer-runtime/broker/main.mjs'), image })
  service = rt.computer = createComputerService(rt, provider)
}
const policy = { network: 'offline', cpu: 1, memoryMiB: 1024 }
const list = async (roomId = 'labs') => (await service.groups.list(roomId)).resources
async function create(name, retention = 'persistent', roomId = 'labs', requestId = name) {
  const state = await service.groups.command('create', { name, requestId, roomId, retention, policy })
  return state.resources.find(r => r.name === name)
}
async function change(action, record, roomId = 'labs') {
  const current = (await list(roomId)).find(r => r.id === record.id)
  return service.groups.command(action, { resourceId: record.id, expectedGeneration: current.generation, confirm: record.id, roomId })
}
const name = r => 'dsbot-' + r.id
const write = (r, text) => docker('exec', name(r), 'sh', '-c', 'echo "$1" > /home/cua/marker', 'marker', text)
const read = r => docker('exec', name(r), 'cat', '/home/cua/marker')
function absent(r) {
  const filter = 'label=org.ds-bot.computer.id=' + r.id
  assert.equal(docker('ps', '-aq', '--filter', filter), '')
  assert.equal(docker('volume', 'ls', '-q', '--filter', filter), '')
}
async function phase(r, expected, roomId) {
  const row = (await list(roomId)).find(item => item.id === r.id)
  assert.equal(row.phase, expected, row.problem)
  return row
}
let personal
open()
try {
  const dev = await create('Dev')
  const qa = await create('QA', 'normal')
  await change('start', qa)
  write(dev, 'development'); write(qa, 'testing')
  const containerId = docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', name(dev))
  docker('exec', '-d', name(dev), 'python3', '-m', 'http.server', '18764', '--bind', '127.0.0.1', '--directory', '/home/cua')
  const release = await create('Release')
  assert.equal(release.waiting, true)
  await phase(dev, 'ready'); await phase(qa, 'ready')
  console.log('Waiting for the configured 60-second idle timeout with both slots occupied.')
  await delay(61000)
  await service.reapIdle()
  await phase(qa, 'stopped')
  assert.equal(docker('exec', name(dev), 'python3', '-c', "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:18764/marker').read().decode().strip())"), 'development')
  assert.equal(docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', name(dev)), containerId)
  await service.groups.reconcile()
  await phase(release, 'ready')
  const diskSpace = provider.diskSpace
  provider.diskSpace = async () => ({ freeBytes: 1 })
  await service.sampleResources()
  for (const r of [dev, release]) assert.equal((await phase(r, 'stopped')).protected, true)
  provider.diskSpace = diskSpace
  await service.groups.reconcile()
  for (const r of [dev, release]) await phase(r, 'stopped')
  await change('start', dev); await change('start', qa)
  assert.equal(read(dev), 'development'); assert.equal(read(qa), 'testing')
  console.log('PASS: idle, queue, HTTP continuity, protective stop and manual restart retained original data.')
  const deletedQA = await phase(qa, 'ready')
  await change('delete', deletedQA)
  absent(qa)
  const replacement = await create('QA', 'persistent', 'labs', 'new-qa')
  assert.notEqual(qa.id, replacement.id)
  write(replacement, 'replacement')
  await service.groups.command('delete', { roomId: 'labs', resourceId: qa.id, expectedGeneration: deletedQA.generation, confirm: qa.id })
  assert.equal(read(replacement), 'replacement')
  await service.dispose()
  rt.config.computer.maxRunning = 5
  open()
  const other = await create('QA', 'persistent', 'other')
  write(other, 'other group')
  personal = await service.bind({ botId: 'personal', expectedRevision: (await service.state()).revision })
  await service.storage('configure', { botId: 'personal', expectedGeneration: personal.generation, policy })
  const binding = (await service.state()).computers.find(item => item.botId === 'personal')
  await service.manage('start', { botId: 'personal', expectedGeneration: binding.generation })
  write(personal, 'personal')
  const confirmation = (await service.groups.list('labs')).confirmation
  await unlink(link)
  let sweep
  const reconcile = service.groups.reconcile
  service.groups.reconcile = () => { sweep = reconcile(); return sweep }
  await rt.deleteRoom('labs', confirmation)
  assert.equal(rt.roomOf('labs'), undefined)
  await sweep
  assert.equal((await service.state()).pendingGroupCleanup.length, 3)
  await closeGroupDesktops(rt, 'labs', confirmation)
  await symlink(socket, link)
  const destroy = provider.destroyGroup
  let first
  provider.destroyGroup = async r => {
    const result = await destroy(r)
    if (!first) { first = r; await unlink(link) }
    return result
  }
  await service.groups.reconcile()
  absent(first)
  assert.equal((await service.state()).pendingGroupCleanup.length, 2)
  await service.dispose()
  await symlink(socket, link)
  open()
  await service.groups.reconcile()
  await service.groups.reconcile()
  assert.deepEqual((await service.state()).pendingGroupCleanup, [])
  for (const r of [qa, replacement, dev, release]) absent(r)
  assert.equal(read(other), 'other group')
  await service.manage('start', { botId: 'personal', expectedGeneration: binding.generation })
  assert.equal(read(personal), 'personal')
  console.log('PASS: obsolete delete left replacement intact; offline dissolution and restart after partial cleanup reclaimed exactly the closed group.')
} finally {
  await symlink(socket, link).catch(e => { if (e.code !== 'EEXIST') throw e })
  try {
    await service.dispose()
    open()
    await service.groups.reconcile()
    for (const id of Object.keys(rooms)) for (const r of await list(id)) await change('delete', r, id)
  } finally {
    await service.dispose()
    if (personal) {
      const filter = 'label=org.ds-bot.computer.id=' + personal.id
      if (docker('ps', '-a', '--format', '{{.Names}}', '--filter', filter) === name(personal)) docker('rm', '-f', name(personal))
      if (docker('volume', 'ls', '-q', '--filter', filter) === name(personal) + '-home') docker('volume', 'rm', name(personal) + '-home')
      absent(personal)
    }
    await rm(home, { recursive: true, force: true })
  }
}
