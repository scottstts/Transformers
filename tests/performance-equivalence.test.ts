import { describe, expect, it } from 'vitest'
import { BoxGeometry, DirectionalLight, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, Raycaster, Scene, Vector3 } from 'three/webgpu'
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js'
import { mirrorCitadel } from '../tools/mirror'
import { citadelPlan, type CitadelPlan, type FloorPiece, type Surface, type SurfacePatch } from '../src/worlds/desert/citadel/plan'
import { CitadelFloor } from '../src/worlds/desert/citadel/floor'
import { insidePolygon } from '../src/worlds/desert/citadel/polygon'
import { CitadelNav } from '../src/game/enemies/navigation'
import { ColliderGrid } from '../src/game/collide'
import { bandpass, rng, shapedNoise, synthesise, type SpectralGrid, type SpectralModel } from '../src/audio/spectral'
import { canStrike } from '../src/content/soldier/can-bank'
import { strikeTake } from '../src/content/commander/strike-bank'
import { FollowCamera } from '../src/game/follow-camera'
import { createMotionState } from '../src/game/types'
import { SunShadowNode } from '../src/rendering/sun-shadow'
import { HordeRenderer, type HordeInstance } from '../src/content/soldier/horde-renderer'
import { readSoldier } from './support/assets'
import { DesertTerrain } from '../src/worlds/desert/terrain'
import { DesertSurface } from '../src/worlds/desert/surface'

function referenceFloor(plan: CitadelPlan, wx: number, wz: number): { height: number; surface: Surface | null } {
  const c = Math.cos(plan.site.yaw), s = Math.sin(plan.site.yaw)
  const dx = wx - plan.site.x, dz = wz - plan.site.z
  const lx = dx * c - dz * s
  const lz = dx * s + dz * c
  const levelAt = (p: FloorPiece): number => {
    if (p.kind === 'flat') return p.y
    const [a, b] = p.axis
    const ux = b[0] - a[0], uz = b[1] - a[1]
    const t = Math.max(0, Math.min(1, ((lx - a[0]) * ux + (lz - a[1]) * uz) / (ux * ux + uz * uz)))
    return p.y[0] + (p.y[1] - p.y[0]) * t
  }
  let best: FloorPiece | null = null, top = -Infinity
  for (const p of plan.floor) {
    if (!insidePolygon(p.polygon, lx, lz)) continue
    const y = levelAt(p)
    if (y > top) { top = y; best = p }
  }
  if (!best) return { height: NaN, surface: null }
  let surf: Surface = best.surface
  for (const patch of plan.surfaces as SurfacePatch[]) {
    if (insidePolygon(patch.polygon, lx, lz)) { surf = patch.surface; break }
  }
  return { height: top, surface: surf }
}

describe('optimization equivalence invariants', () => {
  it('CitadelFloor fast-lookup grid and batch raster sampler match exact reference', async () => {
    const asset = await mirrorCitadel()
    const plan = citadelPlan(asset.plan)
    const floor = new CitadelFloor(plan)
    const r = rng(0x123456)
    const { x0, z0, x1, z1 } = plan.bounds
    const c = Math.cos(plan.site.yaw), s = Math.sin(plan.site.yaw)
    const toWorld = (lx: number, lz: number): [number, number] => [
      plan.site.x + lx * c + lz * s,
      plan.site.z - lx * s + lz * c,
    ]

    // Test 2,000 random points across the entire bounds plus yard centres and ramp midpoints.
    const samples: Array<[number, number]> = []
    for (let i = 0; i < 2000; i++) {
      samples.push(toWorld(x0 - 10 + r() * (x1 - x0 + 20), z0 - 10 + r() * (z1 - z0 + 20)))
    }
    for (const sec of plan.sectors) samples.push(toWorld(sec.yard.at[0], sec.yard.at[1]))
    for (const p of plan.floor) {
      if (p.kind === 'ramp') {
        samples.push(toWorld((p.axis[0][0] + p.axis[1][0]) * 0.5, (p.axis[0][1] + p.axis[1][1]) * 0.5))
      }
    }
    for (const [wx, wz] of samples) {
      const ref = referenceFloor(plan, wx, wz)
      const h = floor.height(wx, wz)
      const surf = floor.surface(wx, wz)
      if (Number.isNaN(ref.height)) {
        expect(Number.isNaN(h)).toBe(true)
        expect(surf).toBeNull()
      } else {
        expect(h).toBeCloseTo(ref.height, 9)
        expect(surf).toBe(ref.surface)
      }
    }

    // Batch raster sampler must match point-wise rasterHeight bit-for-bit.
    const cells = 128
    const size = 600
    const cell = size / cells
    const rx0 = plan.site.x - size * 0.5
    const rz0 = plan.site.z - size * 0.5
    const batch = new Float32Array(cells * cells)
    floor.sampleRasterGrid(rx0, rz0, cell, cells, batch)
    for (let j = 0; j < cells; j++) {
      for (let i = 0; i < cells; i++) {
        const expected = floor.rasterHeight(rx0 + (i + 0.5) * cell, rz0 + (j + 0.5) * cell)
        const actual = batch[j * cells + i]
        if (Number.isNaN(expected)) expect(Number.isNaN(actual)).toBe(true)
        else expect(actual).toBe(expected)
      }
    }
  })

  it('CitadelNav direct collider rasterization and Dial Dijkstra match reference', () => {
    const plan: CitadelPlan = {
      site: { x: 0, z: 0, yaw: 0 },
      outline: [[-30, -30], [30, -30], [30, 30], [-30, 30]],
      sectors: [
        { index: 0, role: 'forecourt', tier: 0, polygon: [[-30, -30], [0, -30], [0, 30], [-30, 30]], yard: { at: [-15, 0], r: 8 }, garrison: 4, bounds: { at: [-15, 0], r: 30 } },
        { index: 1, role: 'hangars', tier: 0, polygon: [[0, -30], [30, -30], [30, 30], [0, 30]], yard: { at: [15, 0], r: 8 }, garrison: 4, bounds: { at: [15, 0], r: 30 } },
      ],
      gates: [
        { id: 'g0', kind: 'spur', at: [0, 0], out: [1, 0], inside: [-4, 0], outside: [4, 0], width: 6, sectors: [0, 1], y: 0 },
      ],
      nav: [[-1, 0], [0, -1]],
      floor: [],
      surfaces: [],
      spawns: [],
      posts: [],
      segments: [
        { ax: 0, az: -28, bx: 0, bz: -5, r: 1.5 },
        { ax: 0, az: 5, bx: 0, bz: 28, r: 1.5 },
      ],
      circles: [{ x: -6, z: 0, r: 2.2 }],
      barrier: 40,
      outer: 30,
      bounds: { x0: -30, z0: -30, x1: 30, z1: 30 },
    }
    const radius = 1.1
    const grid = new ColliderGrid(plan.segments, plan.circles, 8)
    const nav = new CitadelNav(plan, radius, grid)
    const internal = nav as unknown as {
      x0: number; z0: number; nx: number; nz: number
      open: Uint8Array
      fields: Map<number, { i0: number; j0: number; nx: number; nz: number; d: Uint16Array }>
    }
    const cell = 2
    const inflated = radius + 0.3
    // Every cell's open bit must match ColliderGrid.pushOut clearance (with MARGIN = 0.3 m).
    const probe = { x: 0, z: 0 }
    const contact = { nx: 0, nz: 0, depth: 0 }
    for (let j = 0; j < internal.nz; j++) {
      for (let i = 0; i < internal.nx; i++) {
        probe.x = internal.x0 + (i + 0.5) * cell
        probe.z = internal.z0 + (j + 0.5) * cell
        const expected = grid.pushOut(probe, inflated, contact) ? 0 : 1
        expect(internal.open[j * internal.nx + i]).toBe(expected)
      }
    }
    // Verify gate 0 inside-waypoint field (key 0, target [-4, 0]) matches textbook Dijkstra on the same sub-box.
    const f = internal.fields.get(0)!
    expect(f).toBeDefined()
    const n = f.nx * f.nz
    const ref = new Uint16Array(n).fill(0xffff)
    const seen = new Uint8Array(n)
    const goalI = Math.floor((-4 - internal.x0) / cell) - f.i0
    const goalJ = Math.floor((0 - internal.z0) / cell) - f.j0
    const goalK = goalJ * f.nx + goalI
    ref[goalK] = 0
    const dirs: ReadonlyArray<[number, number, number]> = [
      [1, 0, 10], [-1, 0, 10], [0, 1, 10], [0, -1, 10],
      [1, 1, 14], [1, -1, 14], [-1, 1, 14], [-1, -1, 14],
    ]
    for (;;) {
      let best = -1, bestD = 0xffff
      for (let k = 0; k < n; k++) if (!seen[k] && ref[k] < bestD) { bestD = ref[k]; best = k }
      if (best < 0) break
      seen[best] = 1
      const li = best % f.nx, lj = (best - li) / f.nx
      const gi = f.i0 + li, gj = f.j0 + lj
      for (const [di, dj, cost] of dirs) {
        const nli = li + di, nlj = lj + dj
        if (nli < 0 || nlj < 0 || nli >= f.nx || nlj >= f.nz) continue
        const ngi = gi + di, ngj = gj + dj
        if (!internal.open[ngj * internal.nx + ngi]) continue
        if (di && dj && (!internal.open[gj * internal.nx + ngi] || !internal.open[ngj * internal.nx + gi])) continue
        const nk = nlj * f.nx + nli
        const nd = bestD + cost
        if (nd < ref[nk]) ref[nk] = nd
      }
    }
    expect(f.d).toEqual(ref)
    // Check that navigating around the central obstacle routes from sector 0 toward sector 1.
    const nextPt = { x: 0, z: 0 }
    expect(nav.next(-14, 0, 0, 1, nextPt)).toBe(true)
    expect(nextPt.x).toBeGreaterThan(-14)
  })

  it('shapedNoise FFT matches direct inverse DFT to float32 precision', () => {
    const n = 256
    const rate = 48000
    const bands = [100, 200, 400, 800, 1600, 3200]
    const db = [-6, 0, -3, -8, -12, -18]
    const seed = 0x51a7
    const actual = shapedNoise(n, rate, bands, db, seed)

    // Direct O(n^2) reference IDFT using the exact same spectrum & PRNG.
    const re = new Float64Array(n), im = new Float64Array(n)
    const r = rng(seed)
    const level = (f: number): number => {
      if (f <= bands[0]) return db[0]
      if (f >= bands[bands.length - 1]) return db[db.length - 1]
      const x = Math.log2(f / bands[0]) / Math.log2(bands[1] / bands[0])
      const b = Math.min(bands.length - 2, Math.floor(x))
      return db[b] + (db[b + 1] - db[b]) * (x - b)
    }
    for (let k = 1; k < n / 2; k++) {
      const f = (k * rate) / n
      const m = 10 ** (level(f) / 20) / Math.sqrt(f)
      const a = r() * Math.PI * 2
      re[k] = m * Math.cos(a); im[k] = m * Math.sin(a)
      re[n - k] = re[k]; im[n - k] = -im[k]
    }
    const raw = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      let acc = 0
      for (let k = 0; k < n; k++) {
        const ang = (2 * Math.PI * k * i) / n
        acc += re[k] * Math.cos(ang) - im[k] * Math.sin(ang)
      }
      raw[i] = acc
    }
    let sum = 0
    for (let i = 0; i < n; i++) sum += raw[i] * raw[i]
    const g = 1 / Math.sqrt(sum / n)
    let maxErr = 0
    for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(actual[i] - raw[i] * g))
    expect(maxErr).toBeLessThan(1e-5)
  })

  it('fused synthesise matches multi-pass reference for plain and shimmering partials', () => {
    const rate = 24000
    const model: SpectralModel = {
      bands: [
        [-10, -4, -18, -32],
        [-14, -8, -22, -40],
        [-20, -12, -26, -44],
      ],
      partials: [
        { f: 440, env: [-6, -2, -14, -30] },
        { f: 1120, env: [-12, -8, -20, -38] },
      ],
    }
    for (const shimmer of [0, 0.015]) {
      const grid: SpectralGrid = { bands: [250, 1000, 4000], times: [5, 40, 140, 320], seconds: 0.35, q: 4.2, shimmer }
      const vary = { stretch: 0.08, tilt: 1.5, detune: 0.02 }
      const actual = synthesise(model, grid, 0xbeef, rate, vary, 0.9)

      // Multi-pass reference
      const n = Math.round(grid.seconds * rate)
      const ref = new Float32Array(n)
      const r = rng(0xbeef)
      const stretch = 1 + (r() * 2 - 1) * vary.stretch
      let walk = 0
      const tilt = grid.bands.map(() => (walk = walk * 0.7 + (r() * 2 - 1) * vary.tilt * 0.5))
      const band = new Float32Array(n)
      const shapeRef = (x: Float32Array, env: readonly number[], offset: number, scale: number): void => {
        const last = grid.times.length - 1
        const toSample = (ms: number): number => (ms * stretch * rate) / 1000
        let i = 0
        const first = Math.min(n, Math.max(0, Math.ceil(toSample(grid.times[0]))))
        const g0 = scale * 10 ** ((env[0] + offset) / 20)
        for (; i < first; i++) x[i] *= g0
        for (let k = 0; k <= last && i < n; k++) {
          const a = k < last ? k : last - 1
          const t0 = grid.times[a], t1 = grid.times[a + 1]
          const slope = (env[a + 1] - env[a]) / (t1 - t0)
          const end = k < last ? Math.min(n, Math.ceil(toSample(grid.times[k + 1]))) : n
          if (end <= i) continue
          const ms = (i * 1000) / (rate * stretch)
          let g = scale * 10 ** ((env[a] + slope * (ms - t0) + offset) / 20)
          const step = 10 ** ((slope * 1000) / (rate * stretch) / 20)
          for (; i < end; i++) { x[i] *= g; g *= step }
        }
      }
      grid.bands.forEach((f, b) => {
        for (let i = 0; i < n; i++) band[i] = r() * 2 - 1
        bandpass(band, rate, f, grid.q)
        shapeRef(band, model.bands[b], tilt[b], 1 / Math.sqrt((1 / 3) * ((Math.PI * f) / (2 * grid.q)) / (rate / 2)))
        for (let i = 0; i < n; i++) ref[i] += band[i]
      })
      for (const p of model.partials) {
        const w = (2 * Math.PI * p.f * (1 + (r() * 2 - 1) * vary.detune)) / rate
        let ph1 = r() * Math.PI * 2, ph2 = r() * Math.PI * 2
        const w1 = w * (1 - shimmer * (0.3 + 0.4 * r())), w2 = w * (1 + shimmer * (0.3 + 0.4 * r()))
        for (let i = 0; i < n; i++) {
          if (shimmer > 0) { ph1 += w1; ph2 += w2; band[i] = Math.sin(ph1) + Math.sin(ph2) }
          else { ph1 += w; band[i] = Math.sin(ph1) }
        }
        shapeRef(band, p.env, 0, shimmer > 0 ? 1 : Math.SQRT2)
        for (let i = 0; i < n; i++) ref[i] += band[i]
      }
      const fadeIn = Math.round(0.001 * rate), fadeOut = Math.max(1, Math.round(0.03 * rate))
      let top = 0
      for (let i = 0; i < n; i++) {
        if (i < fadeIn) ref[i] *= i / fadeIn
        if (i > n - fadeOut) ref[i] *= (n - i) / fadeOut
        top = Math.max(top, Math.abs(ref[i]))
      }
      for (let i = 0; i < n; i++) ref[i] *= 0.9 / top

      let maxErr = 0
      for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(actual[i] - ref[i]))
      expect(maxErr).toBeLessThan(1e-4)
    }
  })

  it('canStrike and strikeTake remain deterministic, finite, and peak-normalised', () => {
    const canA = canStrike(2, 1, 24000), canB = canStrike(2, 1, 24000)
    expect(canA).toEqual(canB)
    let peak = 0
    for (let i = 0; i < canA.length; i++) { expect(Number.isFinite(canA[i])).toBe(true); peak = Math.max(peak, Math.abs(canA[i])) }
    expect(peak).toBeCloseTo(0.9, 5)

    for (const heavy of [false, true]) {
      const strikeA = strikeTake(1, heavy, 24000), strikeB = strikeTake(1, heavy, 24000)
      expect(strikeA).toEqual(strikeB)
      let sPeak = 0
      for (let i = 0; i < strikeA.length; i++) { expect(Number.isFinite(strikeA[i])).toBe(true); sPeak = Math.max(sPeak, Math.abs(strikeA[i])) }
      expect(sPeak).toBeCloseTo(0.9, 5)
    }
  })

  it('FollowCamera spatial obstacle grid matches brute-force raycasting', () => {
    const wallGeo = new BoxGeometry(6, 12, 2)
    const wallMat = new MeshBasicMaterial()
    const obstacles: Mesh[] = []
    const r = rng(0xca3e7a)
    for (let i = 0; i < 60; i++) {
      const m = new Mesh(wallGeo, wallMat)
      m.position.set((r() - 0.5) * 300, 6, (r() - 0.5) * 300)
      m.rotation.y = r() * Math.PI
      m.updateMatrixWorld(true)
      obstacles.push(m)
    }
    const inst = new InstancedMesh(wallGeo, wallMat, 1)
    inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 6, -4))
    inst.instanceMatrix.needsUpdate = true
    inst.updateMatrixWorld(true)
    const allObstacles = [...obstacles, inst]

    const cam = new PerspectiveCamera(45, 16 / 9, 0.1, 1000)
    const canvas = { isConnected: false, addEventListener() {}, removeEventListener() {} } as unknown as HTMLCanvasElement
    const originalDoc = globalThis.document
    const docStub = { addEventListener() {}, removeEventListener() {}, pointerLockElement: null } as unknown as Document
    Object.defineProperty(globalThis, 'document', { value: docStub, configurable: true })
    try {
      const rig = new FollowCamera(cam, canvas, 0, 0)
      rig.setObstacles(allObstacles)
      const internal = rig as unknown as { target: Vector3; unobstructedDistance(p: Vector3): number }
      const ray = new Raycaster()
      const dir = new Vector3()
      const state = createMotionState()
      const root = new Group()
      rig.update(1 / 60, state, root)
      for (let k = 0; k < 40; k++) {
        const tx = (r() - 0.5) * 260, tz = (r() - 0.5) * 260
        const ang = r() * Math.PI * 2, dist = 8 + r() * 14
        internal.target.set(tx, 3, tz)
        const pos = new Vector3(tx + Math.sin(ang) * dist, 4.5, tz + Math.cos(ang) * dist)
        const fast = internal.unobstructedDistance(pos)
        dir.subVectors(pos, internal.target)
        const len = dir.length()
        ray.set(internal.target, dir.multiplyScalar(1 / len))
        ray.near = 0.01
        ray.far = len
        const hit = ray.intersectObjects(allObstacles, false)[0]
        const brute = hit ? Math.max(0, hit.distance - 0.7) : len
        expect(fast).toBeCloseTo(brute, 6)
      }
      rig.dispose()
    } finally {
      Object.defineProperty(globalThis, 'document', { value: originalDoc, configurable: true })
    }
  })

  it('SunShadowNode encodes empty static levels with negative x-extent while preserving inspect()', () => {
    const scene = new Scene()
    const sun = new DirectionalLight(0xffffff, 3)
    sun.position.set(-55, 42, -72)
    scene.add(sun, sun.target)
    const cam = new PerspectiveCamera(45, 16 / 9, 0.1, 1000)
    cam.position.set(0, 6, 0)
    cam.updateMatrixWorld(true)
    const caster = new Mesh(new BoxGeometry(4, 10, 4), new MeshBasicMaterial())
    caster.position.set(0, 5, 0)
    caster.updateMatrixWorld(true)
    const csm = new CSMShadowNode(sun, { cascades: 2, maxFar: 100 })
    const shadow = new SunShadowNode(sun, csm, [{ object: caster, coarsest: 1 }], {
      levels: [{ halfWidth: 24, mapSize: 256 }, { halfWidth: 120, mapSize: 256 }],
      casterHeight: 30,
      margin: 40,
    })
    shadow.follow(cam)
    shadow.updateBefore()
    const levels = (shadow as unknown as { _levels: Array<{ z: number }> })._levels
    // Near the caster both levels are occupied (positive z).
    expect(levels[0].z).toBeGreaterThan(0)
    expect(levels[1].z).toBeGreaterThan(0)
    expect(shadow.inspect().every((l) => !l.empty && l.halfX > 0)).toBe(true)

    // Far in open desert both levels become empty (negative z), while inspect() still reports positive halfX and empty=true.
    cam.position.set(2000, 6, 2000)
    cam.updateMatrixWorld(true)
    shadow.updateBefore()
    expect(levels[0].z).toBeLessThan(0)
    expect(levels[1].z).toBeLessThan(0)
    const info = shadow.inspect()
    expect(info[0].empty).toBe(true)
    expect(info[0].halfX).toBe(24)
    expect(info[1].empty).toBe(true)
    expect(info[1].halfX).toBe(120)
    shadow.dispose()
  })

  it('HordeRenderer tracks previous instance slots in O(1) across reorders and skips empty frames', () => {
    const asset = readSoldier()
    const renderer = new HordeRenderer(asset, { capacity: 16 })
    const makeInst = (d: number): HordeInstance => ({ rows: new Float32Array(asset.manifest.bones.length * 12), heat: 0, dissolve: 0, lights: 1, blade: 0, distance: d })
    const a = makeInst(10), b = makeInst(20), c = makeInst(30)
    const internal = renderer as unknown as { previousSlots: { array: Int32Array }; previousRows: { version: number } }

    // Empty -> empty skips upload work.
    renderer.draw([])
    const v0 = internal.previousRows.version
    renderer.draw([])
    expect(internal.previousRows.version).toBe(v0)

    // Frame 1: [a, b] -> neither existed before.
    renderer.draw([a, b])
    expect(Array.from(internal.previousSlots.array.slice(0, 2))).toEqual([-1, -1])

    // Frame 2: [c, b, a] -> c is new (-1), b was slot 1, a was slot 0.
    renderer.draw([c, b, a])
    expect(Array.from(internal.previousSlots.array.slice(0, 3))).toEqual([-1, 1, 0])
  })

  it('DesertSurface keeps idle contact pools hidden, reveals all under warm(), and retires externally cleared dust', () => {
    const scene = new Scene()
    const terrain = new DesertTerrain([])
    const surface = new DesertSurface(scene, null, terrain, terrain)
    expect(surface.tracks.mesh.visible).toBe(false)
    expect(surface.footprints.mesh.visible).toBe(false)
    expect(surface.scorch.craters.visible).toBe(false)
    expect(surface.scorch.furrows.visible).toBe(false)
    expect(surface.dust.mesh.visible).toBe(false)
    expect(surface.debris.mesh.visible).toBe(false)
    expect(surface.deck.sparks.mesh.visible).toBe(false)

    surface.warm(true)
    expect(surface.tracks.mesh.visible).toBe(true)
    expect(surface.footprints.mesh.visible).toBe(true)
    expect(surface.scorch.craters.visible).toBe(true)
    expect(surface.scorch.furrows.visible).toBe(true)
    expect(surface.dust.mesh.visible).toBe(true)
    expect(surface.debris.mesh.visible).toBe(true)
    expect(surface.deck.sparks.mesh.visible).toBe(true)

    surface.warm(false)
    expect(surface.tracks.mesh.visible).toBe(false)
    expect(surface.footprints.mesh.visible).toBe(false)
    expect(surface.scorch.craters.visible).toBe(false)
    expect(surface.scorch.furrows.visible).toBe(false)
    expect(surface.dust.mesh.visible).toBe(false)

    // Emitting activates dust; external age clear (dust-bench contract) retires and hides it on update.
    surface.burst(new Vector3(0, 0, 0), 1, 12)
    expect(surface.dust.mesh.visible).toBe(true)
    surface.update(1 / 60)
    expect(surface.dust.mesh.visible).toBe(true)
    surface.dust.age.fill(1e9)
    surface.update(0)
    expect(surface.dust.mesh.visible).toBe(false)
    expect(surface.dust.fill).toBe(0)
  })
})
