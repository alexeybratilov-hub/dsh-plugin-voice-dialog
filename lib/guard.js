/**
 * Request guards for the voice dialog host routes.
 *
 * Pure functions only: they decide whether a request may reach a route, whether
 * an upload is the canonical sample format and whether sample storage has room.
 * `index.js` keeps the HTTP plumbing; nothing here touches sockets or files.
 */

/** Hostnames a browser on this machine legitimately uses for the local UI. */
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0:0:0:0:0:0:0:1'])

/** `sec-fetch-site` values a local page may send; everything else is foreign. */
const ALLOWED_FETCH_SITES = new Set(['', 'same-origin', 'none'])
/**
 * Origins accepted for a local route. `http:`/`https:` cover the Web GUI; the
 * Desktop shell serves the same page from `dsh-app://app` and forwards its
 * `/voice-dialog/<route>` requests to the Host, so its origin must pass too.
 * Locality is still enforced by the socket address, the Host header and the
 * handshake token, so this only keeps the Desktop half working.
 */
const SAFE_ORIGIN_PROTOCOLS = new Set(['http:', 'https:', 'dsh-app:'])

/** Sample storage the KWS collector may fill before it stops and asks the user. */
export const SAMPLE_QUOTA = { maxFiles: 4000, maxBytes: 400 * 1024 * 1024 }

const WAV_HEADER_BYTES = 44
const WAV_MIN_DATA_BYTES = 1600
const CANONICAL_SAMPLE_RATE = 16000
const CANONICAL_CHANNELS = 1
const CANONICAL_BITS = 16
const PCM_FORMAT = 1

/**
 * Hostname of a Host/Origin authority without the port and IPv6 brackets.
 * @param {unknown} value
 * @returns {string}
 */
function bareHostname(value) {
  if (typeof value !== 'string') return ''
  const authority = value.trim()
  if (authority === '') return ''
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']')
    if (end <= 1) return ''
    return authority.slice(1, end).toLowerCase()
  }
  const colon = authority.lastIndexOf(':')
  if (colon === -1) return authority.toLowerCase()
  // A bare IPv6 literal carries several colons: only the last one can be a port.
  if (authority.indexOf(':') !== colon) return authority.toLowerCase()
  return authority.slice(0, colon).toLowerCase()
}

/**
 * Is the Host header one of the local names? The port is ignored: DSH picks it
 * at startup. A foreign name means the request came through DNS rebinding.
 * @param {unknown} hostHeader
 * @returns {boolean}
 */
export function hostAllowed(hostHeader) {
  const hostname = bareHostname(hostHeader)
  return hostname !== '' && ALLOWED_HOSTNAMES.has(hostname)
}

/**
 * Is the Origin acceptable for a local route? A missing Origin means a
 * non-browser client (`curl`, the harness itself); `null` means a sandboxed
 * iframe or a `file://` page and is always foreign.
 * @param {unknown} originHeader
 * @param {unknown} secFetchSite
 * @returns {boolean}
 */
export function originAllowed(originHeader, secFetchSite) {
  if (typeof secFetchSite === 'string' && !ALLOWED_FETCH_SITES.has(secFetchSite.trim().toLowerCase())) {
    return false
  }
  if (originHeader === undefined || originHeader === null) return true
  if (typeof originHeader !== 'string') return false
  const origin = originHeader.trim()
  if (origin === '') return true
  if (origin.toLowerCase() === 'null') return false
  let url
  try { url = new URL(origin) } catch { return false }
  if (!SAFE_ORIGIN_PROTOCOLS.has(url.protocol)) return false
  // `dsh-app://app` carries the application id, not a network name: its host
  // part cannot be compared to the loopback allowlist. The Desktop shell only
  // ever serves `dsh-app://app` and its own forwarding rejects anything else,
  // so a foreign `dsh-app:` host stays out.
  if (url.protocol === 'dsh-app:') return url.hostname === 'app'
  return hostAllowed(url.hostname)
}

/**
 * Does the Content-Type header match what the route can parse?
 * @param {unknown} header
 * @param {'json'|'binary'} kind
 * @returns {boolean}
 */
export function contentTypeAllowed(header, kind) {
  if (typeof header !== 'string') return false
  const mediaType = header.split(';')[0].trim().toLowerCase()
  if (mediaType === '') return false
  if (kind === 'json') return mediaType.startsWith('application/json')
  if (kind === 'binary') return mediaType === 'application/octet-stream' || mediaType.startsWith('audio/')
  return false
}

/**
 * Check an uploaded sample: canonical 16 kHz mono PCM16 WAV with at least one
 * tenth of a second of audio. Never throws — garbage in, `{ ok: false }` out.
 * @param {unknown} buffer
 * @returns {{ ok: boolean, reason?: string, sampleRate?: number, channels?: number, bits?: number, dataBytes?: number }}
 */
export function validateWav(buffer) {
  if (!Buffer.isBuffer(buffer)) return { ok: false, reason: 'body is not a buffer' }
  if (buffer.length < WAV_HEADER_BYTES) return { ok: false, reason: 'buffer is shorter than a WAV header' }
  if (buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WAVE') {
    return { ok: false, reason: 'missing RIFF/WAVE signature' }
  }
  if (buffer.toString('latin1', 12, 16) !== 'fmt ') return { ok: false, reason: 'missing fmt chunk' }
  let offset = 12
  let sampleRate = 0
  let channels = 0
  let bits = 0
  let dataBytes = -1
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (size > buffer.length - body) return { ok: false, reason: `chunk ${id.trim()} is truncated` }
    if (id === 'fmt ') {
      if (size < 16) return { ok: false, reason: 'fmt chunk is too short' }
      if (buffer.readUInt16LE(body) !== PCM_FORMAT) return { ok: false, reason: 'only PCM audio is accepted' }
      channels = buffer.readUInt16LE(body + 2)
      sampleRate = buffer.readUInt32LE(body + 4)
      bits = buffer.readUInt16LE(body + 14)
    } else if (id === 'data') {
      dataBytes = size
      break
    }
    offset = body + size + (size % 2)
  }
  if (dataBytes < 0) return { ok: false, reason: 'missing data chunk' }
  if (sampleRate !== CANONICAL_SAMPLE_RATE) return { ok: false, reason: 'sample rate must be 16000 Hz' }
  if (channels !== CANONICAL_CHANNELS) return { ok: false, reason: 'audio must be mono' }
  if (bits !== CANONICAL_BITS) return { ok: false, reason: 'audio must be 16 bit' }
  if (dataBytes < WAV_MIN_DATA_BYTES) return { ok: false, reason: 'audio is too short' }
  return { ok: true, sampleRate, channels, bits, dataBytes }
}

/**
 * May one more sample be written? `usage` is the current bucket footprint;
 * the limits default to a long collection run (4000 files, 400 MB).
 * @param {{ files?: number, bytes?: number }} usage
 * @param {{ maxFiles?: number, maxBytes?: number }} [limits]
 * @returns {{ ok: boolean, reason?: string }}
 */
export function quotaDecision(usage, limits = SAMPLE_QUOTA) {
  const maxFiles = Number(limits?.maxFiles ?? SAMPLE_QUOTA.maxFiles)
  const maxBytes = Number(limits?.maxBytes ?? SAMPLE_QUOTA.maxBytes)
  const files = Math.max(0, Number(usage?.files) || 0)
  const bytes = Math.max(0, Number(usage?.bytes) || 0)
  if (files >= maxFiles) return { ok: false, reason: 'file quota is exhausted' }
  if (bytes >= maxBytes) return { ok: false, reason: 'byte quota is exhausted' }
  return { ok: true }
}

/**
 * Parse a JSON request body. An empty body means an empty object, so handlers
 * keep their `payload.field ?? fallback` style; anything unparsable throws.
 * @param {Buffer|string} buffer
 * @returns {Record<string, unknown>}
 */
export function parseJsonBody(buffer) {
  if (!Buffer.isBuffer(buffer) && typeof buffer !== 'string') {
    throw new TypeError('request body must be a buffer or a string')
  }
  const text = (Buffer.isBuffer(buffer) ? buffer.toString('utf8') : buffer).trim()
  if (text === '') return {}
  let value
  try { value = JSON.parse(text) } catch { throw new SyntaxError('request body is not valid JSON') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('request body must be a JSON object')
  }
  return value
}
