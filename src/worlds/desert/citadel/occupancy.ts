import type { BufferGeometry, Mesh } from 'three/webgpu'
import { transformPositions } from './camera-chunks'

/**
 * The citadel's solid occupancy over a square grid, top-down, for the AO bake
 * (sky-visibility.ts): per cell its top, and the lower end of the solid span
 * that reaches the top (0 for a body standing on the ground).
 *
 * Each column is resolved from its own surfaces rather than from the lowest
 * and highest points of whatever touches it:
 * - A broad (non-vertical) face crossing a cell's centre is a surface there,
 *   facing up or down. Read downwards, an up face enters a solid and a down
 *   face leaves it: whatever shows its underside has air below. (A winding
 *   count is not used: a bevel strip's up face whose down face misses the
 *   cell centre left it open and stood a lintel on the ground.) A body with
 *   no face under its top stands on the ground: a wall's or a tower's
 *   interior cells hold only their cap and are solid to the ground.
 * - A face with a small projection covers the cells its edges cross (a
 *   broad projected rectangle would invent masses across open courts): an
 *   upright one is solid over its own height, a level one (a narrow cap's
 *   fan) is a surface facing up or down. An upright face leaning out over
 *   the air (a corbel flaring to a crown) is also an underside at its foot:
 *   without it, the next down face below (a band's shoulder) closed the
 *   crown's solid and stood it on the shaft's foot.
 * - The bottom is where the solid reaching the top ends. Low trim, kerbs and
 *   steps under a lintel are a separate span below the gap: they never join
 *   the lintel into a column to the ground.
 *
 * Cells off the walkable floor (building cutouts) are resolved the same way. A
 * cutout follows a module's foot: round a tapering tower it reaches past the
 * shaft, under the crown's overhang. Filled to the ground there, it stood a
 * ring of solid up to the crown round the shaft, and the shaft read its AO
 * from inside it.
 */
export interface Occupancy {
  top: Float32Array
  bottom: Float32Array
}

/** Gaps narrower than this (m) between solids in a column are closed (touching modules). */
const GAP = 0.25
/** Surfaces this close (m) count as level with each other: a part resting on another stays solid through the joint. */
const JOINT = 0.05
const UP = 1, DOWN = -1, SIDE = 0
/** An upright face leaning out over this much (the down component of its unit normal) shows its underside. */
const OVERHANG = 0.2
const OVERHANG_SQ = OVERHANG * OVERHANG
/** Coarse block shift for skipping cells with no undersides in walk 2 (16x16 cell blocks). */
const BLOCK_SHIFT = 4

/**
 * Rasterize `meshes` over `cells`² cells of a square from (x0, z0), `size` m
 * wide. `floor` is each cell's walkable floor height (NaN off it); the floor
 * is the column's least top and is not itself an occluder span.
 *
 * Two walks over the triangles: the first takes the tops and sides and counts
 * each column's surfaces; only a column showing an underside can hold air
 * under its top, so the second keeps the surfaces of those columns alone.
 */
export function rasterizeOccupancy(meshes: readonly Mesh[], cells: number, x0: number, z0: number, size: number, floor: Float32Array, worldCache?: ReadonlyMap<BufferGeometry, Float32Array>): Occupancy {
  const n = cells * cells
  const cell = size / cells
  const top = new Float32Array(n)
  const bottom = new Float32Array(n)
  for (let k = 0; k < n; k++) if (Number.isFinite(floor[k])) top[k] = floor[k]
  // Pre-transform each mesh's vertices once (reusing any already transformed for camera chunks).
  const worlds: Float32Array[] = new Array(meshes.length)
  for (let m = 0; m < meshes.length; m++) {
    const mesh = meshes[m]
    const cached = worldCache?.get(mesh.geometry)
    if (cached) {
      worlds[m] = cached
    } else {
      mesh.updateWorldMatrix(true, false)
      worlds[m] = transformPositions(mesh.geometry, mesh.matrixWorld)
    }
  }
  // 1: tops; sides, each cell's a list (overlapping sides merge, as the resolve would join them); surface counts
  const sides = new Sides(n)
  const counts = new Uint32Array(n + 1)
  const faced = new Uint8Array(n)
  const blockCols = (cells + (1 << BLOCK_SHIFT) - 1) >> BLOCK_SHIFT
  const downBlock = new Uint8Array(blockCols * blockCols)
  walk(meshes, worlds, cells, x0, z0, cell, (k, y, facing) => {
    if (y > top[k]) top[k] = y
    counts[k + 1]++
    if (facing === UP) {
      faced[k] |= 1
    } else {
      faced[k] |= 2
      const row = (k / cells) | 0
      const col = k - row * cells
      downBlock[(row >> BLOCK_SHIFT) * blockCols + (col >> BLOCK_SHIFT)] = 1
    }
  }, (k, low, high) => {
    if (high > top[k]) top[k] = high
    sides.add(k, low, high)
  }, null, blockCols)
  // 2: the surfaces of the columns with an underside, by cell
  for (let k = 0; k < n; k++) counts[k + 1] = (faced[k] & 2 ? counts[k + 1] : 0) + counts[k]
  const ys = new Float32Array(counts[n]), faces = new Int8Array(counts[n])
  const fill = counts.slice(0, n)
  walk(meshes, worlds, cells, x0, z0, cell, (k, y, facing) => {
    if (!(faced[k] & 2)) return
    ys[fill[k]] = y
    faces[fill[k]++] = facing
  }, null, downBlock, blockCols)
  const column = new Column()
  for (let k = 0; k < n; k++) {
    // a column of up faces only stands on the ground
    if (faced[k] === 1) continue
    column.clear()
    for (let e = counts[k]; e < counts[k + 1]; e++) column.surface(ys[e], faces[e])
    for (let e = sides.head[k]; e >= 0; e = sides.next[e]) column.side(sides.low[e], sides.high[e])
    bottom[k] = column.bottom()
  }
  return { top, bottom }
}

/**
 * Every triangle of the meshes in world space, as the cells it occupies: a
 * broad one as a surface at each cell centre inside it; a small one along
 * the cells its edges cross, as a surface if level, else as a side over its
 * height (skipped when `side` is null).
 */
function walk(
  meshes: readonly Mesh[],
  worlds: readonly Float32Array[],
  cells: number,
  x0: number,
  z0: number,
  cell: number,
  surface: (k: number, y: number, facing: number) => void,
  side: ((k: number, low: number, high: number) => void) | null,
  downBlock: Uint8Array | null,
  blockCols: number,
): void {
  const invCell = 1 / cell
  const smallArea2 = 2 * cell * cell
  const lastCell = cells - 1
  let edgeLow = 0, edgeHigh = 0, edgeFacing = SIDE, edgeUnder = false
  const edge = (k: number): void => {
    if (edgeFacing !== SIDE) { surface(k, edgeLow, edgeFacing); return }
    if (side) side(k, edgeLow, edgeHigh)
    if (edgeUnder) surface(k, edgeLow, DOWN)
  }
  for (let mi = 0; mi < meshes.length; mi++) {
    const mesh = meshes[mi]
    const w = worlds[mi]
    const index = mesh.geometry.getIndex()
    const idxArr = index ? index.array : null
    const count = index ? index.count : w.length / 3
    for (let t = 0; t < count; t += 3) {
      const ia = (idxArr ? idxArr[t] : t) * 3
      const ib = (idxArr ? idxArr[t + 1] : t + 1) * 3
      const ic = (idxArr ? idxArr[t + 2] : t + 2) * 3
      const ax = w[ia], ay = w[ia + 1], az = w[ia + 2]
      const bx = w[ib], by = w[ib + 1], bz = w[ib + 2]
      const cx = w[ic], cy = w[ic + 1], cz = w[ic + 2]
      const minX = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx)
      const maxX = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx)
      const minZ = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz)
      const maxZ = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz)
      const i0 = Math.max(0, Math.floor((minX - x0) * invCell))
      const i1 = Math.min(lastCell, Math.floor((maxX - x0) * invCell))
      const j0 = Math.max(0, Math.floor((minZ - z0) * invCell))
      const j1 = Math.min(lastCell, Math.floor((maxZ - z0) * invCell))
      if (i1 < i0 || j1 < j0) continue
      if (downBlock !== null) {
        const bi0 = i0 >> BLOCK_SHIFT, bi1 = i1 >> BLOCK_SHIFT
        const bj0 = j0 >> BLOCK_SHIFT, bj1 = j1 >> BLOCK_SHIFT
        let hasDown = false
        for (let bj = bj0; bj <= bj1 && !hasDown; bj++) {
          const bRow = bj * blockCols
          for (let bi = bi0; bi <= bi1; bi++) {
            if (downBlock[bRow + bi]) { hasDown = true; break }
          }
        }
        if (!hasDown) continue
      }
      // the projected area, signed: positive for a face looking up
      const cross = (bz - az) * (cx - ax) - (bx - ax) * (cz - az)
      const facing = cross > 0 ? UP : DOWN
      if (Math.abs(cross) < smallArea2) {
        // small but level (a narrow cap's fan): a surface at its mean height; upright: a side over its
        // height, and if it leans over (a corbel's flare under a crown), an underside at its foot
        const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay)
        const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
        const c2 = cross * cross
        const nHoriz2 = nx * nx + nz * nz
        const level = c2 > nHoriz2
        edgeUnder = !level && facing === DOWN && c2 > OVERHANG_SQ * (c2 + nHoriz2)
        if (!level && !side && !edgeUnder) continue
        edgeFacing = level ? facing : SIDE
        if (level) {
          edgeLow = edgeHigh = (ay + by + cy) / 3
        } else {
          edgeLow = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy)
          edgeHigh = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy)
        }
        const ua = (ax - x0) * invCell, va = (az - z0) * invCell
        const ub = (bx - x0) * invCell, vb = (bz - z0) * invCell
        const uc = (cx - x0) * invCell, vc = (cz - z0) * invCell
        edgeCells(cells, ua, va, ub, vb, edge)
        edgeCells(cells, ub, vb, uc, vc, edge)
        edgeCells(cells, uc, vc, ua, va, edge)
        continue
      }
      // a broad one: its plane at every cell centre inside it (incremental barycentric step across each row)
      const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
      const invDet = 1 / det
      const duDx = (bz - cz) * invDet
      const duDz = (cx - bx) * invDet
      const dvDx = (cz - az) * invDet
      const dvDz = (ax - cx) * invDet
      const uStep = duDx * cell
      const vStep = dvDx * cell
      const xStart = x0 + (i0 + 0.5) * cell - cx
      const ayCy = ay - cy, byCy = by - cy
      for (let j = j0; j <= j1; j++) {
        const dz = z0 + (j + 0.5) * cell - cz
        let u = duDx * xStart + duDz * dz
        let v = dvDx * xStart + dvDz * dz
        const row = j * cells
        for (let i = i0; i <= i1; i++) {
          if (u >= -0.02 && v >= -0.02 && u + v <= 1.02) {
            surface(row + i, cy + u * ayCy + v * byCy, facing)
          }
          u += uStep
          v += vStep
        }
      }
    }
  }
}

/** One column's surfaces and sides, resolved to the bottom of the solid reaching its top. */
class Column {
  private surfaces = 0
  private intervals = 0
  private ys = new Float64Array(64)
  private faces = new Int8Array(64)
  private lows = new Float64Array(128)
  private highs = new Float64Array(128)

  clear(): void {
    this.surfaces = 0
    this.intervals = 0
  }

  /** A level surface, kept highest first, a down face before an up face at a joint. */
  surface(y: number, facing: number): void {
    if (this.surfaces === this.ys.length) {
      this.ys = grow(this.ys)
      const faces = new Int8Array(this.faces.length * 2)
      faces.set(this.faces)
      this.faces = faces
    }
    const ys = this.ys, faces = this.faces
    let p = this.surfaces++
    while (p > 0 && (ys[p - 1] < y - JOINT || (ys[p - 1] < y + JOINT && faces[p - 1] === UP && facing === DOWN))) { ys[p] = ys[p - 1]; faces[p] = faces[p - 1]; p-- }
    ys[p] = y
    faces[p] = facing
  }

  /** A solid height range, kept by its upper end, highest first. */
  side(low: number, high: number): void {
    if (this.intervals === this.lows.length) {
      this.lows = grow(this.lows)
      this.highs = grow(this.highs)
    }
    const lows = this.lows, highs = this.highs
    let p = this.intervals++
    while (p > 0 && highs[p - 1] < high) { lows[p] = lows[p - 1]; highs[p] = highs[p - 1]; p-- }
    lows[p] = low
    highs[p] = high
  }

  bottom(): number {
    // downwards through the surfaces: solid from an up face to the next down face
    let solidFrom = NaN
    for (let p = 0, count = this.surfaces; p < count; p++) {
      const y = this.ys[p]
      if (this.faces[p] === UP) {
        if (Number.isNaN(solidFrom)) solidFrom = y
        continue
      }
      this.side(y, Number.isNaN(solidFrom) ? y : solidFrom)
      solidFrom = NaN
    }
    if (!Number.isNaN(solidFrom)) this.side(-Infinity, solidFrom)
    // the span joined to the top, down to its first gap
    let low = this.lows[0]
    for (let p = 1; p < this.intervals && this.highs[p] >= low - GAP; p++) low = Math.min(low, this.lows[p])
    return this.intervals && Number.isFinite(low) ? Math.max(low, 0) : 0
  }
}

/** Upright sides per cell, as linked lists; a side overlapping the cell's latest merges into it. */
class Sides {
  count = 0
  readonly head: Int32Array
  next = new Int32Array(1 << 16)
  low = new Float32Array(1 << 16)
  high = new Float32Array(1 << 16)

  constructor(cells: number) {
    this.head = new Int32Array(cells).fill(-1)
  }

  add(k: number, low: number, high: number): void {
    const e = this.head[k]
    if (e >= 0 && low <= this.high[e] + GAP && high >= this.low[e] - GAP) {
      this.low[e] = Math.min(this.low[e], low)
      this.high[e] = Math.max(this.high[e], high)
      return
    }
    if (this.count === this.next.length) {
      const next = new Int32Array(this.count * 2)
      next.set(this.next)
      this.next = next
      this.low = grow(this.low)
      this.high = grow(this.high)
    }
    const s = this.count++
    this.next[s] = e
    this.low[s] = low
    this.high[s] = high
    this.head[k] = s
  }
}

function grow<T extends Float32Array | Float64Array>(array: T): T {
  const next = new (array.constructor as new (length: number) => T)(array.length * 2)
  next.set(array)
  return next
}

/** How far (cells) a floor reaches into the open cells of a cutout beside it, and the clearance it needs there (m). */
const GROUND_REACH = 4
const GROUND_CLEAR = 1

/**
 * The ground the AO slices stand on in each cell: its walkable floor. A
 * cutout follows a module's foot; round a tapering shaft it reaches past the
 * shaft, and the open ring there takes the floor beside it. At 0 instead, the
 * ring's slices lay inside the terrace and a shaft's lookups crossed from one
 * ground to the other at a different height on every facet: dark wedges.
 * Cutout cells occupied at that floor (a building's body or roof) stay at 0.
 */
export function groundLevels(floor: Float32Array, { top, bottom }: Occupancy, cells: number): Float32Array {
  const ground = Float32Array.from(floor)
  const n = cells * cells
  const last = cells - 1
  const changedIdx: number[] = []
  const changedVal: number[] = []
  const seen = new Uint8Array(n)
  let frontier: number[] = []
  let nextFrontier: number[] = []

  const evalCell = (k: number, i: number, j: number): number => {
    let best = NaN
    if (i > 0 && !(ground[k - 1] <= best)) best = ground[k - 1]
    if (i < last && !(ground[k + 1] <= best)) best = ground[k + 1]
    if (j > 0 && !(ground[k - cells] <= best)) best = ground[k - cells]
    if (j < last && !(ground[k + cells] <= best)) best = ground[k + cells]
    if (Number.isNaN(best)) return NaN
    return top[k] <= best + GROUND_CLEAR || bottom[k] >= best + GROUND_CLEAR ? best : NaN
  }

  const enqueueNeighbors = (k: number, i: number, j: number, passTag: number, target: number[]): void => {
    if (i > 0) {
      const nb = k - 1
      if (Number.isNaN(ground[nb]) && seen[nb] !== passTag) { seen[nb] = passTag; target.push(nb) }
    }
    if (i < last) {
      const nb = k + 1
      if (Number.isNaN(ground[nb]) && seen[nb] !== passTag) { seen[nb] = passTag; target.push(nb) }
    }
    if (j > 0) {
      const nb = k - cells
      if (Number.isNaN(ground[nb]) && seen[nb] !== passTag) { seen[nb] = passTag; target.push(nb) }
    }
    if (j < last) {
      const nb = k + cells
      if (Number.isNaN(ground[nb]) && seen[nb] !== passTag) { seen[nb] = passTag; target.push(nb) }
    }
  }

  // Pass 0: full scan once; collect only cells whose values changed to seed subsequent frontier passes.
  for (let j = 0; j < cells; j++) {
    const row = j * cells
    for (let i = 0; i < cells; i++) {
      const k = row + i
      if (!Number.isNaN(ground[k])) continue
      const v = evalCell(k, i, j)
      if (!Number.isNaN(v)) {
        changedIdx.push(k)
        changedVal.push(v)
      }
    }
  }
  for (let m = 0; m < changedIdx.length; m++) ground[changedIdx[m]] = changedVal[m]
  for (let m = 0; m < changedIdx.length; m++) {
    const k = changedIdx[m]
    const j = (k / cells) | 0
    enqueueNeighbors(k, k - j * cells, j, 1, frontier)
  }

  for (let pass = 1; pass < GROUND_REACH && frontier.length > 0; pass++) {
    changedIdx.length = 0
    changedVal.length = 0
    for (let f = 0; f < frontier.length; f++) {
      const k = frontier[f]
      if (!Number.isNaN(ground[k])) continue
      const j = (k / cells) | 0
      const v = evalCell(k, k - j * cells, j)
      if (!Number.isNaN(v)) {
        changedIdx.push(k)
        changedVal.push(v)
      }
    }
    for (let m = 0; m < changedIdx.length; m++) ground[changedIdx[m]] = changedVal[m]
    nextFrontier.length = 0
    if (pass + 1 < GROUND_REACH) {
      const tag = pass + 1
      for (let m = 0; m < changedIdx.length; m++) {
        const k = changedIdx[m]
        const j = (k / cells) | 0
        enqueueNeighbors(k, k - j * cells, j, tag, nextFrontier)
      }
    }
    const swap = frontier
    frontier = nextFrontier
    nextFrontier = swap
  }

  for (let k = 0; k < n; k++) if (Number.isNaN(ground[k])) ground[k] = 0
  return ground
}

/** Supercover DDA in cell coordinates: visit only cells crossed by an edge. */
export function edgeCells(cells: number, ax: number, az: number, bx: number, bz: number, visit: (k: number) => void): void {
  let i = Math.floor(ax), j = Math.floor(az)
  const endI = Math.floor(bx), endJ = Math.floor(bz)
  const dx = bx - ax, dz = bz - az
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0
  const sz = dz > 0 ? 1 : dz < 0 ? -1 : 0
  const stepX = dx === 0 ? Infinity : 1 / Math.abs(dx)
  const stepZ = dz === 0 ? Infinity : 1 / Math.abs(dz)
  let nextX = dx === 0 ? Infinity : ((sx > 0 ? i + 1 : i) - ax) / dx
  let nextZ = dz === 0 ? Infinity : ((sz > 0 ? j + 1 : j) - az) / dz
  if (i >= 0 && j >= 0 && i < cells && j < cells) visit(j * cells + i)
  for (let left = Math.abs(endI - i) + Math.abs(endJ - j) + 1; (i !== endI || j !== endJ) && left-- > 0;) {
    if (Math.abs(nextX - nextZ) < 1e-10) {
      const xi = i + sx
      if (xi >= 0 && j >= 0 && xi < cells && j < cells) visit(j * cells + xi)
      const zj = j + sz
      if (i >= 0 && zj >= 0 && i < cells && zj < cells) visit(zj * cells + i)
      i = xi; j = zj; nextX += stepX; nextZ += stepZ
    } else if (nextX < nextZ) { i += sx; nextX += stepX }
    else { j += sz; nextZ += stepZ }
    if (i >= 0 && j >= 0 && i < cells && j < cells) visit(j * cells + i)
  }
}

/** The highest `height` over the cells an edge crosses. */
export function rasterEdge(heights: Float32Array, cells: number, ax: number, az: number, bx: number, bz: number, height: number): void {
  edgeCells(cells, ax, az, bx, bz, (k) => { heights[k] = Math.max(heights[k], height) })
}
