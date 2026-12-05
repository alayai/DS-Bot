export const PROTOCOL_VERSION = 1
export const TOOL_NAMES = ['group_desktops', 'computer_status', 'computer_observe', 'computer_act', 'computer_release', 'computer_request_takeover', 'computer_files', 'computer_import', 'computer_export', 'computer_task_update', 'computer_browser_observe', 'computer_browser_act']

export function checkBrowserAction(action) {
  const fields = { open: ['type', 'url'], click: ['type', 'ref'], fill: ['type', 'ref', 'text'], back: ['type'], switch: ['type', 'tab'] }
  if (!action || !Object.hasOwn(fields, action.type) || Object.keys(action).sort().join() !== [...fields[action.type]].sort().join()) throw refused('invalid', 'Invalid browser action.')
  if (action.type === 'open') {
    let url
    try { url = new URL(action.url) } catch {}
    if (typeof action.url !== 'string' || action.url.length > 2000 || !url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw refused('invalid', 'Use an HTTP or HTTPS URL without embedded credentials.')
  }
  if (['click', 'fill'].includes(action.type) && (typeof action.ref !== 'string' || !/^[1-9]\d{0,2}$/.test(action.ref))) throw refused('invalid', 'Choose an observed browser element.')
  if (action.type === 'fill' && (typeof action.text !== 'string' || action.text.length > 4000 || action.text.includes('\0'))) throw refused('invalid', 'Use at most 4000 text characters.')
  if (action.type === 'switch' && (typeof action.tab !== 'string' || action.tab.length > 160)) throw refused('invalid', 'Choose an observed browser tab.')
  return { ...action }
}

export function refused(code, message) {
  return Object.assign(new Error(message), { code: `bot/computer-${code}` })
}

export function checkId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(value) || Object.hasOwn(Object.prototype, value)) {
    throw refused('invalid', 'Invalid Computer identifier.')
  }
  return value
}

export function checkActions(actions, frame) {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 8) {
    throw refused('invalid', 'Provide between one and eight actions.')
  }
  return actions.map(action => {
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw refused('invalid', 'Invalid action.')
    const fields = {
      click: ['type', 'x', 'y', 'button', 'count'],
      text: ['type', 'text'],
      key: ['type', 'key', 'modifiers'],
      drag: ['type', 'x', 'y', 'toX', 'toY', 'button', 'durationMs'],
      scroll: ['type', 'x', 'y', 'deltaY'],
    }
    const keys = Object.hasOwn(fields, action.type) ? fields[action.type] : undefined
    if (!keys || Object.keys(action).some(key => !keys.includes(key))) throw refused('invalid', 'Unsupported action or field.')
    if (['click', 'scroll', 'drag'].includes(action.type)) {
      if (!Number.isInteger(action.x) || !Number.isInteger(action.y)
        || action.x < 0 || action.y < 0 || action.x >= frame.width || action.y >= frame.height) {
        throw refused('invalid', 'Coordinates must be inside the observed image.')
      }
    }
    if (['click', 'drag'].includes(action.type) && action.button !== undefined && !['left', 'right', 'middle'].includes(action.button)) {
      throw refused('invalid', 'Unsupported mouse button.')
    }
    if (action.type === 'click' && action.count !== undefined && ![1, 2].includes(action.count)) throw refused('invalid', 'Click count must be one or two.')
    if (action.type === 'drag' && (!Number.isInteger(action.toX) || !Number.isInteger(action.toY)
      || action.toX < 0 || action.toY < 0 || action.toX >= frame.width || action.toY >= frame.height
      || (action.durationMs !== undefined && (!Number.isInteger(action.durationMs) || action.durationMs < 100 || action.durationMs > 2000)))) {
      throw refused('invalid', 'Drag endpoints must be inside the observation and duration between 100 and 2000 ms.')
    }
    if (action.type === 'text' && (typeof action.text !== 'string' || action.text.length < 1 || action.text.length > 4000 || action.text.includes('\0'))) {
      throw refused('invalid', 'Text must contain between one and 4000 characters without NUL.')
    }
    if (action.type === 'key' && (typeof action.key !== 'string' || !/^(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space|[a-zA-Z0-9]|F[1-9]|F1[0-2])$/.test(action.key))) {
      throw refused('invalid', 'Unsupported keyboard key.')
    }
    if (action.type === 'key' && action.modifiers !== undefined
      && (!Array.isArray(action.modifiers) || action.modifiers.length > 4 || new Set(action.modifiers).size !== action.modifiers.length
        || action.modifiers.some(key => !['Control', 'Shift', 'Alt', 'Super'].includes(key)))) {
      throw refused('invalid', 'Unsupported or duplicate key modifiers.')
    }
    if (action.type === 'scroll' && (!Number.isInteger(action.deltaY) || Math.abs(action.deltaY) > 50 || action.deltaY === 0)) {
      throw refused('invalid', 'Scroll distance must be a nonzero integer between -50 and 50 line steps.')
    }
    return { ...action }
  })
}

export function checkProvider(provider) {
  if (provider?.protocolVersion !== PROTOCOL_VERSION
    || !['inspect', 'start', 'stop', 'observe', 'perform', 'revoke'].every(name => typeof provider[name] === 'function')) {
    throw refused('provider-unavailable', 'A compatible Computer provider is required.')
  }
  return provider
}

// The first protocol supports unscaled PNG frames only. No implicit coordinate conversion.
export function checkFrame(frame) {
  const data = frame?.data
  if (!Buffer.isBuffer(data) || data.length < 33 || data.length > 8 * 1024 * 1024
    || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
    || data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') {
    throw refused('observation-unavailable', 'The provider did not return a bounded PNG frame.')
  }
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16_777_216
    || width !== frame.width || height !== frame.height) {
    throw refused('observation-unavailable', 'The screenshot dimensions do not match its coordinate space.')
  }
  return { data, width, height, mediaType: 'image/png' }
}
