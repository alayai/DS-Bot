// Images for text-only models. Every model may take images; before a Session request
// reaches a model that cannot read them, each image becomes text from a vision model.
// Texts are kept per attachment, so later requests repeat the same words and the
// prompt cache still hits.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { OCR_CACHE_MAX, OCR_PROMPT, OCR_RETRY_MS, OCR_TIMEOUT_MS } from './constants.js'
import { replaceFile } from './files.js'
import { assembleLlmStream } from './models.js'
import { splitRef } from './text.js'

const IMAGE_MODEL = /^gpt-image(?:-|$)/i
// The Images API rejects `prompt` above this many characters.
const IMAGE_PROMPT_MAX = 32_000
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

/** Prompt text for an image model. Chat history stays text; image bytes are not replayed.
 *  The newest turn is the drawing request, so it is kept and older turns are dropped
 *  until the text fits the API limit. The image turn compresses before it uses this. */
export function imageModelPrompt(options) {
  const { system, turns } = imagePromptParts(options)
  return fitImagePrompt(system, turns)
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
    if (text === '') continue
    const speaker = message.role === 'assistant' ? '助手' : message.role === 'user' ? '用户' : message.role
    turns.push(`${speaker}：${text}`)
  }
  return { system, turns }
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
    if (budget > 0) {
      const head = take(system, budget, false)
      parts.push(head)
      room -= head.length + between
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
  const ocrPending = new Map()
  const ocrFailed = new Map()

  const liveImages = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'image' && !block.offloaded)

  const liveFiles = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'file')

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
    if (failed && Date.now() - failed.at < OCR_RETRY_MS) return null
    if (!ocrPending.has(id)) {
      ocrPending.set(id, readImage(attachment, sessionId).then((reading) => {
        ocrCache.set(id, reading)
        ocrFailed.delete(id)
        saveOcr()
        return reading
      }, (error) => {
        rt.warn('ds-bot: could not read image %s: %s', id, error)
        ocrFailed.set(id, { at: Date.now() })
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
      const timeout = AbortSignal.timeout(120000)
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
        const whole = joinPrompt([system, ...turns])
        let prompt = whole.length > IMAGE_PROMPT_MAX ? await compressBrief(system, turns, options.sessionId, signal) : whole
        if (prompt === undefined || prompt === '') prompt = fitImagePrompt(system, turns)
        if (prompt.length > IMAGE_PROMPT_MAX) prompt = take(prompt, IMAGE_PROMPT_MAX, true)
        if (prompt === '') throw new Error('An image prompt is required')
        const response = await fetch(`${baseURL}/images/generations`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: options.model, prompt, output_format: 'png' }),
          signal,
        })
        const raw = await response.text()
        let payload
        try { payload = JSON.parse(raw) } catch { payload = undefined }
        if (!response.ok) {
          const message = payload?.error?.message ?? payload?.message ?? raw.slice(0, 300)
          throw Object.assign(new Error(String(message).replaceAll(key, '<redacted>')), { status: response.status })
        }
        const image = payload?.data?.[0]
        const encoded = image?.b64_json
        if (typeof encoded !== 'string' || !encoded.length) throw new Error('Image API returned no image')
        signal.throwIfAborted()
        const session = ctx.sessions?.get?.(options.sessionId)
        const cwd = session?.header?.cwd
        const dir = typeof cwd === 'string' && cwd !== '' ? join(cwd, 'generated-images') : join(home, 'generated-images')
        const file = join(dir, `${randomUUID()}.png`)
        await mkdir(dir, { recursive: true })
        await writeFile(file, Buffer.from(encoded, 'base64'), { signal })
        const text = imageReplyText(image.revised_prompt, file)
        const usage = payload?.usage ?? {}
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
    if (options.sessionId === undefined || rt.ownRequest(options) || !(incoming.some(liveImages) || incoming.some(liveFiles))) return next()
    return (async function* imagesAsTextOrPass() {
      await rt.load()
      const hinted = withFileHints(incoming, isTeamSession(options.sessionId))
      // `next` cannot take new messages, so a rewritten request starts over. Its
      // file blocks are already followed by their hints and its converted
      // images are text, so this listener lets that request through untouched.
      if (rt.roomOf(options.sessionId) !== undefined || await readsImages(options.provider, options.model) || !hinted.some(liveImages)) {
        yield* hinted === incoming ? next() : ctx.llm.stream({ ...options, messages: hinted })
        return
      }
      yield* ctx.llm.stream({ ...options, messages: await withImagesAsText(hinted, options.sessionId) })
    })()
  })

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !agent?.session || !rt.isBotSession(agent.id) || rt.readOnly() !== undefined) return
    const beforeSeq = agent.session.seq
    setImmediate(() => {
      void (async () => {
        try {
          if (!ctx.sessions.messageProjections.some(projection => projection.type === 'image/offload')) return
          const targets = offloadTargets(agent.session, beforeSeq)
          if (targets.length === 0) return
          agent.session.append('image/offload', { targets })
          await ctx.sessions.flush(agent.session)
        } catch (error) {
          rt.warn('ds-bot: old images for %s not offloaded: %s', agent.id, error)
        }
      })()
    })
  })

  Object.assign(rt, { imagesForGroup })
}
