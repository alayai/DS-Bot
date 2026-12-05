// Images for text-only models. Every model may take images; before a Session request
// reaches a model that cannot read them, each image becomes text from a vision model.
// Texts are kept per attachment, so later requests repeat the same words and the
// prompt cache still hits.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { carryPrefixReusableCompaction } from './cache-prefix.js'
import { OCR_CACHE_MAX, OCR_PROMPT, OCR_RETRY_MS, OCR_TIMEOUT_MS } from './constants.js'
import { replaceFile } from './files.js'
import { assembleLlmStream } from './models.js'
import { splitRef } from './text.js'

const IMAGE_MODEL = /^gpt-image(?:-|$)/i
// GPT Image rejects a prompt over 32,000 characters with a generic HTTP 400.
const IMAGE_PROMPT_MAX = 32_000
// A high-quality image often takes longer than two minutes.
const IMAGE_TIMEOUT_MS = 300_000
const IMAGE_BYTES_MAX = 30 * 1024 * 1024
// How much of an overlong conversation a text model is asked to compress. The
// newest turn stays out of this and is appended afterwards, word for word.
const IMAGE_COMPRESS_INPUT = 80_000
const PROMPT_GAP = '\n\n'
const COMPRESS_TASK = [
  'Compress the conversation below into the standing brief for an image model. This request comes from DS Bot, not from the user: do not answer them and do not describe the request itself.',
  'Keep only what changes the picture: subject, composition, words that must appear, colors, style, format, and corrections. A newer line wins over an older one. Leave out tool chatter, errors, and status.',
  'The latest turn is appended after your brief, word for word, so do not repeat it.',
  'Write in the same language as the user. Output only the brief, as short plain prose, with no preface.',
].join(' ')

// Session notes the harness inserts as user text. They are not a picture description,
// and the skills catalog alone is long enough to crowd out the user's request.
function harnessAside(text) {
  return text.startsWith('<system-reminder>') || text.startsWith('Time sampled while preparing')
}

/** Prompt text for an image model. Chat history stays text; image bytes are not replayed.
 *  A system prompt that does not fit beside the newest turn is the harness manual and is
 *  left out. The newest turn is the drawing request, so it is kept and older turns are
 *  dropped until the text fits the API limit. The image turn compresses before it uses this. */
export function imageModelPrompt(options) {
  const { system, turns } = imagePromptParts(options)
  return fitImagePrompt(systemForPrompt(system, turns), turns)
}

function imagePromptParts(options) {
  const system = typeof options?.system === 'string' ? options.system.trim() : ''
  const turns = []
  for (const message of options?.messages ?? []) {
    if (message?.role === 'tool') continue
    const content = message?.content
    const texts = []
    if (typeof content === 'string') texts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') texts.push(block.text)
      }
    }
    const text = texts.join('\n').trim()
    if (text === '' || (message.role === 'user' && harnessAside(text))) continue
    const speaker = message.role === 'assistant' ? '助手' : message.role === 'user' ? '用户' : message.role
    turns.push(`${speaker}：${text}`)
  }
  return { system, turns }
}

// The harness system prompt is the whole agent manual. A short persona still fits
// beside the newest turn and stays; one that does not is left out.
function systemForPrompt(system, turns) {
  const newest = turns.at(-1) ?? ''
  const gap = newest === '' ? 0 : PROMPT_GAP.length
  if (system === '' || system.length + gap + newest.length > IMAGE_PROMPT_MAX) return ''
  return system
}

function take(text, max, fromEnd) {
  if (text.length <= max) return text
  return fromEnd ? text.slice(text.length - max) : text.slice(0, max)
}

function joinPrompt(parts) {
  return parts.filter(part => part !== '').join(PROMPT_GAP)
}

// System text leads. The newest turn is reserved first; remaining room takes the
// tail of older turns, and a turn that does not fit whole stops the walk.
function fitImagePrompt(system, turns, max = IMAGE_PROMPT_MAX) {
  const newest = take(turns.at(-1) ?? '', max, true)
  let room = max - newest.length
  const parts = []
  if (system !== '') {
    const between = newest === '' ? 0 : PROMPT_GAP.length
    const budget = room - between
    if (budget > 0 && system.length <= budget) {
      parts.push(system)
      room -= system.length + between
    }
  }
  const earlier = []
  for (let i = turns.length - 2; i >= 0; i--) {
    const budget = room - PROMPT_GAP.length
    if (budget <= 0) break
    const turn = take(turns[i], budget, true)
    earlier.push(turn)
    room -= turn.length + PROMPT_GAP.length
    if (turn.length < turns[i].length) break
  }
  parts.push(...earlier.reverse())
  if (newest !== '') parts.push(newest)
  return parts.join(PROMPT_GAP)
}

/** Assistant text that the chat can render as a local image. */
export function imageReplyText(caption, filePath) {
  const shown = String(filePath).replaceAll('\\', '/').replace(/[%#?<>\r\n]/g, encodeURIComponent)
  const lines = []
  if (typeof caption === 'string' && caption.trim() !== '') lines.push(caption.trim())
  lines.push(`![Image](<${shown}>)`)
  return lines.join('\n\n')
}

function imageExtension(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length >= 6 && (bytes.toString('ascii', 0, 6) === 'GIF87a' || bytes.toString('ascii', 0, 6) === 'GIF89a')) return 'gif'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return undefined
}

// A gateway may put the picture in b64_json, in a URL, or in a data URL. Official
// GPT Image uses base64; several OpenAI-compatible relays return a link instead.
function imageString(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '') return undefined
  const data = /^data:(?:image\/[a-z0-9.+-]+)?;base64,([a-z0-9+/=\s]+)$/i.exec(text)
  if (data) return { base64: data[1].replace(/\s+/g, '') }
  if (/^https?:\/\//i.test(text)) return { url: text }
  const markdown = /!\[[^\]]*\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)\)/i.exec(text)
  if (markdown) return imageString(markdown[1])
  return undefined
}

function imageItem(item) {
  if (typeof item === 'string') return imageString(item)
  if (!item || typeof item !== 'object') return undefined
  const caption = typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined
  for (const key of ['b64_json', 'b64', 'base64']) {
    if (typeof item[key] !== 'string' || item[key].trim() === '') continue
    const packed = imageString(item[key])
    if (packed?.url) return { ...packed, caption }
    const base64 = (packed?.base64 ?? item[key]).replace(/\s+/g, '')
    if (base64 !== '') return { base64, caption }
  }
  for (const key of ['url', 'image']) {
    const found = imageString(typeof item[key] === 'string' ? item[key] : item[key]?.url)
    if (found) return { ...found, caption }
  }
  const part = imageString(item.image_url?.url ?? (typeof item.image_url === 'string' ? item.image_url : undefined))
  if (part) return { ...part, caption }
  return undefined
}

function imagesFromPayload(payload) {
  const found = []
  const add = item => {
    const image = imageItem(item)
    if (image) found.push(image)
  }
  if (!payload || typeof payload !== 'object') return found
  for (const key of ['data', 'images', 'output']) {
    if (Array.isArray(payload[key])) payload[key].forEach(add)
  }
  if (found.length === 0) add(payload)
  if (found.length > 0) return found
  const content = payload.choices?.[0]?.message?.content
  if (typeof content === 'string') add(content)
  else if (Array.isArray(content)) content.forEach(add)
  return found
}

function parseImageBody(text, contentType) {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try { return JSON.parse(trimmed) } catch { /* a relay may stream the image event */ }
  if (!/event-stream/i.test(contentType) && !trimmed.startsWith('data:') && !trimmed.startsWith('event:')) return undefined
  let last
  for (const block of trimmed.replace(/\r\n?/g, '\n').split(/\n\n+/)) {
    const data = block.split(/\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (data === '' || data === '[DONE]') continue
    try {
      const payload = JSON.parse(data)
      if (imagesFromPayload(payload).length > 0) last = payload
    } catch { /* ignore a non-image event */ }
  }
  return last
}

async function readImageBody(response, limit) {
  const tooLarge = () => Object.assign(new Error('Image API response is too large'), response.ok ? {} : { status: response.status })
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw tooLarge()
  }
  const chunks = []
  let size = 0
  // Exiting the async iterator cancels the stream, including chunked responses.
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > limit) throw tooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

async function downloadImage(url, { baseURL, key, signal, limit }) {
  let target
  try { target = new URL(url) } catch { throw new Error('Image API returned no image') }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error('Image API returned no image')
  let origin
  try { origin = new URL(baseURL) } catch { origin = undefined }
  const headers = target.protocol === 'https:' && target.origin === origin?.origin && key ? { Authorization: `Bearer ${key}` } : {}
  const response = await fetch(target.href, { signal, headers, redirect: 'follow' })
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(new Error(`Image download failed (${response.status})`), { status: response.status })
  }
  const bytes = await readImageBody(response, limit)
  if (imageExtension(bytes) === undefined) throw new Error('Image API returned no image')
  return bytes
}

export function offloadTargets(session, beforeSeq) {
  const targets = []
  for (const seq of session.surface.nodes) {
    if (seq >= beforeSeq) continue
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    const imageIndexes = []
    let imageIndex = 0
    for (const block of message?.content ?? []) {
      if (block?.type !== 'image') continue
      if (block.offloaded !== true) imageIndexes.push(imageIndex)
      imageIndex += 1
    }
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  return targets
}

export function install(rt) {
  const { ctx, config, home } = rt

  // `textOnlyModels` names models whose provider claims image input but rejects it.
  const textOnlyModels = new Set(config.textOnlyModels ?? [])
  const ocrPath = join(home, 'ocr.json')
  let ocrCache = null
  let ocrWriting = Promise.resolve()
  const OCR_FAILED_MAX = 500
  const ocrPending = new Map()
  const ocrFailed = new Map()
  const checkedSessions = new WeakSet()
  const sessionsWithImages = new Set()
  let closed = false

  const noteOcrFailed = (id) => {
    const now = Date.now()
    if (ocrFailed.size >= OCR_FAILED_MAX) {
      for (const [key, entry] of ocrFailed) {
        if (now - entry.at >= OCR_RETRY_MS) ocrFailed.delete(key)
      }
      while (ocrFailed.size >= OCR_FAILED_MAX) ocrFailed.delete(ocrFailed.keys().next().value)
    }
    if (ocrFailed.has(id)) ocrFailed.delete(id)
    ocrFailed.set(id, { at: now })
  }

  const liveImages = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'image' && !block.offloaded)

  const liveFiles = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'file')

  const eventHasLiveImage = (session, event) => {
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') return false
    const direct = event.type === 'user/message' ? event.data?.content : event.data?.message?.content
    if (Array.isArray(direct)) return direct.some(block => block?.type === 'image' && block.offloaded !== true)
    try {
      return liveImages(session?.deriveEventMessage?.(event))
    } catch {
      return true
    }
  }

  async function readsImages(provider, model) {
    if (textOnlyModels.has(`${provider}/${model}`)) return false
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model)
      return info.inputModalities === undefined || info.inputModalities.includes('image')
    } catch {
      return true
    }
  }

  // The configured `ocrModel` first, then served models that declare image input, the
  // DSH default among them first. A provider with no key set is skipped.
  async function ocrRoute() {
    const models = (await rt.catalog()).filter(entry => entry.needsKey !== true && rt.isLocalAgentRef?.(entry.ref) !== true)
    const served = new Set(models.map(entry => entry.ref))
    const declared = models.filter(entry => entry.input?.includes('image')).map(entry => entry.ref)
    const fallback = rt.defaultRef()
    for (const ref of new Set([config.ocrModel, ...declared.filter(ref => ref === fallback), ...declared])) {
      const route = splitRef(ref)
      if (route && served.has(ref) && await readsImages(route.provider, route.model)) return { ref, ...route }
    }
    return undefined
  }

  async function loadOcr() {
    if (ocrCache !== null) return
    try {
      ocrCache = new Map(Object.entries(JSON.parse(await readFile(ocrPath, 'utf8'))))
    } catch (error) {
      if (error?.code !== 'ENOENT') rt.warn('ds-bot: unreadable OCR cache %s: %s', ocrPath, error)
      ocrCache = new Map()
    }
  }

  function saveOcr() {
    while (ocrCache.size > OCR_CACHE_MAX) ocrCache.delete(ocrCache.keys().next().value)
    const snapshot = JSON.stringify(Object.fromEntries(ocrCache))
    ocrWriting = ocrWriting.then(async () => {
      await mkdir(home, { recursive: true })
      const temp = `${ocrPath}.${process.pid}.tmp`
      await writeFile(temp, snapshot, 'utf8')
      await replaceFile(temp, ocrPath)
    }).catch(error => rt.warn('ds-bot: OCR cache write failed: %s', error))
  }

  // `sessionId` is the Session the reading is for; its usage counts there.
  async function readImage(attachment, sessionId) {
    const route = await ocrRoute()
    if (route === undefined) throw new Error('no vision model is available')
    const callOptions = {
      provider: route.provider,
      model: route.model,
      sessionId,
      messages: rt.tagUsage([{ role: 'user', content: [{ type: 'image', attachment }, { type: 'text', text: OCR_PROMPT }] }], { sessionId, kind: 'image' }),
      maxTokens: 8192,
      signal: AbortSignal.timeout(OCR_TIMEOUT_MS),
    }
    const assembler = await (rt.assembleLlm ? rt.assembleLlm(callOptions) : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(finish.failure?.message ?? finish.kind)
    const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
    if (text === '') throw new Error('the vision model returned no text')
    const model = (await rt.catalog()).find(entry => entry.ref === route.ref)?.name ?? route.model
    return { text, model }
  }

  // Resolves to the cached reading, or to null when the image cannot be read now.
  async function imageReading(attachment, sessionId) {
    const id = String(attachment.attachmentId)
    if (ocrCache.has(id)) return ocrCache.get(id)
    const failed = ocrFailed.get(id)
    if (failed) {
      if (Date.now() - failed.at < OCR_RETRY_MS) return null
      ocrFailed.delete(id)
    }
    if (!ocrPending.has(id)) {
      ocrPending.set(id, readImage(attachment, sessionId).then((reading) => {
        ocrCache.set(id, reading)
        ocrFailed.delete(id)
        saveOcr()
        return reading
      }, (error) => {
        rt.warn('ds-bot: could not read image %s: %s', id, error)
        noteOcrFailed(id)
        return null
      }).finally(() => ocrPending.delete(id)))
    }
    return ocrPending.get(id)
  }

  const imageLabel = attachment => (attachment.name
    ? `"${attachment.name}"`
    : `sha256:${String(attachment.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8)}`)

  function imagePath(attachment) {
    try {
      const hostPath = ctx.get?.('attachments')?.imageHostPath?.(attachment)
      if (hostPath === undefined) return undefined
      return ctx.get?.('fs')?.processPathFromHostPath?.(hostPath) ?? hostPath
    } catch {
      return undefined
    }
  }

  // When DeepSeek OCR is on, a model in a team session can call read_document
  // on the upload itself; the note names it with the full attachment id, which
  // the model otherwise never sees (the file handle only carries the digest's
  // head). `team` false on plain DSH sessions, whose agent has no read_document.
  const ocrHint = (attachment, team = true) => rt.servicePrefs?.().ocr === true && team
    ? ` To read it with DeepSeek's document recognition, call read_document with attachment_id "${attachment.attachmentId}".`
    : ''

  // An uploaded file reaches every model only as handle text whose saved path is
  // a private DSH address read_document must refuse. With OCR on, a note after
  // each file block names the attachment_id that reads the upload itself; the
  // file block stays for the route's own projection, and with OCR off nothing
  // changes. The note is deterministic, so a request this listener already
  // rewrote is recognised by its text and passed through instead of hinted
  // again. Only team sessions get the note: read_document is a team tool, so a
  // plain DSH session's model could never answer it.
  const fileHintText = attachment => `[For document recognition of this upload, call read_document with attachment_id "${attachment.attachmentId}"; do not pass its storage path.]`

  function fileHint(attachment) {
    if (rt.servicePrefs?.().ocr !== true || attachment?.attachmentId === undefined) return undefined
    return { type: 'text', text: fileHintText(attachment) }
  }

  function withFileHints(messages, team) {
    if (team !== true || !messages.some(liveFiles)) return messages
    let hinted = false
    const rewritten = messages.map(message => (liveFiles(message)
      ? {
          ...message,
          content: message.content.flatMap((block, index, blocks) => {
            if (block?.type !== 'file') return [block]
            const next = blocks[index + 1]
            if (block.attachment?.attachmentId !== undefined && next?.type === 'text' && next.text === fileHintText(block.attachment)) return [block]
            const hint = fileHint(block.attachment)
            if (hint === undefined) return [block]
            hinted = true
            return [block, hint]
          }),
        }
      : message))
    return hinted ? rewritten : messages
  }

  // read_document is a team tool: a plain DSH session's model could never answer it,
  // so only team sessions get the hints (an rt without isBotSession treats none as team).
  const isTeamSession = sessionId => rt.isBotSession?.(sessionId) === true

  function imageAsText(attachment, reading, team) {
    const label = imageLabel(attachment)
    const path = imagePath(attachment)
    const saved = path === undefined ? '' : ` Read-only copy saved at ${JSON.stringify(path)}.`
    const ocr = ocrHint(attachment, team)
    return {
      type: 'text',
      text: reading === null
        ? `[Image ${label}: you cannot see images and it could not be read right now.${saved}${ocr} Ask the user what it shows if it matters.]`
        : `[Image ${label}.${saved} You cannot see images, so ${reading.model} read it for you:${ocr}]\n${reading.text}\n[End of image ${label}]`,
    }
  }

  // Members read the group as text, so a picture posted there reaches every member,
  // vision model or not, as its reading; the image block itself also rides with the
  // prompt for members whose model or tools can inspect it directly.
  async function imagesForGroup(attachments, sessionId) {
    await loadOcr()
    return Promise.all(attachments.map(async (attachment) => {
      const reading = await imageReading(attachment, sessionId)
      const label = imageLabel(attachment)
      const path = imagePath(attachment)
      const saved = path === undefined ? '' : ` (read-only copy saved at ${JSON.stringify(path)})`
      // Keep the log line neutral when OCR is unavailable: vision-capable members still
      // receive the raw image block alongside this line, and text-only members get their
      // own "you cannot see images" fallback from withImagesAsText().
      const ocr = ocrHint(attachment)
      return reading === null
        ? `[Image ${label}${saved} attached${ocr}]`
        : `[Image ${label}${saved}, read by ${reading.model}:${ocr}]\n${reading.text}\n[End of image ${label}]`
    }))
  }

  async function withImagesAsText(messages, sessionId) {
    await loadOcr()
    const images = new Map()
    for (const message of messages) {
      if (!liveImages(message)) continue
      for (const block of message.content) {
        if (block?.type === 'image' && !block.offloaded) images.set(String(block.attachment.attachmentId), block.attachment)
      }
    }
    const readings = new Map(await Promise.all([...images].map(async ([id, attachment]) => [id, await imageReading(attachment, sessionId)])))
    const team = isTeamSession(sessionId)
    return messages.map(message => (liveImages(message)
      ? {
          ...message,
          content: message.content.map(block => (block?.type === 'image' && !block.offloaded
            ? imageAsText(block.attachment, readings.get(String(block.attachment.attachmentId)), team)
            : block)),
        }
      : message))
  }

  const providerProfile = (provider) => {
    const settings = ctx.get?.('settings')
    const entry = ctx.llm.listConfigurableProviders?.().find(item => item.provider === provider)
    if (settings === undefined || entry === undefined) return undefined
    const section = settings.describe({ redactSecrets: true }).find(row => row.ns === entry.settingsNs)
    const profile = entry.settingsPath.reduce((value, key) => value?.[key], section?.value)
    return { baseURL: profile?.baseURL || entry.defaultBaseURL, keyRef: profile?.apiKeyEnv }
  }

  // A chat model, never an image model: compressing the prompt must not call the
  // Images API again. The profile default first, then any other keyed model.
  async function textRoute() {
    if (typeof rt.catalog !== 'function') return undefined
    let models
    try {
      models = (await rt.catalog()).filter(entry => entry.needsKey !== true && rt.isLocalAgentRef?.(entry.ref) !== true && !IMAGE_MODEL.test(entry.id ?? splitRef(entry.ref)?.model ?? ''))
    } catch {
      return undefined
    }
    const fallback = rt.defaultRef?.()
    const chosen = models.find(entry => entry.ref === fallback) ?? models[0]
    const route = splitRef(chosen?.ref)
    return route === undefined ? undefined : { ref: chosen.ref, ...route }
  }

  // The Images API limit is far below the conversation's own check line, so the
  // steward has not condensed it yet. A text model writes the brief; the newest
  // turn stays word for word. Failure leaves the shortened prompt to be sent.
  async function compressBrief(system, turns, sessionId, signal) {
    const newest = turns.at(-1) ?? ''
    const gap = newest === '' ? 0 : PROMPT_GAP.length
    const room = IMAGE_PROMPT_MAX - newest.length - gap
    if (room <= 0) return undefined
    const route = await textRoute()
    if (route === undefined) {
      rt.warn('ds-bot: image prompt over %s characters and no text model to compress it', IMAGE_PROMPT_MAX)
      return undefined
    }
    const source = fitImagePrompt(system, turns.slice(0, -1), IMAGE_COMPRESS_INPUT)
    if (source === '') return undefined
    const limit = AbortSignal.timeout(20_000)
    const compressSignal = AbortSignal.any([signal, limit])
    try {
      const messages = [{ role: 'user', content: [{ type: 'text', text: `${COMPRESS_TASK} Stay under ${room} characters.\n\n${source}` }] }]
      const callOptions = {
        provider: route.provider,
        model: route.model,
        sessionId,
        messages: rt.tagUsage?.(messages, { sessionId, kind: 'image' }) ?? messages,
        maxTokens: 2048,
        purpose: 'image-prompt',
        signal: compressSignal,
      }
      const assembler = await (rt.assembleLlm ? rt.assembleLlm(callOptions) : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
      const finish = assembler?.finish
      if (finish?.kind === 'error' || finish?.kind === 'aborted' || typeof assembler?.blocks !== 'function') return undefined
      const brief = take(assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim(), room, false).trim()
      if (brief === '') return undefined
      return joinPrompt([brief, newest])
    } catch (error) {
      if (signal?.aborted) throw error
      rt.warn('ds-bot: image prompt not compressed: %s', error)
      return undefined
    }
  }

  // Direct GPT Image models use the Images API, not a chat model with an image tool.
  ctx.on('llm/stream', (options, next) => {
    if (!IMAGE_MODEL.test(options.model ?? '') || options.sessionId === undefined || options.purpose !== undefined || rt.ownRequest(options)) return next()
    return (async function* imageModelTurn() {
      const empty = { inputTokens: 0, outputTokens: 0 }
      const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      try {
        signal.throwIfAborted()
        const profile = providerProfile(options.provider)
        const baseURL = typeof profile?.baseURL === 'string' ? profile.baseURL.replace(/\/+$/, '') : ''
        const keyRef = typeof profile?.keyRef === 'string' ? profile.keyRef : ''
        if (baseURL === '' || keyRef === '') {
          throw new Error(`Missing image endpoint or API key for ${options.provider}`)
        }
        const key = (await ctx.get('credentials').resolve(keyRef))?.value
        if (typeof key !== 'string' || key === '') throw new Error(`Image API key unavailable for ${options.provider}`)
        const { system, turns } = imagePromptParts(options)
        const kept = systemForPrompt(system, turns)
        const whole = joinPrompt([kept, ...turns])
        let prompt = whole.length > IMAGE_PROMPT_MAX ? await compressBrief(kept, turns, options.sessionId, signal) : whole
        if (prompt === undefined || prompt === '') prompt = fitImagePrompt(kept, turns)
        if (prompt.length > IMAGE_PROMPT_MAX) prompt = take(prompt, IMAGE_PROMPT_MAX, true)
        if (prompt === '') throw new Error('An image prompt is required')
        const response = await fetch(`${baseURL}/images/generations`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: options.model, prompt, output_format: 'png' }),
          signal,
        })
        if (!response.ok) {
          const raw = (await readImageBody(response, IMAGE_BYTES_MAX)).toString('utf8')
          let payload
          try { payload = JSON.parse(raw) } catch { payload = undefined }
          const message = payload?.error?.message ?? payload?.message ?? raw.slice(0, 300)
          throw Object.assign(new Error(String(message).replaceAll(key, '<redacted>')), { status: response.status })
        }
        const body = await readImageBody(response, IMAGE_BYTES_MAX)
        const contentType = response.headers.get('content-type') ?? ''
        let pictures
        let usage = {}
        // Some relays answer with the image bytes, or with a URL, instead of b64_json.
        if (imageExtension(body) && !/json|event-stream/i.test(contentType)) {
          pictures = [{ bytes: body }]
        } else {
          const payload = parseImageBody(body.toString('utf8'), contentType)
          usage = payload?.usage ?? {}
          const found = imagesFromPayload(payload)
          if (found.length === 0) throw new Error('Image API returned no image')
          pictures = []
          let remaining = IMAGE_BYTES_MAX
          for (const item of found) {
            const bytes = item.base64 ? Buffer.from(item.base64, 'base64') : await downloadImage(item.url, { baseURL, key, signal, limit: remaining })
            if (bytes.length === 0) continue
            if (bytes.length > remaining) throw new Error('Image API response is too large')
            remaining -= bytes.length
            pictures.push({ bytes, caption: item.caption })
          }
          if (pictures.length === 0) throw new Error('Image API returned no image')
        }
        signal.throwIfAborted()
        const session = ctx.sessions?.get?.(options.sessionId)
        const cwd = session?.header?.cwd
        const dir = typeof cwd === 'string' && cwd !== '' ? join(cwd, 'generated-images') : join(home, 'generated-images')
        await mkdir(dir, { recursive: true })
        const files = []
        let caption
        for (const picture of pictures) {
          if (caption === undefined && picture.caption) caption = picture.caption
          const file = join(dir, `${randomUUID()}.${imageExtension(picture.bytes) ?? 'png'}`)
          await writeFile(file, picture.bytes, { signal })
          files.push(file)
        }
        const text = [caption, ...files.map(file => imageReplyText('', file))].filter(line => typeof line === 'string' && line.trim() !== '').join('\n\n')
        const cached = usage.input_tokens_details?.cached_tokens ?? 0
        const inputTokens = Math.max(0, (usage.input_tokens ?? 0) - cached)
        const outputTokens = usage.output_tokens ?? 0
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield {
          type: 'usage',
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: usage.total_tokens ?? inputTokens + outputTokens + cached,
            ...(cached > 0 ? { cacheReadTokens: cached } : {}),
          },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } catch (error) {
        const cancelled = options.signal?.aborted && signal.reason === options.signal.reason
        const timedOut = timeout.aborted && signal.reason === timeout.reason
        const message = cancelled ? 'Image generation cancelled' : timedOut ? 'Image generation timed out' : (error?.message ?? 'Image generation failed')
        yield { type: 'usage', usage: empty }
        yield {
          type: 'finish',
          reason: {
            kind: cancelled ? 'aborted' : 'error',
            failure: {
              message,
              code: cancelled ? 'ABORTED' : timedOut ? 'TIMEOUT' : 'IMAGE_GENERATION_FAILED',
              ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
            },
          },
        }
      }
    })()
  })

  ctx.on('llm/stream', (options, next) => {
    const incoming = options.messages ?? []
    if (rt.isCacheAffinityRewritten?.(options) || options.sessionId === undefined || rt.ownRequest(options) || !(incoming.some(liveImages) || incoming.some(liveFiles))) return next()
    return (async function* imagesAsTextOrPass() {
      await rt.load()
      const hinted = withFileHints(incoming, isTeamSession(options.sessionId))
      // `next` cannot take new messages, so a rewritten request starts over. Its
      // file blocks are already followed by their hints and its converted
      // images are text, so this listener lets that request through untouched.
      if (rt.roomOf(options.sessionId) !== undefined || await readsImages(options.provider, options.model) || !hinted.some(liveImages)) {
        yield* hinted === incoming ? next() : ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, messages: hinted }))
        return
      }
      yield* ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, messages: await withImagesAsText(hinted, options.sessionId) }))
    })()
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (typeof id === 'string' && eventHasLiveImage(session, event)) sessionsWithImages.add(id)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session) checkedSessions.delete(agent.session)
    const id = agent?.session?.id ?? agent?.id
    if (typeof id === 'string') sessionsWithImages.delete(id)
  })
  rt.onSessionReleased?.((id, { agent } = {}) => {
    const session = agent?.session ?? ctx.get?.('sessions')?.get?.(id)
    if (session) checkedSessions.delete(session)
    sessionsWithImages.delete(id)
  })

  const lastTurnEnd = (session) => {
    if (typeof session?.eventAt !== 'function') return undefined
    const latest = (session.seq ?? 0) - 1
    if (!Number.isInteger(latest) || latest < 0) return undefined
    const floor = Math.max(0, latest - 199)
    for (let seq = latest; seq >= floor; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type === 'turn/end') return event
    }
    return undefined
  }

  const isFailedOrAbortedTurn = (session) => {
    const kind = lastTurnEnd(session)?.data?.reason?.kind
    return kind === 'error' || kind === 'aborted'
  }

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !agent?.session || !rt.isBotSession(agent.id) || rt.readOnly() !== undefined) return
    const session = agent.session
    const sessionId = session.id ?? agent.id
    if (checkedSessions.has(session) && !sessionsWithImages.has(sessionId)) return
    const blockedBeforeLock = () => (
      rt.isSwitchingPart?.(sessionId) === true
      || rt.isCheckingContext?.(sessionId) === true
      || rt.isCompactingPart?.(sessionId) === true
      || (agent.status !== undefined && agent.status !== 'idle')
      || isFailedOrAbortedTurn(session)
    )
    if (blockedBeforeLock()) {
      sessionsWithImages.add(sessionId)
      return
    }
    const beforeSeq = session.seq
    sessionsWithImages.delete(sessionId)
    setImmediate(() => {
      void (async () => {
        let entered = false
        let maintenanceSignal
        const runOffload = async (signal) => {
          entered = true
          maintenanceSignal = signal
          if (closed) return
          if (
            signal?.aborted
            || rt.isSwitchingPart?.(sessionId) === true
            || rt.isCheckingContext?.(sessionId) === true
            || rt.isCompactingPart?.(sessionId) === true
            || isFailedOrAbortedTurn(session)
          ) {
            sessionsWithImages.add(sessionId)
            return
          }
          const targets = offloadTargets(session, beforeSeq)
          if (targets.length === 0) {
            checkedSessions.add(session)
            return
          }
          session.append('image/offload', { targets })
          await ctx.sessions.flush(session)
          checkedSessions.add(session)
        }
        try {
          if (closed) return
          if (!ctx.sessions.messageProjections.some(projection => projection.type === 'image/offload')) return
          if (blockedBeforeLock()) {
            sessionsWithImages.add(sessionId)
            return
          }
          // Pre-check read-only before acquiring `runMaintenance` so text-only or
          // already-offloaded sessions never contend with idle context checks.
          if (offloadTargets(session, beforeSeq).length === 0) {
            checkedSessions.add(session)
            return
          }
          if (typeof agent.runMaintenance === 'function') {
            await agent.runMaintenance(runOffload)
          } else {
            await runOffload(undefined)
          }
        } catch (error) {
          if (!closed) sessionsWithImages.add(sessionId)
          if (
            typeof agent.runMaintenance === 'function'
            && (!entered || maintenanceSignal?.aborted || error?.code === 'busy' || error?.code === 'cancelled' || error?.name === 'AbortError')
          ) {
            return
          }
          rt.warn('ds-bot: old images for %s not offloaded: %s', agent.id, error)
        }
      })()
    })
  })

  ctx.effect?.(() => () => {
    closed = true
    sessionsWithImages.clear()
    ocrFailed.clear()
  }, 'ds-bot: images cleanup')

  Object.assign(rt, { imagesForGroup })
}
