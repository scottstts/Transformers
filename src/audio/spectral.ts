/**
 * Sounds rebuilt from spectral-envelope models fitted to recordings
 * (tools/hit-model.mjs, tools/gun-model.mjs): a model is the level over time
 * in third-octave bands, plus the partials that ring on with their own
 * envelopes. A take is band-passed noise per band, shaped by the band's
 * envelope, plus a sine per partial shaped by its own: the recording's
 * spectral shape and time course, rebuilt from fresh noise. Nothing of the
 * recordings is shipped.
 *
 * Pure: callers copy the samples into AudioBuffers.
 */
export interface SpectralModel {
  /** noise level per band (dB) at each grid time */
  bands: readonly (readonly number[])[]
  /** ringing partials (Hz) and their levels (dB) at each grid time */
  partials: ReadonlyArray<{ f: number; env: readonly number[] }>
}

/**
 * Where a model's numbers sit: band centres (Hz), envelope times (ms), the
 * take's length (s), the fitted band Q and the fade at the take's end (s,
 * default 30 ms; a take tiled end to end, one period of a burst, keeps it short).
 */
export interface SpectralGrid {
  bands: readonly number[]
  times: readonly number[]
  seconds: number
  q: number
  fadeOut?: number
  /**
   * A ring's lines as close pairs this share of their frequency apart
   * (beating) rather than single sines: a struck blade's modes split and
   * shimmer; a lone steady sine over the noise reads as a cartoon "ding".
   */
  shimmer?: number
}

/** How far a take varies from the model: time stretch (share), a smooth band tilt (dB) and partial detune (share). */
export interface SpectralVariation {
  stretch: number
  tilt: number
  detune: number
}

export function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** RBJ band-pass (constant 0 dB peak, as the fitting measures) over `x`, in place. */
export function bandpass(x: Float32Array, rate: number, f: number, q: number): void {
  const w = (2 * Math.PI * f) / rate, alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha
  const b0 = alpha / a0, b2 = -alpha / a0, a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - alpha) / a0
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < x.length; i++) {
    const y = b0 * x[i] + b2 * x2 - a1 * y1 - a2 * y2
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y
    x[i] = y
  }
}

/**
 * A take of `model` on `grid` from noise seeded `seed`, peak-normalised to
 * `peak`; `vary` (off when fitting) sets how far its timing, band tilt and
 * partial tuning wander from the model, so repeated takes never repeat.
 */
export function synthesise(model: SpectralModel, grid: SpectralGrid, seed: number, rate: number, vary: SpectralVariation | null, peak = 0.9): Float32Array<ArrayBuffer> {
  const n = Math.round(grid.seconds * rate)
  const out = new Float32Array(n)
  let s = seed >>> 0
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const stretch = vary ? 1 + (next() * 2 - 1) * vary.stretch : 1
  // a smooth random tilt across the bands (a walk, so neighbours stay close)
  let walk = 0
  const bandCount = grid.bands.length
  const tilt = new Float64Array(bandCount)
  if (vary) {
    for (let b = 0; b < bandCount; b++) {
      walk = walk * 0.7 + (next() * 2 - 1) * vary.tilt * 0.5
      tilt[b] = walk
    }
  }
  const q = grid.q
  const times = grid.times
  const last = times.length - 1
  const rateStretch = rate * stretch
  const invRateStretch = 1000 / rateStretch
  const msToSample = rateStretch / 1000
  const first = Math.min(n, Math.max(0, Math.ceil(times[0] * msToSample)))
  // Precompute segment boundaries once for all bands and partials.
  const segCount = last + 1
  const segEnd = new Int32Array(segCount)
  const segA = new Int32Array(segCount)
  const segStartMs = new Float64Array(segCount)
  let cur = first
  for (let k = 0; k <= last; k++) {
    const end = k < last ? Math.min(n, Math.ceil(times[k + 1] * msToSample)) : n
    segEnd[k] = end
    segA[k] = k < last ? k : last - 1
    segStartMs[k] = cur * invRateStretch
    if (end > cur) cur = end
  }
  const nyqGuard = rate * 0.45
  const inv4294967296 = 1 / 4294967296

  // Fuse PRNG, RBJ bandpass, piecewise-exponential envelope and accumulation in one pass per band.
  for (let b = 0; b < bandCount; b++) {
    const f = grid.bands[b]
    if (f >= nyqGuard) continue
    const w = (2 * Math.PI * f) / rate
    const alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha
    const b0 = alpha / a0, b2 = -alpha / a0, a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - alpha) / a0
    const env = model.bands[b]
    const offset = tilt[b]
    // uniform noise's variance is 1/3; the band-pass passes an equivalent bandwidth of pi f / (2 Q)
    const scale = 1 / Math.sqrt((1 / 3) * ((Math.PI * f) / (2 * q)) / (rate / 2))
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0
    let state = s
    let i = 0
    const g0 = scale * 10 ** ((env[0] + offset) / 20)
    for (; i < first; i++) {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      const x = ((t ^ (t >>> 14)) >>> 0) * inv4294967296 * 2 - 1
      const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2
      x2 = x1; x1 = x; y2 = y1; y1 = y
      out[i] += y * g0
    }
    for (let k = 0; k <= last && i < n; k++) {
      const end = segEnd[k]
      if (end <= i) continue
      const a = segA[k]
      const t0 = times[a], t1 = times[a + 1]
      const slope = (env[a + 1] - env[a]) / (t1 - t0)
      let g = scale * 10 ** ((env[a] + slope * (segStartMs[k] - t0) + offset) / 20)
      const step = 10 ** ((slope * invRateStretch) / 20)
      for (; i < end; i++) {
        state = (state + 0x6d2b79f5) >>> 0
        let t = state
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        const x = ((t ^ (t >>> 14)) >>> 0) * inv4294967296 * 2 - 1
        const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2
        x2 = x1; x1 = x; y2 = y1; y1 = y
        out[i] += y * g
        g *= step
      }
    }
    s = state
  }

  const split = grid.shimmer ?? 0
  for (const p of model.partials) {
    if (p.f >= nyqGuard) continue
    const w = (2 * Math.PI * p.f * (1 + (vary ? (next() * 2 - 1) * vary.detune : 0))) / rate
    const phase0 = next() * Math.PI * 2, phase20 = next() * Math.PI * 2
    // the pair's spacing varies line to line, so the lines beat at their own rates
    const w1 = w * (1 - split * (0.3 + 0.4 * next())), w2 = w * (1 + split * (0.3 + 0.4 * next()))
    const env = p.env
    // unit RMS: a sine's is 1/sqrt 2, a pair's (incoherent) 1
    const scale = split > 0 ? 1 : Math.SQRT2
    let i = 0
    if (split > 0) {
      let s1 = Math.sin(phase0), c1 = Math.cos(phase0)
      let s2 = Math.sin(phase20), c2 = Math.cos(phase20)
      const sw1 = Math.sin(w1), cw1 = Math.cos(w1)
      const sw2 = Math.sin(w2), cw2 = Math.cos(w2)
      const g0 = scale * 10 ** (env[0] / 20)
      for (; i < first; i++) {
        const ns1 = s1 * cw1 + c1 * sw1; c1 = c1 * cw1 - s1 * sw1; s1 = ns1
        const ns2 = s2 * cw2 + c2 * sw2; c2 = c2 * cw2 - s2 * sw2; s2 = ns2
        out[i] += (s1 + s2) * g0
        if ((i & 511) === 511) {
          const ph1 = phase0 + (i + 1) * w1, ph2 = phase20 + (i + 1) * w2
          s1 = Math.sin(ph1); c1 = Math.cos(ph1); s2 = Math.sin(ph2); c2 = Math.cos(ph2)
        }
      }
      for (let k = 0; k <= last && i < n; k++) {
        const end = segEnd[k]
        if (end <= i) continue
        const a = segA[k]
        const t0 = times[a], t1 = times[a + 1]
        const slope = (env[a + 1] - env[a]) / (t1 - t0)
        let g = scale * 10 ** ((env[a] + slope * (segStartMs[k] - t0)) / 20)
        const step = 10 ** ((slope * invRateStretch) / 20)
        for (; i < end; i++) {
          const ns1 = s1 * cw1 + c1 * sw1; c1 = c1 * cw1 - s1 * sw1; s1 = ns1
          const ns2 = s2 * cw2 + c2 * sw2; c2 = c2 * cw2 - s2 * sw2; s2 = ns2
          out[i] += (s1 + s2) * g
          g *= step
          if ((i & 511) === 511) {
            const ph1 = phase0 + (i + 1) * w1, ph2 = phase20 + (i + 1) * w2
            s1 = Math.sin(ph1); c1 = Math.cos(ph1); s2 = Math.sin(ph2); c2 = Math.cos(ph2)
          }
        }
      }
    } else {
      let s1 = Math.sin(phase0), c1 = Math.cos(phase0)
      const sw = Math.sin(w), cw = Math.cos(w)
      const g0 = scale * 10 ** (env[0] / 20)
      for (; i < first; i++) {
        const ns1 = s1 * cw + c1 * sw; c1 = c1 * cw - s1 * sw; s1 = ns1
        out[i] += s1 * g0
        if ((i & 511) === 511) {
          const ph = phase0 + (i + 1) * w
          s1 = Math.sin(ph); c1 = Math.cos(ph)
        }
      }
      for (let k = 0; k <= last && i < n; k++) {
        const end = segEnd[k]
        if (end <= i) continue
        const a = segA[k]
        const t0 = times[a], t1 = times[a + 1]
        const slope = (env[a + 1] - env[a]) / (t1 - t0)
        let g = scale * 10 ** ((env[a] + slope * (segStartMs[k] - t0)) / 20)
        const step = 10 ** ((slope * invRateStretch) / 20)
        for (; i < end; i++) {
          const ns1 = s1 * cw + c1 * sw; c1 = c1 * cw - s1 * sw; s1 = ns1
          out[i] += s1 * g
          g *= step
          if ((i & 511) === 511) {
            const ph = phase0 + (i + 1) * w
            s1 = Math.sin(ph); c1 = Math.cos(ph)
          }
        }
      }
    }
  }
  // a millisecond's fade in (the model starts at the onset), the grid's fade out, normalised
  const fadeIn = Math.round(0.001 * rate), fadeOut = Math.max(1, Math.round((grid.fadeOut ?? 0.03) * rate))
  let top = 0
  for (let i = 0; i < n; i++) {
    if (i < fadeIn) out[i] *= i / fadeIn
    if (i > n - fadeOut) out[i] *= (n - i) / fadeOut
    const v = Math.abs(out[i])
    if (v > top) top = v
  }
  if (top > 0) {
    const norm = peak / top
    for (let i = 0; i < n; i++) out[i] *= norm
  }
  return out
}

/**
 * Steady noise with a measured spectrum, `n` samples (a power of two), unit
 * RMS: random phases under magnitudes interpolated in dB, linearly in log
 * frequency, between `bands` (Hz) and their levels `db`, then one inverse
 * FFT. Built in the frequency domain, it is exactly periodic, so it loops
 * with no seam (an engine's noise played on and on).
 */
export function shapedNoise(n: number, rate: number, bands: readonly number[], db: readonly number[], seed: number): Float32Array<ArrayBuffer> {
  if (n & (n - 1)) throw new Error('shapedNoise: n must be a power of two')
  const re = new Float64Array(n), im = new Float64Array(n)
  const r = rng(seed)
  const b0 = bands[0], bLast = bands[bands.length - 1], maxBand = bands.length - 2
  const invLogStep = 1 / Math.log2(bands[1] / b0)
  const invB0 = 1 / b0
  const df = rate / n
  const half = n >> 1
  for (let k = 1; k < half; k++) {
    // a band's power spread over its bins: magnitude per bin goes as 1/sqrt(f) for a flat third-octave level
    const f = k * df
    let lv: number
    if (f <= b0) lv = db[0]
    else if (f >= bLast) lv = db[db.length - 1]
    else {
      const x = Math.log2(f * invB0) * invLogStep
      const b = x < maxBand ? Math.floor(x) : maxBand
      lv = db[b] + (db[b + 1] - db[b]) * (x - b)
    }
    const m = 10 ** (lv * 0.05) / Math.sqrt(f)
    const a = r() * Math.PI * 2
    const c = m * Math.cos(a), s = m * Math.sin(a)
    re[k] = c
    im[k] = -s // pre-conjugated for inverse FFT
    re[n - k] = c
    im[n - k] = s
  }
  for (let i = 1, j = 0; i < n; i++) {
    let bit = half
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t }
  }
  // Stage len = 2 has trivial twiddle (1, 0).
  for (let i = 0; i < n; i += 2) {
    const p = i, q = i + 1
    const vr = re[q], vi = im[q]
    re[q] = re[p] - vr; im[q] = im[p] - vi
    re[p] += vr; im[p] += vi
  }
  if (n >= 4) {
    // Precompute half-circle twiddles using quarter-wave symmetry (n/4 trig calls total).
    const cosT = new Float64Array(half)
    const sinT = new Float64Array(half)
    const quarter = n >> 2
    const baseAng = (-2 * Math.PI) / n
    for (let k = 0; k < quarter; k++) {
      const c = Math.cos(baseAng * k), s = Math.sin(baseAng * k)
      cosT[k] = c; sinT[k] = s
      cosT[k + quarter] = s; sinT[k + quarter] = -c
    }
    for (let len = 4; len <= n; len <<= 1) {
      const h = len >> 1
      const step = n / len
      for (let i = 0; i < n; i += len) {
        for (let k = 0, tw = 0; k < h; k++, tw += step) {
          const c = cosT[tw], s = sinT[tw]
          const p = i + k, q = p + h
          const vr = re[q] * c - im[q] * s, vi = re[q] * s + im[q] * c
          re[q] = re[p] - vr; im[q] = im[p] - vi
          re[p] += vr; im[p] += vi
        }
      }
    }
  }
  const out = new Float32Array(n)
  let sum = 0
  for (let i = 0; i < n; i++) sum += re[i] * re[i]
  const g = sum > 0 ? 1 / Math.sqrt(sum / n) : 0
  for (let i = 0; i < n; i++) out[i] = re[i] * g
  return out
}
