// Drive the real React editor and host service using a disposable registry and an in-process engine.
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createComputerService } from '../src/host/computer/service.js'
import { execFileSync } from 'node:child_process'
import { createTransfers } from '../../computer-runtime/broker/transfers.mjs'
import { createFakeComputer } from '../src/host/computer/providers/fake.js'

const root = resolve(import.meta.dirname, '..')
const bundle = await build({
  stdin: { resolveDir: root, contents: `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import { teamActions } from './src/client/team-core/actions.js'
    import { BotPanel, BROWSER_CSS } from './src/client/browser-pane.js'
    import { SHELL_CSS } from './src/client/styles.js'
    import { COMPUTER_CSS } from './src/client/computer-pane.js'
    document.head.appendChild(document.createElement('style')).textContent = SHELL_CSS + BROWSER_CSS + COMPUTER_CSS
    const root = createRoot(document.getElementById('root'))
    const empty = pick => pick({})
    window.show = (id, readOnly = false) => root.render(React.createElement(BotPanel, {
      key: id + readOnly, pane: { id, view: 'details' }, room: innerWidth,
      roster: { byId: {}, exchangeTurns: {}, roomsById: { [id]: {id, name: id, members: []} }, readOnly, memory: false },
      useSessions: pick => pick({ byId: {} }), useSessionStatus: pick => pick(new Map()),
      useBrowserTabs: empty, useBrowserPages: empty, useActivity: empty, useWork: empty,
      actions: teamActions({ call: window.desktop }),
    }))
    window.show('one')` },
  nodePaths: (process.env.NODE_PATH ?? '').split(delimiter).filter(Boolean),
  bundle: true, write: false, plugins: [{ name: 'unused-host-primitives', setup(builder) {
    builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'host-primitives', namespace: 'fixture' }))
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'module.exports = {}' }))
  } }], define: { 'process.env.NODE_ENV': '"production"' },
})
const home = await mkdtemp(join(tmpdir(), 'dsbot-group-ui-'))
const rt = { home, config: {}, load: async () => {}, readOnly: () => undefined, roomOf: id => ['one', 'two'].includes(id) ? { members: [] } : undefined, ctx: {} }
const files = new Map()
async function transfer(record, args) {
  const folder = join(home, record.id)
  await mkdir(folder, { recursive: true })
  const helper = request => JSON.parse(execFileSync('python3', ['-c',
    "import json,os,runpy,sys; m=runpy.run_path(sys.argv[1]); print(json.dumps(m['transfer'](json.load(sys.stdin),os.open(sys.argv[2],os.O_DIRECTORY))))",
    resolve(root, '../computer-runtime/broker/files.py'), folder], { input: JSON.stringify(request) }))
  if (!files.has(record.id)) files.set(record.id, createTransfers(helper))
  return args.operation === 'list' ? helper(args) : files.get(record.id).call(args)
}
const provider = { ...createFakeComputer(), chunkedFiles: true, files: transfer, recoverySupported: true, reconnect: async () => {}, connectionState: () => 'disconnected' }
let clockOffset = 0
const service = createComputerService(rt, provider, { now: () => Date.now() + clockOffset })
let browser
try {
  browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) })
  const page = await browser.newPage({ viewport: { width: 1500, height: 940 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
  const dialogs = []
  page.on('dialog', dialog => {
    dialogs.push(dialog.message())
    return dialog.message().includes('entire host') ? dialog.dismiss() : dialog.accept()
  })
  const firstList = Promise.withResolvers(), entered = Promise.withResolvers()
  let listCalls = 0, reconnects = 0
  await page.exposeFunction('desktop', async (endpoint, args) => {
    assert.ok(endpoint.startsWith('computer-'))
    const method = endpoint.slice('computer-'.length)
    if (method === 'group-list' && ++listCalls === 1) { entered.resolve(); await firstList.promise }
    if (method === 'reconnect') { reconnects++; return service.reconnect(args) }
    if (method === 'input') return service.humanAct(args)
    if (method === 'preview' || method === 'files') return service[method](args)
    return service.groups.command(method === 'group-list' ? 'list' : args.action, args)
  })
  await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<main id="root"></main>' }))
  await page.goto('http://localhost/')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const resources = page.getByRole('tab', { name: 'Group resources' })
  await resources.click()
  await entered.promise
  await new Promise(resolve => setTimeout(resolve, 5500))
  assert.equal(listCalls, 1, 'a slow list must not be superseded by another poll')
  firstList.resolve()
  await page.getByText('This group has no desktops yet.').waitFor()
  const add = async (name, persistent) => {
    await button('Add group desktop').click()
    await page.getByLabel('Name', { exact: true }).fill(name)
    if (persistent) await page.getByLabel('Persistent desktop').check()
    await button('Save').click()
    return page.getByRole('article', { name, exact: true })
  }
  const dev = await add('Development', true)
  await dev.getByText(/Running/).waitFor()
  const qa = await add('QA', false)
  await qa.getByText(/Stopped/).waitFor()
  await button('Edit', qa).click()
  await page.getByLabel('Name', { exact: true }).fill('Testing')
  await button('Save').click()
  const testing = page.getByRole('article', {name: 'Testing', exact: true})
  await button('Start', testing).click()
  await testing.getByText(/Running/).waitFor()
  await button('Recover desktop service', dev).click()
  assert.match(dialogs.at(-1), /entire host.*control tickets.*\nDesktops to stop: one \/ Testing\nPersistent desktops to keep running: one \/ Development/)
  assert.equal(reconnects, 0)
  if (process.env.GROUP_RESOURCES_SCREENSHOT) await page.locator('aside').screenshot({ path: process.env.GROUP_RESOURCES_SCREENSHOT })
  await button('Live desktop', dev).click()
  assert.ok(await button('Send key').isDisabled())
  const grip = await page.getByRole('separator', { name: 'Resize panel' }).boundingBox()
  const before = await page.locator('aside').boundingBox()
  await page.mouse.move(grip.x + 3, grip.y + 40)
  await page.mouse.down()
  await page.mouse.move(grip.x - 190, grip.y + 40, { steps: 8 })
  await page.mouse.up()
  assert.ok((await page.locator('aside').boundingBox()).width > Math.max(520, before.width + 120))
  const wide = await page.locator('aside').boundingBox()
  const resize = await page.getByRole('separator', { name: 'Resize panel' }).boundingBox()
  await page.mouse.move(resize.x + 3, resize.y + 40)
  await page.mouse.down()
  await page.mouse.move(wide.x + wide.width - 320, resize.y + 40)
  await page.mouse.up()
  assert.ok((await page.locator('aside').boundingBox()).width <= 330)
  assert.ok(await page.locator('.bt-group-monitor').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await button('Full screen').click()
  await page.waitForFunction(() => document.fullscreenElement?.matches('.bt-group-monitor'))
  await button('Take control').click()
  await button('Release control').waitFor()
  await button('Use snapshot control').click()
  await page.waitForFunction(() => !document.querySelector('[aria-label="Desktop key"]').parentElement.querySelector('button').disabled)
  await button('Send key').click()
  await page.getByLabel('Text to type').fill('group desktop')
  await button('Type text').click()
  await page.locator('.bt-computer-canvas:visible').click()
  const devId = (await service.groups.list('one')).resources.find(r => r.name === 'Development').id
  await page.waitForFunction(() => !document.querySelector('[aria-label="Desktop key"]').parentElement.querySelector('button').disabled)
  assert.deepEqual(provider.targets.get(devId).actions.map(x => x.type), ['key', 'text', 'click'])
  await page.getByText('Transfer files', { exact: true }).click()
  await page.getByLabel('Upload selected files').setInputFiles({ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('shared desktop') })
  const downloaded = page.waitForEvent('download')
  await button('Download').click()
  assert.equal(await readFile(await (await downloaded).path(), 'utf8'), 'shared desktop')
  await button('Exit full screen').click()
  await page.waitForFunction(() => !document.fullscreenElement)
  const back = button('Group resources')
  await back.click()
  clockOffset += 61_000
  await dev.getByText('Bot paused. Take control here, or stop the desktop to recover.').waitFor()
  const development = (await service.groups.list('one')).resources.find(r => r.id === devId)
  await service.groups.command('takeover', { roomId: 'one', resourceId: devId, expectedGeneration: development.generation })
  await button('Live desktop', testing).click()
  await button('Take control').click()
  await button('Release control').waitFor()
  await back.click()
  await button('Live desktop', dev).click()
  // A different window's fresh ticket must not revive this window's expired one.
  await button('Take control').click()
  await button('Release control').click()
  await button('Take control').waitFor()
  await back.click()
  await button('Live desktop', testing).click()
  await button('Release control').click()
  await button('Take control').waitFor()
  await back.click()
  assert.ok((await service.groups.list('one')).resources.every(r => r.controller !== 'human'))
  await button('Stop', dev).click()
  await dev.getByText(/Stopped/).waitFor()
  await button('Delete', testing).click()
  await testing.waitFor({ state: 'detached' })
  await page.evaluate(() => window.show('two'))
  await button('Rename two').waitFor()
  await resources.click()
  await page.getByText('This group has no desktops yet.').waitFor()
  await page.evaluate(() => window.show('one', true))
  await button('Rename one').waitFor()
  await resources.click()
  await dev.waitFor()
  assert.ok(await button('Add group desktop').isDisabled())
  assert.ok(await button('Delete', dev).isDisabled())
  const groupEngine = provider.groupEngine
  delete provider.groupEngine
  await page.evaluate(() => window.show('two'))
  await button('Rename two').waitFor()
  await resources.click()
  await page.getByText('Update the Computer runtime to add group desktops.').waitFor()
  assert.ok(await button('Add group desktop').isDisabled())
  provider.groupEngine = groupEngine
  provider.persistentGroups = false
  await page.evaluate(() => window.show('one'))
  await button('Rename one').waitFor()
  await resources.click()
  await button('Add group desktop').click()
  assert.ok(await page.getByLabel('Persistent desktop').isDisabled())
  await page.getByText('Persistent group desktops require a supported Docker runtime.').waitFor()
  await page.getByLabel('Name', { exact: true }).fill('Normal desktop')
  await button('Save').click()
  await page.getByRole('article', { name: 'Normal desktop', exact: true }).waitFor()
  await assert.rejects(service.groups.command('create', { roomId: 'one', name: 'Invalid', requestId: 'invalid', retention: 'persistent' }), /supported Docker/)
  await button('Add group desktop').click()
  await page.getByLabel('Name', { exact: true }).fill('Draft')
  provider.groupEngine = async () => { throw new Error('offline') }
  await page.getByText('Connect the desktop runtime to add group desktops.').waitFor()
  assert.ok(await button('Save').isDisabled())
  await button('Cancel').click()
  assert.equal((await service.groups.list('one')).resources.length, 2)
  assert.deepEqual(errors, [])
  console.log('PASS: group chat resource management, panel resizing, fullscreen, separate control tickets, snapshot input, file round trip and runtime restrictions.')
} finally {
  await browser?.close()
  await service.dispose()
  await rm(home, { recursive: true, force: true })
}
