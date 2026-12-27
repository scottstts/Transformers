import { DataTexture, FloatType, NearestFilter, RedFormat, type Node } from 'three/webgpu'
import { clamp, float, floor, int, ivec2, select, textureLoad, uniform, vec2 } from 'three/tsl'
import { cellOf, fillPolygon, flattenPolygon, gridOver, insideFlatPolygon, type Grid } from './polygon'
import type { CitadelPlan, CitadelSite, Surface } from './plan'

/**
 * The citadel's walkable floor (plan.ts `floor`): one height and one surface
 * class per point, from its primitives (level polygons and ramps). The floor
 * is single-valued, so a point lies on at most one level.
 *
 * - CPU: the exact height and class at a world point, accelerated by a 2 m
 *   exact interior grid (`fastPiece` / `fastSurface`: any cell crossed by a
 *   polygon edge falls back to exact binned polygon containment on the 8 m
 *   grid; untouched interior and empty cells answer in O(1)).
 * - GPU: a floor map (`node`): every 0.5 m cell's height and class in one
 *   float, for marks drawn over the floor (their height and the level they
 *   belong to) and the ambient occlusion's slices. Off the floor it reads as
 *   sand at height 0, the desert's pad.
 */

export const SURFACES: readonly Surface[] = ['sand', 'ceramic', 'deck']
/** A surface's code in the floor map (its index in SURFACES). */
export const SURFACE_CODE: Record<Surface, number> = { sand: 0, ceramic: 1, deck: 2 }
/** The floor map packs a cell as height + CLASS_STEP * class (heights stay far below it; float32 keeps 0.3 mm there). */
const CLASS_STEP = 1000
const BIN = 8
const FAST_CELL = 2
const MAP_CELL = 0.5

interface Piece {
  poly: ReadonlyArray<readonly [number, number]>
  verts: Float64Array
  x0: number
  z0: number
  x1: number
  z1: number
  /** level: y0 = y1; a ramp rises from y0 at (ax, az) along (ux, uz)/len to y1 */
  y0: number
  y1: number
  ax: number
  az: number
  ux: number
  uz: number
  len: number
  code: number
}

export class CitadelFloor {
  private readonly pieces: Piece[]
  private readonly patches: Piece[]
  private readonly bins: Grid
  /** CSR bins: the pieces (and, offset by pieces.length, patches) over each bin */
  private readonly start: Int32Array
  private readonly items: Int32Array
  /** Exact 2 m fast-path grid: -2 empty, >= 0 single covering piece/surface, -1 boundary fallback. */
  private readonly fast: Grid
  private readonly fastPiece: Int32Array
  private readonly fastSurface: Int8Array
  private readonly site: CitadelSite
  private readonly c: number
  private readonly s: number
  private last = -1
  /** the floor map: a 0.5 m grid of the fort frame and its packed cells */
  readonly map: Grid
  readonly cells: Float32Array
  /** CPU-only coverage of the floor raster, distinguishing a sand floor at 0 from no floor. */
  private readonly coverage: Uint8Array
  private readonly texture: DataTexture
  private readonly cosYaw = uniform(0)
  private readonly sinYaw = uniform(0)

  constructor(plan: CitadelPlan) {
    this.site = plan.site
    this.c = Math.cos(plan.site.yaw)
    this.s = Math.sin(plan.site.yaw)
    this.cosYaw.value = this.c
    this.sinYaw.value = this.s
    this.pieces = plan.floor.map((f) => piece(f.polygon, f.kind === 'ramp' ? f.y : [f.y, f.y], f.kind === 'ramp' ? f.axis : null, SURFACE_CODE[f.surface]))
    this.patches = plan.surfaces.map((p) => piece(p.polygon, [p.y, p.y], null, SURFACE_CODE[p.surface]))
    const { x0, z0, x1, z1 } = plan.bounds
    this.bins = gridOver(x0 - BIN, z0 - BIN, x1 + BIN, z1 + BIN, BIN)
    const all = [...this.pieces, ...this.patches]
    const counts = new Int32Array(this.bins.nx * this.bins.nz + 1)
    const each = (p: Piece, visit: (bin: number) => void): void => {
      const g = this.bins
      const i0 = Math.floor((p.x0 - g.x0) / BIN), i1 = Math.floor((p.x1 - g.x0) / BIN)
      const j0 = Math.floor((p.z0 - g.z0) / BIN), j1 = Math.floor((p.z1 - g.z0) / BIN)
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) visit(j * g.nx + i)
    }
    for (const p of all) each(p, (b) => counts[b + 1]++)
    for (let b = 0; b < counts.length - 1; b++) counts[b + 1] += counts[b]
    this.start = counts
    this.items = new Int32Array(counts[counts.length - 1])
    const fill = counts.slice()
    all.forEach((p, k) => each(p, (b) => { this.items[fill[b]++] = k }))

    // Exact 2 m fast-path grid: any cell touched by any polygon edge is marked -1 (exact fallback);
    // untouched cells have constant containment over their entire square.
    this.fast = gridOver(x0 - FAST_CELL, z0 - FAST_CELL, x1 + FAST_CELL, z1 + FAST_CELL, FAST_CELL)
    const fn = this.fast.nx * this.fast.nz
    const fastPiece = this.fastPiece = new Int32Array(fn).fill(-2)
    const fastSurface = this.fastSurface = new Int8Array(fn).fill(-2)
    for (let i = 0; i < this.pieces.length; i++) markPolygonEdges(this.fast, this.pieces[i].verts, fastPiece)
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i]
      fillPolygon(this.fast, p.poly, (cell) => {
        const cur = fastPiece[cell]
        if (cur === -1) return
        if (cur === -2) {
          fastPiece[cell] = i
        } else {
          const prev = this.pieces[cur]
          if (p.y0 !== p.y1 || prev.y0 !== prev.y1) fastPiece[cell] = -1
          else if (p.y0 > prev.y0) fastPiece[cell] = i
        }
      })
    }
    for (let c = 0; c < fn; c++) {
      const fp = fastPiece[c]
      fastSurface[c] = fp >= 0 ? this.pieces[fp].code : fp
    }
    for (let i = 0; i < this.patches.length; i++) markPolygonEdges(this.fast, this.patches[i].verts, fastSurface)
    for (let i = 0; i < this.patches.length; i++) {
      const p = this.patches[i]
      fillPolygon(this.fast, p.poly, (cell) => {
        if (fastSurface[cell] === -1) return
        const fp = fastPiece[cell]
        if (fp < 0) return
        const base = this.pieces[fp]
        if (base.y0 !== base.y1) fastSurface[cell] = -1
        else if (Math.abs(p.y0 - base.y0) < 0.05) fastSurface[cell] = p.code
      })
    }

    // the floor map: each primitive over the cells whose centres it holds, then the surface patches on their level
    this.map = gridOver(x0 - 2, z0 - 2, x1 + 2, z1 + 2, MAP_CELL)
    const n = this.map.nx * this.map.nz
    const height = new Float32Array(n).fill(-Infinity)
    const code = new Uint8Array(n)
    const mx0 = this.map.x0, mz0 = this.map.z0, mnx = this.map.nx
    for (let pi = 0; pi < this.pieces.length; pi++) {
      const p = this.pieces[pi]
      if (p.y0 === p.y1) {
        const py = p.y0, pc = p.code
        fillPolygon(this.map, p.poly, (cell) => {
          if (py > height[cell]) { height[cell] = py; code[cell] = pc }
        })
      } else {
        fillPolygon(this.map, p.poly, (cell) => {
          const row = (cell / mnx) | 0
          const col = cell - row * mnx
          const y = levelAt(p, mx0 + (col + 0.5) * MAP_CELL, mz0 + (row + 0.5) * MAP_CELL)
          if (y > height[cell]) { height[cell] = y; code[cell] = p.code }
        })
      }
    }
    for (let pi = 0; pi < this.patches.length; pi++) {
      const p = this.patches[pi]
      const py = p.y0, pc = p.code
      fillPolygon(this.map, p.poly, (cell) => { if (Math.abs(height[cell] - py) < 0.05) code[cell] = pc })
    }
    this.cells = new Float32Array(n)
    this.coverage = new Uint8Array(n)
    for (let k = 0; k < n; k++) {
      const has = height[k] === -Infinity ? 0 : 1
      this.coverage[k] = has
      this.cells[k] = has ? height[k] + CLASS_STEP * code[k] : 0
    }
    this.texture = new DataTexture(this.cells, this.map.nx, this.map.nz, RedFormat, FloatType)
    this.texture.minFilter = this.texture.magFilter = NearestFilter
    this.texture.generateMipmaps = false
    this.texture.needsUpdate = true
  }

  /** world (x, z) into the fort frame */
  private local(x: number, z: number): { x: number; z: number } {
    const dx = x - this.site.x, dz = z - this.site.z
    _p.x = dx * this.c - dz * this.s
    _p.z = dx * this.s + dz * this.c
    return _p
  }

  /** The floor primitive under a fort-frame point (index), or -1. */
  private find(x: number, z: number): number {
    const last = this.last
    if (last >= 0 && holds(this.pieces[last], x, z)) return last
    const b = cellOf(this.bins, x, z)
    if (b < 0) return -1
    let best = -1, top = -Infinity
    const end = this.start[b + 1], count = this.pieces.length
    for (let k = this.start[b]; k < end; k++) {
      const i = this.items[k]
      if (i >= count) continue
      const p = this.pieces[i]
      if (!holds(p, x, z)) continue
      // on a shared edge between levels, the higher one
      const y = levelAt(p, x, z)
      if (y > top) { top = y; best = i }
    }
    if (best >= 0) this.last = best
    return best
  }

  /** Floor height at a world point (m), or NaN off the floor. */
  height(x: number, z: number): number {
    const dx = x - this.site.x, dz = z - this.site.z
    const lx = dx * this.c - dz * this.s
    const lz = dx * this.s + dz * this.c
    const fg = this.fast
    const fi = Math.floor((lx - fg.x0) * (1 / FAST_CELL))
    const fj = Math.floor((lz - fg.z0) * (1 / FAST_CELL))
    if (fi < 0 || fj < 0 || fi >= fg.nx || fj >= fg.nz) return NaN
    const fp = this.fastPiece[fj * fg.nx + fi]
    if (fp === -2) return NaN
    if (fp >= 0) return levelAt(this.pieces[fp], lx, lz)
    const i = this.find(lx, lz)
    return i < 0 ? NaN : levelAt(this.pieces[i], lx, lz)
  }

  /** Constant-time CPU read of the GPU floor raster for startup bakes; NaN off the floor. */
  rasterHeight(x: number, z: number): number {
    const p = this.local(x, z), m = this.map
    const i = Math.floor((p.x - m.x0) / m.cell), j = Math.floor((p.z - m.z0) / m.cell)
    if (i < 0 || j < 0 || i >= m.nx || j >= m.nz) return NaN
    const k = j * m.nx + i
    if (!this.coverage[k]) return NaN
    const v = this.cells[k]
    return v - CLASS_STEP * Math.floor(v / CLASS_STEP + 1e-4)
  }

  /** Batch-sample the GPU floor raster over a world square grid `(x0, z0)` with step `cell` into `out`. */
  sampleRasterGrid(x0: number, z0: number, cell: number, cells: number, out: Float32Array): void {
    const m = this.map
    const invM = 1 / m.cell
    const mx0 = m.x0, mz0 = m.z0, mnx = m.nx, mnz = m.nz
    const cov = this.coverage, data = this.cells
    const sx = this.site.x, sz = this.site.z, c = this.c, s = this.s
    const dLxDi = cell * c * invM, dLzDi = cell * s * invM
    for (let j = 0; j < cells; j++) {
      const wz = z0 + (j + 0.5) * cell
      const dz = wz - sz
      const wx0 = x0 + 0.5 * cell
      const dx0 = wx0 - sx
      let u = (dx0 * c - dz * s - mx0) * invM
      let v = (dx0 * s + dz * c - mz0) * invM
      const row = j * cells
      for (let i = 0; i < cells; i++) {
        const mi = Math.floor(u), mj = Math.floor(v)
        if (mi >= 0 && mj >= 0 && mi < mnx && mj < mnz) {
          const k = mj * mnx + mi
          if (cov[k]) {
            const val = data[k]
            out[row + i] = val - CLASS_STEP * Math.floor(val / CLASS_STEP + 1e-4)
          } else {
            out[row + i] = NaN
          }
        } else {
          out[row + i] = NaN
        }
        u += dLxDi
        v += dLzDi
      }
    }
  }

  /** Surface class at a world point, or null off the floor. */
  surface(x: number, z: number): Surface | null {
    const dx = x - this.site.x, dz = z - this.site.z
    const lx = dx * this.c - dz * this.s
    const lz = dx * this.s + dz * this.c
    const fg = this.fast
    const fi = Math.floor((lx - fg.x0) * (1 / FAST_CELL))
    const fj = Math.floor((lz - fg.z0) * (1 / FAST_CELL))
    if (fi < 0 || fj < 0 || fi >= fg.nx || fj >= fg.nz) return null
    const fs = this.fastSurface[fj * fg.nx + fi]
    if (fs === -2) return null
    if (fs >= 0) return SURFACES[fs]
    const i = this.find(lx, lz)
    if (i < 0) return null
    const piece = this.pieces[i]
    const y = levelAt(piece, lx, lz)
    const b = cellOf(this.bins, lx, lz)
    for (let k = this.start[b]; k < this.start[b + 1]; k++) {
      const j = this.items[k] - this.pieces.length
      if (j < 0) continue
      const patch = this.patches[j]
      if (Math.abs(patch.y0 - y) < 0.05 && holds(patch, lx, lz)) return SURFACES[patch.code]
    }
    return SURFACES[piece.code]
  }

  /**
   * The floor map at a world xz node: (height, surface code). Off the map,
   * and off the floor within it, sand at 0.
   */
  node(xz: Node<'vec2'>): { height: Node<'float'>; code: Node<'float'> } {
    const m = this.map
    const d = xz.sub(vec2(this.site.x, this.site.z))
    const lx = d.x.mul(this.cosYaw).sub(d.y.mul(this.sinYaw))
    const lz = d.x.mul(this.sinYaw).add(d.y.mul(this.cosYaw))
    const i = floor(lx.sub(m.x0).div(m.cell)), j = floor(lz.sub(m.z0).div(m.cell))
    const on = i.greaterThanEqual(0).and(j.greaterThanEqual(0)).and(i.lessThan(m.nx)).and(j.lessThan(m.nz))
    const texel = textureLoad(this.texture, ivec2(int(clamp(i, 0, m.nx - 1)), int(clamp(j, 0, m.nz - 1)))).r
    const v = select(on, texel, float(0))
    const code = floor(v.div(CLASS_STEP).add(1e-4))
    return { height: v.sub(code.mul(CLASS_STEP)) as Node<'float'>, code: code as Node<'float'> }
  }
}

/** Mark every grid cell touched by any edge of a flattened polygon with -1 (including grid-line neighbours). */
function markPolygonEdges(g: Grid, verts: Float64Array, cells: Int32Array | Int8Array): void {
  const len = verts.length
  const inv = 1 / g.cell, x0 = g.x0, z0 = g.z0, nx = g.nx, nz = g.nz
  const mark = (i: number, j: number): void => {
    if (i >= 0 && j >= 0 && i < nx && j < nz) cells[j * nx + i] = -1
  }
  const markNear = (u: number, v: number): void => {
    const i0 = Math.floor(u - 1e-6), i1 = Math.floor(u + 1e-6)
    const j0 = Math.floor(v - 1e-6), j1 = Math.floor(v + 1e-6)
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) mark(i, j)
  }
  for (let p = 0, q = len - 2; p < len; q = p, p += 2) {
    const u0 = (verts[q] - x0) * inv, v0 = (verts[q + 1] - z0) * inv
    const u1 = (verts[p] - x0) * inv, v1 = (verts[p + 1] - z0) * inv
    markNear(u0, v0)
    markNear(u1, v1)
    const du = u1 - u0, dv = v1 - v0
    if (Math.abs(du) < 1e-9) {
      const i0 = Math.floor(u0 - 1e-6), i1 = Math.floor(u0 + 1e-6)
      const jLo = Math.max(0, Math.floor(Math.min(v0, v1) - 1e-6))
      const jHi = Math.min(nz - 1, Math.floor(Math.max(v0, v1) + 1e-6))
      for (let j = jLo; j <= jHi; j++) for (let i = i0; i <= i1; i++) mark(i, j)
      continue
    }
    if (Math.abs(dv) < 1e-9) {
      const j0 = Math.floor(v0 - 1e-6), j1 = Math.floor(v0 + 1e-6)
      const iLo = Math.max(0, Math.floor(Math.min(u0, u1) - 1e-6))
      const iHi = Math.min(nx - 1, Math.floor(Math.max(u0, u1) + 1e-6))
      for (let j = j0; j <= j1; j++) for (let i = iLo; i <= iHi; i++) mark(i, j)
      continue
    }
    let i = Math.floor(u0), j = Math.floor(v0)
    const endI = Math.floor(u1), endJ = Math.floor(v1)
    const sx = du > 0 ? 1 : -1, sz = dv > 0 ? 1 : -1
    const stepX = 1 / Math.abs(du), stepZ = 1 / Math.abs(dv)
    let nextX = ((sx > 0 ? i + 1 : i) - u0) / du
    let nextZ = ((sz > 0 ? j + 1 : j) - v0) / dv
    mark(i, j)
    for (let left = Math.abs(endI - i) + Math.abs(endJ - j) + 2; (i !== endI || j !== endJ) && left-- > 0;) {
      if (Math.abs(nextX - nextZ) < 1e-7) {
        mark(i + sx, j)
        mark(i, j + sz)
        i += sx; j += sz; nextX += stepX; nextZ += stepZ
      } else if (nextX < nextZ) {
        i += sx; nextX += stepX
      } else {
        j += sz; nextZ += stepZ
      }
      mark(i, j)
    }
  }
}

function piece(poly: ReadonlyArray<readonly [number, number]>, y: readonly [number, number], axis: readonly [readonly [number, number], readonly [number, number]] | null, code: number): Piece {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
  for (let i = 0; i < poly.length; i++) {
    const x = poly[i][0], z = poly[i][1]
    if (x < x0) x0 = x
    if (z < z0) z0 = z
    if (x > x1) x1 = x
    if (z > z1) z1 = z
  }
  const ax = axis ? axis[0][0] : 0, az = axis ? axis[0][1] : 0
  const ux = axis ? axis[1][0] - ax : 1, uz = axis ? axis[1][1] - az : 0
  const len = Math.hypot(ux, uz) || 1
  return { poly, verts: flattenPolygon(poly), x0, z0, x1, z1, y0: y[0], y1: y[1], ax, az, ux: ux / len, uz: uz / len, len, code }
}

function holds(p: Piece, x: number, z: number): boolean {
  return x >= p.x0 && x <= p.x1 && z >= p.z0 && z <= p.z1 && insideFlatPolygon(p.verts, x, z)
}

/** The primitive's height at a fort-frame point: its level, or the ramp's plane through its step midpoints. */
function levelAt(p: Piece, x: number, z: number): number {
  if (p.y0 === p.y1) return p.y0
  const t = Math.min(1, Math.max(0, ((x - p.ax) * p.ux + (z - p.az) * p.uz) / p.len))
  return p.y0 + (p.y1 - p.y0) * t
}

const _p = { x: 0, z: 0 }
