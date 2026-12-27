/** Polygons in the fort frame's (x, z): containment and rasterization onto grids. */

export type Polygon = ReadonlyArray<readonly [number, number]>

/** Flatten a polygon's [x, z] pairs into a contiguous array for cache-friendly containment tests. */
export function flattenPolygon(poly: Polygon): Float64Array {
  const out = new Float64Array(poly.length * 2)
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]
    out[i * 2] = p[0]
    out[i * 2 + 1] = p[1]
  }
  return out
}

/** Whether (x, z) lies inside a flattened polygon `[x0, z0, x1, z1, ...]` (even-odd). */
export function insideFlatPolygon(coords: Float64Array, x: number, z: number): boolean {
  let inside = false
  const len = coords.length
  for (let i = 0, j = len - 2; i < len; j = i, i += 2) {
    const zi = coords[i + 1], zj = coords[j + 1]
    if ((zi > z) !== (zj > z)) {
      const xi = coords[i]
      if (x < ((coords[j] - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside
    }
  }
  return inside
}

/** Whether (x, z) lies inside the polygon (even-odd). */
export function insidePolygon(poly: Polygon, x: number, z: number): boolean {
  let inside = false
  const len = poly.length
  for (let i = 0, j = len - 1; i < len; j = i++) {
    const pi = poly[i], pj = poly[j]
    const zi = pi[1], zj = pj[1]
    if ((zi > z) !== (zj > z)) {
      const xi = pi[0]
      if (x < ((pj[0] - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside
    }
  }
  return inside
}

/** A square grid over a rectangle of the fort frame: `cell` m, its low corner at (x0, z0). */
export interface Grid {
  x0: number
  z0: number
  cell: number
  nx: number
  nz: number
}

export function gridOver(x0: number, z0: number, x1: number, z1: number, cell: number): Grid {
  return { x0, z0, cell, nx: Math.ceil((x1 - x0) / cell), nz: Math.ceil((z1 - z0) / cell) }
}

/** The cell (row-major index) holding (x, z), or -1 off the grid. */
export function cellOf(g: Grid, x: number, z: number): number {
  const i = Math.floor((x - g.x0) / g.cell), j = Math.floor((z - g.z0) / g.cell)
  return i < 0 || j < 0 || i >= g.nx || j >= g.nz ? -1 : j * g.nx + i
}

/** Scratch for scanline edge tables and row crossings (reused across `fillPolygon` calls). */
let _edgeMinZ = new Float64Array(64)
let _edgeMaxZ = new Float64Array(64)
let _edgeX = new Float64Array(64)
let _edgeSlope = new Float64Array(64)
let _xs = new Float64Array(32)

/**
 * Every cell whose centre lies inside the polygon (even-odd), row by row:
 * the polygon's crossings of each row's centre line bound its spans.
 */
export function fillPolygon(g: Grid, poly: Polygon, visit: (cell: number) => void): void {
  const n = poly.length
  if (n < 3) return
  if (n > _edgeMinZ.length) {
    let cap = _edgeMinZ.length
    while (cap < n) cap *= 2
    _edgeMinZ = new Float64Array(cap)
    _edgeMaxZ = new Float64Array(cap)
    _edgeX = new Float64Array(cap)
    _edgeSlope = new Float64Array(cap)
  }
  let z0 = Infinity, z1 = -Infinity
  let edges = 0
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const pi = poly[i], pk = poly[k]
    const xi = pi[0], zi = pi[1], xk = pk[0], zk = pk[1]
    if (zi < z0) z0 = zi
    if (zi > z1) z1 = zi
    if (zi === zk) continue
    if (zi < zk) {
      _edgeMinZ[edges] = zi
      _edgeMaxZ[edges] = zk
      _edgeX[edges] = xi
      _edgeSlope[edges] = (xk - xi) / (zk - zi)
    } else {
      _edgeMinZ[edges] = zk
      _edgeMaxZ[edges] = zi
      _edgeX[edges] = xk
      _edgeSlope[edges] = (xi - xk) / (zi - zk)
    }
    edges++
  }
  if (edges === 0) return
  if (edges > _xs.length) _xs = new Float64Array(edges)
  const invCell = 1 / g.cell
  const j0 = Math.max(0, Math.floor((z0 - g.z0) * invCell - 0.5))
  const j1 = Math.min(g.nz - 1, Math.ceil((z1 - g.z0) * invCell - 0.5))
  const nx = g.nx, gx0 = g.x0, gz0 = g.z0, cell = g.cell
  for (let j = j0; j <= j1; j++) {
    const z = gz0 + (j + 0.5) * cell
    let count = 0
    for (let e = 0; e < edges; e++) {
      const lo = _edgeMinZ[e]
      if (z >= lo && z < _edgeMaxZ[e]) {
        const x = _edgeX[e] + (z - lo) * _edgeSlope[e]
        // insertion sort (typically 2-4 crossings per scanline)
        let pos = count++
        while (pos > 0 && _xs[pos - 1] > x) {
          _xs[pos] = _xs[pos - 1]
          pos--
        }
        _xs[pos] = x
      }
    }
    const row = j * nx
    for (let s = 0; s + 1 < count; s += 2) {
      const i0 = Math.max(0, Math.ceil((_xs[s] - gx0) * invCell - 0.5))
      const i1 = Math.min(nx - 1, Math.floor((_xs[s + 1] - gx0) * invCell - 0.5))
      for (let i = i0; i <= i1; i++) visit(row + i)
    }
  }
}
