/**
 * Audio inspection for the voice dialog host.
 *
 * `inspectWav` answers three questions before a recognizer runs: is this body a
 * WAV at all, can the fast host service take it unchanged, and is there
 * anything to recognize (`isSilent` over `peakWindowRms`, `MIN_SPEECH_MS`).
 * `isHallucination` drops the stock phrases Whisper invents on short noise
 * clips; the host provider does not invent them, so the route applies it to the
 * local engine only.
 *
 * Pure functions only: no files, no engines. `index.js` keeps the HTTP
 * plumbing, `lib/engine.js` keeps its own strict decoder for the local engine,
 * and `lib/guard.js` keeps the stricter gate for stored KWS samples.
 */

/** Wave shape the host speech service (GigaAM) accepts unchanged. */
const CANONICAL_SAMPLE_RATE = 16000
const CANONICAL_CHANNELS = 1
const CANONICAL_BITS = 16
const PCM_FORMAT = 1

/**
 * Analysis frame and window of the loudness metric: 20 ms frames, the loudest
 * 200 ms window built from them.
 *
 * A mean RMS over the whole body is the wrong question for long takes: 30 s of
 * recording with 2 s of quiet speech at RMS 0.015 average to 0.0027 and were
 * dropped as silence, losing the command (`tap` and `holdEnd` send the take
 * whole, without a VAD segment). A 200 ms window sits inside one word, so it
 * follows the loudest syllable instead of averaging pauses in. Shorter windows
 * (≤100 ms) let a single click count as speech; much longer ones (≥500 ms) drift
 * back toward the body mean this metric exists to avoid.
 */
const LOUDNESS_FRAME_MS = 20
const LOUDNESS_WINDOW_MS = 200

/**
 * Silence threshold for the loudest-window RMS (1.0 = full scale, so
 * 0.004 ≈ −48 dBFS). Measured with the window metric on the real KWS samples in
 * `..\kws\real`: the quietest positive window is 0.0097 and its median 0.166,
 * the quietest negative 0.0107, the quietest hard negative 0.058. So 0.004 sits
 * 2.4× below the quietest real recording: no speech is dropped, while a muted
 * microphone (exactly 0) still is.
 */
export const SILENCE_RMS = 0.004

/** Shorter recordings cannot carry a command; recognizers invent words there. */
export const MIN_SPEECH_MS = 350

/**
 * Whisper only makes up stock phrases on short clips; longer text is speech.
 * 700 ms covers the noise bursts Whisper answers with «Спасибо» while leaving
 * room for a real one-word answer («Спасибо», «Повтори») on the local engine.
 */
export const HALLUCINATION_WINDOW_MS = 700

/** Typical Whisper hallucinations on Russian silence, already normalized. */
const HALLUCINATIONS = new Set([
  'повтори',
  'спасибо',
  'спасибо за просмотр',
  'продолжение следует',
  'субтитры',
  'субтитры сделал dimatorzok',
  'редактор субтитров',
  'подписывайтесь на канал',
  'до встречи',
])

/**
 * Unreadable body: every numeric field unknown, never a numeric zero that a
 * caller could mistake for real audio.
 * @param {string} reason
 * @returns {{ ok: false, canonical: false, truncated: false, sampleRate: null, channels: null, bits: null, format: null, dataBytes: null, durationMs: null, rms: null, peakWindowRms: null, reason: string }}
 */
function unreadable(reason) {
  return {
    ok: false,
    canonical: false,
    truncated: false,
    sampleRate: null,
    channels: null,
    bits: null,
    format: null,
    dataBytes: null,
    durationMs: null,
    rms: null,
    peakWindowRms: null,
    reason,
  }
}

/**
 * Two loudness readings of one PCM16 take, both over mono-mixed samples:
 * `rms` is the mean over the whole body, `peakWindowRms` the loudest 200 ms
 * window. The window answers «is anyone speaking at all», the mean stays for
 * diagnostics and for callers that already show it.
 * @param {Buffer} buffer
 * @param {{ offset: number, bytes: number }} data
 * @param {number} channels
 * @param {number} sampleRate
 * @returns {{ rms: number, peakWindowRms: number }}
 */
function measureLoudness(buffer, data, channels, sampleRate) {
  const frames = Math.floor(data.bytes / (channels * 2))
  const samplesPerFrame = Math.max(1, Math.round((sampleRate * LOUDNESS_FRAME_MS) / 1000))
  const framesPerWindow = Math.max(1, Math.round(LOUDNESS_WINDOW_MS / LOUDNESS_FRAME_MS))
  // Per-frame energy in squared samples: every window is summed from these, so
  // the take is scanned exactly once however many windows overlap it.
  /** @type {{ count: number, squares: number }[]} */
  const energies = []
  let squares = 0
  for (let start = 0; start < frames; start += samplesPerFrame) {
    const last = Math.min(start + samplesPerFrame, frames)
    let frameSquares = 0
    for (let frame = start; frame < last; frame++) {
      let mixed = 0
      for (let channel = 0; channel < channels; channel++) {
        mixed += buffer.readInt16LE(data.offset + (frame * channels + channel) * 2) / 32768
      }
      const sample = mixed / channels
      frameSquares += sample * sample
    }
    energies.push({ count: last - start, squares: frameSquares })
    squares += frameSquares
  }
  // A recording shorter than one window is judged over all of it: its length is
  // checked separately (`MIN_SPEECH_MS`), so no window is padded with silence.
  let peakWindowRms = 0
  let windowSquares = 0
  let windowCount = 0
  for (let index = 0; index < energies.length; index++) {
    windowSquares += energies[index].squares
    windowCount += energies[index].count
    if (index >= framesPerWindow) {
      windowSquares -= energies[index - framesPerWindow].squares
      windowCount -= energies[index - framesPerWindow].count
    }
    if (windowCount > 0) peakWindowRms = Math.max(peakWindowRms, Math.sqrt(windowSquares / windowCount))
  }
  return { rms: frames > 0 ? Math.sqrt(squares / frames) : 0, peakWindowRms }
}

/**
 * Parse a WAV body leniently: any PCM16 layout is accepted, so the route can
 * tell «the host service can take it» from «the local engine must resample it».
 * A `data` chunk that promises more bytes than the body carries is a cut
 * transfer, not garbage: the bytes that are present are measured and
 * `truncated` says so, exactly as the local engine decodes such a file
 * (`lib/engine.js`). Never throws — garbage in, `{ ok: false }` out.
 * @param {unknown} buffer
 * @returns {{
 *   ok: boolean,
 *   canonical: boolean,
 *   truncated: boolean,
 *   sampleRate: number|null,
 *   channels: number|null,
 *   bits: number|null,
 *   format: number|null,
 *   dataBytes: number|null,
 *   durationMs: number|null,
 *   rms: number|null,
 *   peakWindowRms: number|null,
 *   reason?: string,
 * }}
 */
export function inspectWav(buffer) {
  if (!Buffer.isBuffer(buffer)) return unreadable('body is not a buffer')
  if (buffer.length < 12) return unreadable('buffer is shorter than a RIFF header')
  if (buffer.toString('latin1', 0, 4) !== 'RIFF' || buffer.toString('latin1', 8, 12) !== 'WAVE') {
    return unreadable('missing RIFF/WAVE signature')
  }
  let offset = 12
  let format = 0
  let channels = 0
  let sampleRate = 0
  let bits = 0
  /** @type {{ offset: number, bytes: number } | null} */
  let data = null
  let truncated = false
  let cutChunk = ''
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    const available = buffer.length - body
    if (id === 'data') {
      // Take what is there instead of refusing the whole recording.
      data = { offset: body, bytes: Math.min(size, available) }
      if (size > available) truncated = true
    } else if (size > available) {
      // A half-written chunk cannot be read any further: stop here. A `data`
      // chunk seen before it still makes the body recognizable.
      cutChunk = id.trim()
      break
    } else if (id === 'fmt ') {
      if (size < 16) return unreadable('fmt chunk is too short')
      format = buffer.readUInt16LE(body)
      channels = buffer.readUInt16LE(body + 2)
      sampleRate = buffer.readUInt32LE(body + 4)
      bits = buffer.readUInt16LE(body + 14)
    }
    offset = body + size + (size % 2)
  }
  if (data === null) return unreadable(cutChunk === '' ? 'missing data chunk' : `chunk ${cutChunk} is truncated`)
  if (sampleRate <= 0 || channels <= 0 || bits <= 0) return unreadable('fmt chunk is invalid')
  const blockAlign = channels * Math.max(1, Math.floor(bits / 8))
  const frames = Math.floor(data.bytes / blockAlign)
  // Loudness is only meaningful for the PCM16 samples both recognizers accept;
  // for any other depth it stays unknown, and unknown is never «silence».
  let rms = null
  let peakWindowRms = null
  if (format === PCM_FORMAT && bits === 16) {
    const loudness = measureLoudness(buffer, data, channels, sampleRate)
    rms = loudness.rms
    peakWindowRms = loudness.peakWindowRms
  }
  return {
    ok: true,
    canonical: format === PCM_FORMAT
      && bits === CANONICAL_BITS
      && channels === CANONICAL_CHANNELS
      && sampleRate === CANONICAL_SAMPLE_RATE,
    truncated,
    sampleRate,
    channels,
    bits,
    format,
    dataBytes: data.bytes,
    durationMs: Math.round((frames / sampleRate) * 1000),
    rms,
    peakWindowRms,
  }
}

/**
 * Is this loudness indistinguishable from silence? Pass the loudest-window RMS
 * (`inspectWav().peakWindowRms`), not the mean: the mean of a long take with
 * one quiet command inside is silence-shaped even when the command is loud.
 * An unknown loudness (not PCM16) is not silence: the caller decides separately
 * what to do with such a body.
 * @param {number|null} rms - loudest 200 ms window RMS
 * @param {number} [threshold]
 * @returns {boolean}
 */
export function isSilent(rms, threshold = SILENCE_RMS) {
  return typeof rms === 'number' && Number.isFinite(rms) && rms <= threshold
}

/**
 * Comparable form of a transcript: lower case, no punctuation, single spaces.
 * @param {unknown} text
 * @returns {string}
 */
export function normalizeTranscript(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Did the recognizer invent a stock phrase instead of hearing speech? Only
 * short clips are checked: the same words in a long take are a real command.
 * @param {unknown} text
 * @param {number|null} durationMs
 * @returns {boolean}
 */
export function isHallucination(text, durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) return false
  if (durationMs >= HALLUCINATION_WINDOW_MS) return false
  return HALLUCINATIONS.has(normalizeTranscript(text))
}
