import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { test } from 'node:test'
import { McpClient } from '../../computer-runtime/broker/mcp.mjs'
import { assertContainer, assertLocalEndpoint, assertVolume, assertHomeImage, missingVolume } from '../../computer-runtime/broker/boundary.mjs'
import { driverInput, driverReceipt } from '../../computer-runtime/broker/input.mjs'
import { createBrokerProvider } from '../src/host/computer/providers/broker.js'

const image = `sha256:${'a'.repeat(64)}`
const target = { record: { id: 'cmp_fixture', botId: 'bot' }, volume: 'dsbot-fixture-home' }
function container() {
  return {
    Image: image,
    Config: { User: '1000:1000', Labels: {
      'org.ds-bot.computer.id': target.record.id,
      'org.ds-bot.computer.owner': target.record.botId, 'org.ds-bot.computer.protocol': '1',
    } },
    HostConfig: {
      NetworkMode: 'bridge', CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
      Memory: 4 * 1024 ** 3, MemorySwap: 4 * 1024 ** 3, NanoCpus: 2_000_000_000,
      PidsLimit: 512, RestartPolicy: { Name: 'no' },
    },
    Mounts: [{ Name: target.volume, Destination: '/home/cua', Type: 'volume', RW: true }],
  }
}

test('Broker refuses changed ownership, resource limits, host access and runtime images', () => {
  assertContainer(container(), target, image)
  for (const change of [
    value => { value.Config.Labels['org.ds-bot.computer.owner'] = 'other' },
    value => { value.Image = 'another-image' },
    value => { value.Config.User = 'root' },
    value => { value.HostConfig.NetworkMode = 'host' },
    value => { value.HostConfig.NetworkMode = 'none' },
    value => { value.HostConfig.Memory = 0 },
    value => { value.HostConfig.MemorySwap = -1 },
    value => { value.HostConfig.NanoCpus = 0 },
    value => { value.HostConfig.PidsLimit = -1 },
    value => { value.HostConfig.Privileged = true },
    value => { value.HostConfig.DeviceRequests = [{ Capabilities: [['gpu']] }] },
    value => { value.HostConfig.SecurityOpt.push('seccomp=unconfined') },
    value => { value.HostConfig.RestartPolicy.Name = 'always' },
    value => { value.Mounts[0].Type = 'bind' },
    value => { value.Mounts.push({ Destination: '/var/run/docker.sock' }) },
    value => { value.HostConfig.PortBindings = { '5901/tcp': [{ HostPort: '5901' }] } },
  ]) {
    const value = container()
    change(value)
    assert.throws(() => assertContainer(value, target, image))
  }
})

test('Docker Desktop missing-volume wording is absence, not an unknown input failure', () => {
  const desktop = { code: 1, stderr: 'Error response from daemon: volume dsbot-cmp_fixture-home not found\n', stdout: '[]\n' }
  assert.equal(missingVolume(desktop), true)
  assert.equal(missingVolume({ stderr: 'Error: No such volume: dsbot-home\n' }), true)
  assert.equal(missingVolume({ message: 'Command failed: docker volume inspect x\nError: no volume with name "x" found: no such volume' }), true)
  assert.equal(missingVolume({ stderr: Buffer.from('volume dsbot-quota-probe-1 not found\n') }), true)
  assert.equal(missingVolume({ stderr: 'Error: volume driver not found\n' }), false)
  assert.equal(missingVolume({ stderr: 'error during connect: daemon is not running\n', code: 1 }), false)
})

test('named volumes cannot hide bind, network or unowned storage', () => {
  const volume = { Name: target.volume, Driver: 'local', Labels: { 'org.ds-bot.computer.id': target.record.id }, Options: null }
  assertVolume(volume, target)
  for (const patch of [
    { Labels: {} }, { Driver: 'nfs' }, { Name: 'another-volume' },
    { Options: { type: 'none', o: 'bind', device: '/home/user' } },
  ]) assert.throws(() => assertVolume({ ...volume, ...patch }, target))
  assertLocalEndpoint('unix:///var/run/docker.sock', 'linux')
  for (const endpoint of ['ssh://remote', 'tcp://localhost:2375', 'unix://', null]) assert.throws(() => assertLocalEndpoint(endpoint))
})

test('CUA input is a bounded allowlist and never promotes an unverifiable receipt to success', () => {
  const frame = { capture_id: 'capture-fixture', screenshot_width: 100, screenshot_height: 100 }
  const input = action => driverInput([action], frame)
  assert.equal(input({ type: 'click', x: 1, y: 2 }).args.capture_id, frame.capture_id)
  assert.deepEqual(input({ type: 'text', text: 'fixture' }), { name: 'type_text', args: { scope: 'desktop', text: 'fixture' } })
  assert.equal(input({ type: 'key', key: 'ArrowLeft' }).args.key, 'left')
  assert.equal(input({ type: 'scroll', x: 1, y: 2, deltaY: -3 }).args.direction, 'up')
  for (const action of [
    { type: 'click', x: 100, y: 1 }, { type: 'key', key: '__proto__' },
    { type: 'text', text: 'x', command: 'host-exec' }, { type: 'text', text: '\0' },
    { type: 'scroll', x: 1, y: 2, deltaY: 51 }, { type: 'revoke' },
  ]) assert.throws(() => input(action))
  assert.throws(() => driverInput([{ type: 'key', key: 'Tab' }, { type: 'key', key: 'Tab' }], frame))
  for (const result of [{ effect: 'unverifiable' }, {}, { error: 'lost after dispatch' }, undefined]) {
    assert.equal(driverReceipt(result).outcome, 'unknown')
  }
  assert.equal(driverReceipt({ effect: 'refused' }).outcome, 'rejected')
})

test('cancelling MCP retires the connection and rejects other pending work', async t => {
  const client = new McpClient(process.execPath, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'])
  t.after(() => client.close())
  const abort = new AbortController()
  const first = client.request('tools/call', {}, abort.signal)
  const second = client.request('tools/call', {})
  const failures = Promise.all([assert.rejects(first, /cancelled/), assert.rejects(second, /transport closed/)])
  abort.abort()
  await failures
  assert.equal(client.pending.size, 0)
  await assert.rejects(client.request('tools/call', {}), /transport is closed/)
})

test('malformed MCP output cannot leave a pending request or a reusable input transport', async t => {
  const client = new McpClient(process.execPath, ['-e', 'process.stdin.on("data", () => process.stdout.write("invalid-json\\n"))'])
  t.after(() => client.close())
  await assert.rejects(client.request('tools/call', {}), /transport closed/)
  assert.equal(client.pending.size, 0)
  assert.equal(client.closed, true)
})

test('Broker IPC disconnection rejects pending requests and forbids automatic reconnection', { skip: !['linux', 'win32'].includes(process.platform) }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-broker-'))
  const entrypoint = join(home, 'fixture.mjs')
  await writeFile(entrypoint, `
process.on('message', message => {
  if (message.method === 'start') { process.disconnect(); return }
  process.send({ id: message.id, ok: true, value: { phase: 'stopped' } })
})
`)
  const provider = createBrokerProvider({ entrypoint, image, native: true })
  t.after(async () => { await provider.dispose(); await rm(home, { recursive: true, force: true }) })
  assert.equal((await provider.inspect(target.record)).phase, 'stopped')
  await assert.rejects(provider.start(target.record), /disconnected/)
  assert.throws(() => provider.inspect(target.record), /Recover the desktop service/)
})

test('explicit Broker recovery waits for retirement, accepts cancellation and never replays input', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-broker-recovery-'))
  const entrypoint = join(home, 'fixture.mjs')
  const log = join(home, 'events.txt')
  await writeFile(entrypoint, `
import {appendFileSync} from 'node:fs'
const log = ${JSON.stringify(log)}
appendFileSync(log, 'spawn\\n')
process.on('disconnect', () => setTimeout(() => process.exit(0), 200))
process.on('message', message => {
  if (message.method === 'perform') {
    appendFileSync(log, 'input\\n')
    process.disconnect()
    return
  }
  const runtimeKey = 'a'.repeat(64)
  process.send({id:message.id, ok:true, runtimeKey, value:message.method === 'health' ? {protocolVersion:1,runtimeKey} : {phase:'stopped'}})
})
`)
  const provider = createBrokerProvider({ entrypoint, image, native: true })
  t.after(async () => { await provider.dispose(); await rm(home, { recursive: true, force: true }) })
  await provider.inspect(target.record)
  await assert.rejects(provider.perform(target.record, {}), /disconnected/)
  assert.equal(provider.connectionState(), 'disconnected')
  const controller = new AbortController()
  const interrupted = provider.reconnect({ signal: controller.signal })
  controller.abort()
  await assert.rejects(interrupted, /cancelled/)
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['spawn', 'input'])
  const recovering = provider.reconnect()
  assert.throws(() => provider.inspect(target.record), /recovery is running/)
  await recovering
  assert.equal(provider.connectionState(), 'connected')
  assert.equal((await provider.inspect(target.record)).phase, 'stopped')
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['spawn', 'input', 'spawn'])
})

test('recovery refuses a changed engine before dispatching any desktop mutation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-broker-identity-'))
  const entrypoint = join(home, 'fixture.mjs')
  const identity = join(home, 'engine.txt')
  await writeFile(identity, 'a'.repeat(64))
  await writeFile(entrypoint, `
import {readFileSync} from 'node:fs'
const runtimeKey = readFileSync(${JSON.stringify(identity)}, 'utf8')
process.on('message', message => process.send({id:message.id, ok:true, runtimeKey,
value:message.method === 'health' ? {protocolVersion:1,runtimeKey} : {phase:'stopped'}}))
`)
  const provider = createBrokerProvider({ entrypoint, image, native: true })
  t.after(async () => { await provider.dispose(); await rm(home, { recursive: true, force: true }) })
  await provider.inspect(target.record)
  await writeFile(identity, 'b'.repeat(64))
  await assert.rejects(provider.reconnect(), error => error.code === 'bot/computer-runtime-changed')
  assert.throws(() => provider.start(target.record), /Recover the desktop service/)
  await writeFile(identity, 'a'.repeat(64))
  await provider.reconnect()
  assert.equal((await provider.inspect(target.record)).phase, 'stopped')
})

test('a crashed Broker with unconfirmed lifecycle work cannot be replaced in place', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-broker-unsafe-'))
  const entrypoint = join(home, 'fixture.mjs')
  await writeFile(entrypoint, `process.on('message', () => process.exit(23))`)
  const provider = createBrokerProvider({ entrypoint, image, native: true })
  t.after(async () => { await provider.dispose(); await rm(home, { recursive: true, force: true }) })
  await assert.rejects(provider.start(target.record), /disconnected/)
  await assert.rejects(provider.reconnect(), error => error.code === 'bot/computer-recovery-unsafe')
  assert.equal(provider.connectionState(), 'disconnected')
})

test('Windows Broker launch uses fixed WSL argv without a command shell', async () => {
  const { brokerLaunch } = await import('../src/host/computer/providers/transport.js')
  const config = { image, entrypoint: '/mnt/d/with spaces/broker.mjs', wsl: { distribution: 'Ubuntu-24.04', node: '/usr/bin/node' } }
  assert.deepEqual(brokerLaunch(config, 'win32'), {
    command: win32.join(process.env.SystemRoot || 'C:\\Windows', process.arch === 'ia32' && process.env.PROCESSOR_ARCHITEW6432 ? 'Sysnative' : 'System32', 'wsl.exe'), args: ['--distribution', 'Ubuntu-24.04', '--exec', '/usr/bin/node', '/mnt/d/with spaces/broker.mjs', image, '--stdio'],
  })
  for (const patch of [{ wsl: null }, { entrypoint: 'C:\\host.js' }, { image: 'latest' }, { wsl: { ...config.wsl, distribution: 'bad\nname' } }, { wsl: { ...config.wsl, distribution: '--help' } }]) {
    assert.throws(() => brokerLaunch({ ...config, ...patch }, 'win32'))
  }
})

test('a removed container cannot make its old home eligible for an unrelated image', () => {
  const pinned = `sha256:${'a'.repeat(64)}`
  const other = `sha256:${'b'.repeat(64)}`
  const volume = { Labels: { 'org.ds-bot.computer.image': pinned } }
  assertHomeImage(volume, {}, pinned)
  assertHomeImage({ Labels: {} }, { runtimeImage: pinned }, pinned)
  assertHomeImage({ Labels: {} }, {}, pinned, pinned)
  assert.throws(() => assertHomeImage(volume, {}, other), /another desktop image/)
  assert.throws(() => assertHomeImage(volume, { runtimeImage: other }, pinned), /another desktop image/)
  assert.throws(() => assertHomeImage({ Labels: {} }, {}, pinned), /cannot be verified/)
})

test('upgrade image IDs remain a bounded ordered argv value on Windows and Linux', async () => {
  const { brokerLaunch } = await import('../src/host/computer/providers/transport.js')
  const candidate = `sha256:${'b'.repeat(64)}`
  const config = { entrypoint: '/runtime/broker.mjs', image, images: [image, candidate], wsl: { distribution: 'Ubuntu', node: '/usr/bin/node' } }
  assert.equal(brokerLaunch(config, 'win32').args.at(-1), JSON.stringify([image, candidate]))
  assert.deepEqual(brokerLaunch(config, 'linux').args, [image, '--ipc', JSON.stringify([image, candidate])])
  for (const images of ['not-an-array', ['mutable:tag'], Array(5).fill(candidate)]) assert.throws(() => brokerLaunch({ ...config, images }, 'linux'))
})

test('Broker viewer chunks wait for consumption and writes wait for stdin acknowledgement', async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-bot-viewer-'))
  const entrypoint = join(home, 'fixture.mjs')
  await writeFile(entrypoint, `
let stream
process.on('message', message => {
  if (message.method === 'viewer-open') {
    stream = message.options.stream
    process.send({ id: message.id, ok: true, value: null })
    process.send({ stream, type: 'data', data: Buffer.from('first').toString('base64') })
  } else if (message.type === 'ack') process.send({ stream, type: 'data', data: Buffer.from('second').toString('base64') })
  else if (message.type === 'write') setTimeout(() => process.send({ stream, type: 'written' }), 30)
})
`)
  const provider = createBrokerProvider({ entrypoint, image, native: true })
  t.after(async () => { await provider.dispose(); await rm(home, { recursive: true, force: true }) })
  const stream = await provider.openViewer(target.record)
  const chunks = []
  let resume, first
  const received = new Promise(resolve => { first = resolve })
  stream.onData((data, ack) => { chunks.push(data.toString()); resume = ack; first() })
  await received
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.deepEqual(chunks, ['first'])
  resume()
  while (chunks.length < 2) await new Promise(resolve => setTimeout(resolve, 1))
  assert.deepEqual(chunks, ['first', 'second'])
  let written = false
  const write = stream.write(Buffer.from([1])).then(() => { written = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(written, false)
  await write
  assert.equal(written, true)
  const pending = stream.write(Buffer.from([1]))
  const rejected = assert.rejects(pending, /closed/)
  stream.close()
  await rejected
})

test('registered image pins survive Broker reconnect and storage progress does not settle the request', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsbot-broker-images-'))
  const entrypoint = join(home, 'fixture.mjs')
  const next = `sha256:${'b'.repeat(64)}`
  await writeFile(entrypoint, `
const images=process.argv[4]?JSON.parse(process.argv[4]):[process.argv[2]];
const runtimeKey='a'.repeat(64);
process.on('message',m=>{
 if(m.method==='image-add'&&!images.includes(m.options.image))images.push(m.options.image);
 if(m.method==='checkpoint')process.send({id:m.id,progress:{stage:'copying',doneBytes:20,totalBytes:30}});
 process.send({id:m.id,ok:true,runtimeKey,value:m.method==='health'?{protocolVersion:1,runtimeKey}:m.method==='checkpoint'?{bytes:30}:{images}});
});process.on('disconnect',()=>process.exit(0));
`)
  const provider = createBrokerProvider({ entrypoint, image, native: true })
  t.after(async () => { await provider.dispose(); await rm(home, { recursive: true, force: true }) })
  await provider.registerImage(next)
  assert.deepEqual(provider.images, [image, next])
  await provider.reconnect()
  assert.deepEqual((await provider.inspect(target.record)).images, [image, next])
  const progress = []
  assert.equal((await provider.checkpoint(target.record, { onProgress: p => progress.push(p) })).bytes, 30)
  assert.deepEqual(progress, [{ stage: 'copying', doneBytes: 20, totalBytes: 30 }])
  await assert.rejects(provider.registerImage('mutable:latest'), /immutable/)
})

test('removed image pins stay absent from the Broker allowlist after reconnect', async t => {
  const home = await mkdtemp(join(tmpdir(), 'dsbot-broker-cleanup-'))
  const entrypoint = join(home, 'fixture.mjs'), next = `sha256:${'b'.repeat(64)}`
  await writeFile(entrypoint, `
const images=process.argv[4]?JSON.parse(process.argv[4]):[process.argv[2]];const runtimeKey='a'.repeat(64);
process.on('message',m=>{
 let value=m.method==='health'?{protocolVersion:1,runtimeKey}:{images};
 if(m.method==='maintenance') {images.splice(images.indexOf(m.options.id),1);value={kind:'image',removed:m.options.id};}
 process.send({id:m.id,ok:true,runtimeKey,value});
});process.on('disconnect',()=>process.exit(0));
`)
  const provider = createBrokerProvider({ entrypoint, image, native: true, images: [next] })
  t.after(async () => { await provider.dispose(); await rm(home, { recursive: true, force: true }) })
  await provider.maintenance('remove', { id: next, kind: 'image', token: 'checked' })
  assert.deepEqual(provider.images, [image])
  await provider.reconnect()
  assert.deepEqual((await provider.inspect(target.record)).images, [image])
})
