// Pass the immutable desktop image and two extracted plugin directories (legacy and current).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [image, oldPath, newPath] = process.argv.slice(2)
if (!/^sha256:[a-f0-9]{64}$/.test(image ?? '') || !oldPath || !newPath) throw Error('Usage: node group-desktop-upgrade-smoke.mjs IMAGE LEGACY_PLUGIN CURRENT_PLUGIN')
const legacy = resolve(oldPath), current = resolve(newPath)
const load = (dir, file) => import(pathToFileURL(join(dir, file)).href)
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true }).trim()
const home = await mkdtemp(join(tmpdir(), 'dsbot-group-upgrade-'))
const registry = join(home, 'computers', 'registry.json')
const marker = randomUUID(), markerPath = '/home/cua/a8-marker'
const rt = { home, config: { computer: { maxRunning: 2 } }, ctx: {}, readOnly: () => undefined,
  load: async () => {}, botOf: id => id === 'personal' ? { id } : undefined, roomOf: id => id === 'qa' ? { members: [] } : undefined }
async function open(host, broker) {
  const { createComputerService } = await load(host, 'src/host/computer/service.js')
  const { createBrokerProvider } = await load(host, 'src/host/computer/providers/broker.js')
  return createComputerService(rt, createBrokerProvider({ image, native: true, entrypoint: join(broker, 'computer-runtime/broker/main.mjs') }))
}
const create = { roomId: 'qa', name: 'QA', requestId: 'upgrade-qa', retention: 'persistent', policy: { cpu: 1, memoryMiB: 1024, network: 'offline' } }
let service, personal
async function cleanGroup() {
  for (const r of (await service.groups.list('qa')).resources) {
    const after = await service.groups.command('delete', { roomId: 'qa', resourceId: r.id, expectedGeneration: r.generation, confirm: r.id })
    assert.equal(after.resources.length, 0)
    assert.equal(docker('ps', '-aq', '--filter', 'label=org.ds-bot.computer.id=' + r.id), '')
    assert.equal(docker('volume', 'ls', '-q', '--filter', 'label=org.ds-bot.computer.id=' + r.id), '')
  }
}
try {
  service = await open(legacy, legacy)
  personal = await service.bind({ botId: 'personal', expectedRevision: 0 })
  const identity = { botId: personal.botId, expectedGeneration: personal.generation }
  const name = 'dsbot-' + personal.id
  await service.manage('start', identity)
  docker('exec', name, 'sh', '-c', 'echo "$1" > "$2"', 'write-marker', marker, markerPath)
  const volume = () => JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', name)).find(m => m.Destination === '/home/cua').Name
  const original = volume()
  assert.equal(original, name + '-home')
  await service.dispose()
  service = await open(current, legacy)
  const before = await readFile(registry, 'utf8')
  assert.equal(JSON.parse(before).version, 1)
  assert.equal((await service.groups.command('list', create)).creationBlocked, 'upgrade')
  await assert.rejects(service.groups.command('create', create), { code: 'bot/computer-unsupported' })
  assert.equal(await readFile(registry, 'utf8'), before)
  await service.manage('start', identity)
  assert.ok((await service.preview(identity)).width > 0)
  assert.equal(docker('exec', name, 'cat', markerPath), marker)
  console.log('PASS: legacy Host created the personal home; current Host with legacy Broker can view it and refuses group creation without changing v1.')
  await service.dispose()
  service = await open(current, current)
  const group = (await service.groups.command('create', create)).resources[0]
  assert.equal(group.phase, 'ready', group.problem)
  const after = await readFile(registry, 'utf8')
  assert.equal(JSON.parse(after).version, 2)
  assert.deepEqual(JSON.parse(after).computers[personal.id], JSON.parse(before).computers[personal.id])
  const { createComputerStore } = await load(legacy, 'src/host/computer/store.js')
  const oldStore = createComputerStore(registry, { writable() {} })
  await assert.rejects(oldStore.update(() => assert.fail('legacy writer accepted v2')), { code: 'bot/computer-store-invalid' })
  assert.equal(await readFile(registry, 'utf8'), after)
  await cleanGroup()
  await service.manage('stop', identity)
  await service.manage('start', identity)
  assert.equal(volume(), original)
  assert.equal(docker('exec', name, 'cat', markerPath), marker)
  console.log('PASS: v2 starts and deletes the group desktop, refuses the legacy writer and reopens the original personal volume and file.')
} finally {
  try {
    if (service?.groups && JSON.parse(await readFile(registry, 'utf8')).version === 2) await cleanGroup()
  } finally {
    await service?.dispose()
    if (personal) {
      const filter = 'label=org.ds-bot.computer.id=' + personal.id
      const name = 'dsbot-' + personal.id
      if (docker('ps', '-a', '--format', '{{.Names}}', '--filter', filter) === name) docker('rm', '-f', name)
      if (docker('volume', 'ls', '-q', '--filter', filter) === name + '-home') docker('volume', 'rm', name + '-home')
      assert.equal(docker('ps', '-aq', '--filter', filter), '')
      assert.equal(docker('volume', 'ls', '-q', '--filter', filter), '')
    }
    await rm(home, { recursive: true, force: true })
  }
}
