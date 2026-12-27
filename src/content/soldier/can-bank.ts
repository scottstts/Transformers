/**
 * Thin-walled metal struck on the ground, synthesised: the parts of a broken
 * soldier land like an empty can dropped. Modelled on a recording of an empty
 * can dropped on a table (docs/enemies.md, Sound):
 *
 *  - the strike is a crunch of a few micro-contacts over ~30 ms, broadband to
 *    the top of hearing, its highs gone within ~40 ms;
 *  - the shell answers with a dense cluster of close, beating modes, mostly
 *    600-3200 Hz, plus a weak low body mode near 230 Hz. Near-degenerate
 *    pairs (a cylinder's modes split in two) make it tinny, not a bell;
 *  - higher modes die faster: T60 about 0.37 s at 600-1200 Hz, 0.25 s at
 *    1.2-2.4 kHz and 0.14 s at 2.4-4.8 kHz;
 *  - each strike lands somewhere else on the shell, so it excites a
 *    different mix of the same modes.
 *
 * Each object is a set of modes; each of its strikes a different micro-contact
 * crunch and mode weighting. The crunch drives two-pole resonators (one per
 * mode), so the ring grows out of the contact noise as a real one does.
 * Deterministic (seeded) and pure: the audio side copies the samples into
 * AudioBuffers.
 */

/** Distinct objects (mode sets) and strikes per object. */
export const CAN_OBJECTS = 6
export const CAN_STRIKES = 4
/** Length of one strike (s). */
export const CAN_SECONDS = 0.45

/** The mode cluster: count, band (Hz), share with a near twin and its split; and the weak high modes above it. */
const CLUSTER = 20
const BAND: [number, number] = [420, 3400]
const HIGH = 4
const HIGH_BAND: [number, number] = [3400, 8500]
const TWIN = 0.6
const SPLIT: [number, number] = [0.01, 0.04]
/** T60 (s) at 800 Hz and how it falls with frequency; clamp. */
const T60_800 = 0.42
const T60_SLOPE = 0.6
const T60_RANGE: [number, number] = [0.05, 0.45]
/** Above this the modes are weaker (thin wall, small radiating patches). */
const TILT_ABOVE = 3200
/** The low body mode: band (Hz), level against the cluster, T60 (s). */
const BODY: [number, number] = [210, 260]
const BODY_LEVEL = 5
const BODY_T60 = 0.45
/** Micro-contacts per strike, their spread (s) and decay (s). */
const CONTACTS: [number, number] = [3, 7]
const CONTACT_SPREAD = 0.045
const CONTACT_DECAY: [number, number] = [0.0015, 0.005]
/** The scrape between the micro-contacts: level and decay (s). */
const SCRAPE = 0.3
const SCRAPE_DECAY = 0.02
/** The lower modes carry more (larger radiating patches) below this (Hz). */
const FULL_BELOW = 1100
/** How loud the contact itself is against the ring (the strike's broadband crack). */
const CRACK = 0.4

/** A mode; the body's (`fixed`) answers every strike alike, wherever it lands. */
interface Mode { f: number; a: number; t60: number; fixed?: boolean }

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const modeCache = new Map<number, Mode[]>()

/** One object's modes: the shell cluster with its twins, and the body. */
function modesOf(object: number): Mode[] {
  let modes = modeCache.get(object)
  if (modes) return modes
  const r = rng(0x5eed + object * 7919)
  modes = []
  const t60 = (f: number): number => Math.min(T60_RANGE[1], Math.max(T60_RANGE[0], T60_800 * (800 / f) ** T60_SLOPE))
  for (let i = 0; i < CLUSTER + HIGH; i++) {
    const [lo, hi] = i < CLUSTER ? BAND : HIGH_BAND
    const f = lo * (hi / lo) ** r()
    const a = (0.3 + 0.7 * r()) * (f > TILT_ABOVE ? (TILT_ABOVE / f) ** 2 : f < FULL_BELOW ? 1.8 : 1)
    modes.push({ f, a, t60: t60(f) })
    if (r() < TWIN) {
      const g = f * (1 + (SPLIT[0] + (SPLIT[1] - SPLIT[0]) * r()) * (r() < 0.5 ? -1 : 1))
      modes.push({ f: g, a: a * (0.5 + 0.5 * r()), t60: t60(g) })
    }
  }
  modes.push({ f: BODY[0] + (BODY[1] - BODY[0]) * r(), a: BODY_LEVEL, t60: BODY_T60, fixed: true })
  modeCache.set(object, modes)
  return modes
}

/** One strike of one object at `rate` Hz, peak-normalised to 0.9. */
export function canStrike(object: number, strike: number, rate: number): Float32Array<ArrayBuffer> {
  const n = Math.round(CAN_SECONDS * rate)
  const out = new Float32Array(n)
  const r = rng(0xc0ffee + object * 131 + strike * 977)
  // the contact: a few micro-contacts, the first the hardest, each a short burst of noise, high-passed
  const drive = new Float32Array(n)
  const contacts = CONTACTS[0] + Math.floor(r() * (CONTACTS[1] - CONTACTS[0] + 1))
  let rawEnd = 0
  for (let c = 0; c < contacts; c++) {
    const at = c === 0 ? 0 : Math.round(r() * CONTACT_SPREAD * rate)
    const level = c === 0 ? 1 : 0.25 + 0.6 * r()
    const tau = (CONTACT_DECAY[0] + (CONTACT_DECAY[1] - CONTACT_DECAY[0]) * r()) * rate
    const end = Math.min(n, at + Math.round(tau * 7))
    if (end > rawEnd) rawEnd = end
    const decay = Math.exp(-1 / tau)
    let env = level
    for (let i = at; i < end; i++) {
      drive[i] += env * (r() * 2 - 1)
      env *= decay
    }
  }
  // the contact scraping on between the micro-contacts
  const scrape = SCRAPE_DECAY * rate
  const scrapeEnd = Math.min(n, Math.round(scrape * 7))
  if (scrapeEnd > rawEnd) rawEnd = scrapeEnd
  const scrapeDecay = Math.exp(-1 / scrape)
  let scrapeEnv = SCRAPE
  for (let i = 0; i < scrapeEnd; i++) {
    drive[i] += scrapeEnv * (r() * 2 - 1)
    scrapeEnv *= scrapeDecay
  }
  // one-pole high-pass (~200 Hz): the contact's own thump is small; the body mode carries the low end
  const hp = Math.exp(-2 * Math.PI * 200 / rate)
  const driveEnd = Math.min(n, rawEnd + 1)
  for (let i = driveEnd - 1; i > 0; i--) drive[i] -= drive[i - 1] * hp
  // the shell: every mode rings from the contact, weighted by where this strike landed
  const modes = modesOf(object)
  const count = modes.length
  const b1s = new Float64Array(count), b2s = new Float64Array(count), gs = new Float64Array(count)
  const invRate = 1 / rate
  const twoPiInvRate = 2 * Math.PI * invRate
  for (let k = 0; k < count; k++) {
    const m = modes[k]
    const w = m.fixed ? m.a : m.a * (0.15 + 0.85 * r())
    const theta = twoPiInvRate * m.f
    const rad = Math.exp(-6.91 / (m.t60 * rate))
    b1s[k] = 2 * rad * Math.cos(theta)
    b2s[k] = -rad * rad
    gs[k] = w * Math.sin(theta)
  }
  let k = 0
  for (; k + 3 < count; k += 4) {
    const b10 = b1s[k], b20 = b2s[k], g0 = gs[k]
    const b11 = b1s[k + 1], b21 = b2s[k + 1], g1 = gs[k + 1]
    const b12 = b1s[k + 2], b22 = b2s[k + 2], g2 = gs[k + 2]
    const b13 = b1s[k + 3], b23 = b2s[k + 3], g3 = gs[k + 3]
    let y10 = 0, y20 = 0, y11 = 0, y21 = 0, y12 = 0, y22 = 0, y13 = 0, y23 = 0
    for (let i = 0; i < driveEnd; i++) {
      const d = drive[i]
      const y0 = g0 * d + b10 * y10 + b20 * y20
      const y1 = g1 * d + b11 * y11 + b21 * y21
      const y2 = g2 * d + b12 * y12 + b22 * y22
      const y3 = g3 * d + b13 * y13 + b23 * y23
      out[i] += y0 + y1 + y2 + y3
      y20 = y10; y10 = y0
      y21 = y11; y11 = y1
      y22 = y12; y12 = y2
      y23 = y13; y13 = y3
    }
    for (let i = driveEnd; i < n; i++) {
      const y0 = b10 * y10 + b20 * y20
      const y1 = b11 * y11 + b21 * y21
      const y2 = b12 * y12 + b22 * y22
      const y3 = b13 * y13 + b23 * y23
      out[i] += y0 + y1 + y2 + y3
      y20 = y10; y10 = y0
      y21 = y11; y11 = y1
      y22 = y12; y12 = y2
      y23 = y13; y13 = y3
      if ((i & 255) === 0
        && Math.abs(y10) + Math.abs(y20) + Math.abs(y11) + Math.abs(y21)
        + Math.abs(y12) + Math.abs(y22) + Math.abs(y13) + Math.abs(y23) < 1e-12) break
    }
  }
  for (; k < count; k++) {
    const b1 = b1s[k], b2 = b2s[k], g = gs[k]
    let y1 = 0, y2 = 0
    for (let i = 0; i < driveEnd; i++) {
      const y = g * drive[i] + b1 * y1 + b2 * y2
      out[i] += y
      y2 = y1; y1 = y
    }
    for (let i = driveEnd; i < n; i++) {
      const y = b1 * y1 + b2 * y2
      out[i] += y
      y2 = y1; y1 = y
      if ((i & 255) === 0 && Math.abs(y1) + Math.abs(y2) < 1e-12) break
    }
  }
  // the crack of the contact itself on top of the ring
  let ring = 0
  for (let i = 0; i < n; i++) {
    const v = Math.abs(out[i])
    if (v > ring) ring = v
  }
  const crackGain = CRACK * ring
  for (let i = 0; i < driveEnd; i++) out[i] += drive[i] * crackGain
  // fade the last 20 ms, normalise
  const fade = Math.round(0.02 * rate)
  let peak = 0
  for (let i = 0; i < n; i++) {
    if (i > n - fade) out[i] *= (n - i) / fade
    const v = Math.abs(out[i])
    if (v > peak) peak = v
  }
  if (peak > 0) {
    const norm = 0.9 / peak
    for (let i = 0; i < n; i++) out[i] *= norm
  }
  return out
}
