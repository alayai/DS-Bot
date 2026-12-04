// With --await-engine-restart this waits on stdin while the caller restarts its own disposable engine.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { createBrokerProvider } from '../src/host/computer/providers/broker.js'
import { createComputerService } from '../src/host/computer/service.js'
const image = process.argv[2]
if (!/^sha256:[a-f0-9]{64}$/.test(image ?? '')) throw new Error('Pass the immutable ID of an installed DS Bot desktop image.')
const restart = process.argv.includes('--await-engine-restart')
const home = await mkdtemp(join(tmpdir(), 'dsbot-group-smoke-'))
const rt = { home, load: async () => {}, readOnly: () => undefined, roomOf: id => id === 'smoke' ? { members: [] } : undefined,
  config: { computer: { maxRunning: 3 } }, ctx: {} }
const entrypoint = fileURLToPath(new URL('../computer-runtime/broker/main.mjs', import.meta.url))
const open = () => createComputerService(rt, createBrokerProvider({ entrypoint, image, native: true }))
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const container = r => 'dsbot-' + r.id
const marker = '/home/cua/group-smoke-marker'
let service = open()
try {
  const names = ['Development', 'QA', 'Release']
  for (const name of names) {
    const state = await service.groups.command('create', { roomId: 'smoke', requestId: name, name, retention: 'persistent',
      policy: { network: 'offline', cpu: 1, memoryMiB: 1024 } })
    const record = state.resources.find(r => r.name === name)
    assert.equal(record.phase, 'ready', record.problem)
    docker('exec', container(record), 'sh', '-c', 'echo "$1" > "$2"', 'write-marker', name, marker)
  }
  const { resources } = await service.groups.list('smoke')
  assert.equal(resources.filter(r => r.phase === 'ready').length, 3)
  const dev = resources.find(r => r.name === 'Development'), qa = resources.find(r => r.name === 'QA')
  const identity = () => docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', container(dev))
  const before = identity()
  docker('exec', '-d', container(dev), 'python3', '-m', 'http.server', '18765', '--bind', '127.0.0.1', '--directory', '/home/cua')
  await service.groups.command('stop', { roomId: 'smoke', resourceId: qa.id, expectedGeneration: qa.generation })
  await service.dispose()
  service = null
  assert.equal(docker('exec', container(dev), 'python3', '-c', "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:18765/group-smoke-marker').read().decode().strip())"), dev.name)
  service = open()
  await service.groups.reconcile()
  assert.equal(identity(), before)
  console.log('PASS: three independent desktops started; development service survived Broker exit on the same container.')
  if (restart) {
    await service.dispose()
    service = null
    const input = createInterface({ input: process.stdin })
    console.log('READY_FOR_ENGINE_RESTART')
    try { assert.equal(await input.question(''), 'resumed') } finally { input.close() }
    for (const r of resources) assert.equal(docker('inspect', '--format', '{{.State.Running}}', container(r)), 'false')
    service = open()
    await service.groups.reconcile()
    const after = (await service.groups.list('smoke')).resources
    assert.deepEqual(after.map(r => [r.name, r.status]).sort(), [['Development', 'ready'], ['QA', 'maintenance'], ['Release', 'ready']])
    const stopped = after.find(r => r.id === qa.id)
    await service.groups.command('start', { roomId: 'smoke', resourceId: stopped.id, expectedGeneration: stopped.generation })
    for (const r of resources) assert.equal(docker('exec', container(r), 'cat', marker), r.name)
    console.log('PASS: engine restart restored both running intents, kept QA stopped, and retained all three distinct homes.')
  }
} finally {
  service ??= open()
  try {
    for (const r of (await service.groups.list('smoke')).resources) {
      await service.groups.command('delete', { roomId: 'smoke', resourceId: r.id, expectedGeneration: r.generation, confirm: r.id })
      assert.equal(docker('ps', '-aq', '--filter', 'name=^/' + container(r) + '$'), '')
      assert.equal(docker('volume', 'ls', '-q', '--filter', 'name=^' + container(r) + '-home$'), '')
    }
    await rm(home, { recursive: true, force: true })
    console.log('PASS: all test containers and homes were reclaimed.')
  } finally { await service.dispose() }
}
