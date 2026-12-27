import { pushOut, type Contact } from '../../../game/collide'
import { districtAt, type CitadelPlan, type Xz } from './plan'
import { cellOf, flattenPolygon, gridOver, insideFlatPolygon } from './polygon'

/**
 * Where each district's garrison stands at peace and the beats it walks
 * (plan.ts `Post`): patrols circling the yard (alternate ones the other way
 * round), sentries pacing beside each of the district's gates, guards pacing
 * before each spawn door. Every beat point stands clear of every collider
 * on the exported walkable floor and inside its own district: a point that
 * lands in something is pushed clear, or dropped if that leaves the floor
 * or takes it out of the district.
 *
 * The export carries no posts: these are the fortress's rules, applied to
 * the citadel's gates, yards and doors. Deterministic: no randomness.
 */

/** A soldier's radius against the scenery (m): the beat points keep it clear (game/enemies/soldier.ts). */
const BODY = 0.62
const FLOOR_BIN = 16

/** Spatial index over the floor polygons (fort frame) so beat placement tests only local pieces. */
function floorIndex(plan: CitadelPlan): (x: number, z: number) => boolean {
  const { x0, z0, x1, z1 } = plan.bounds
  const grid = gridOver(x0 - FLOOR_BIN, z0 - FLOOR_BIN, x1 + FLOOR_BIN, z1 + FLOOR_BIN, FLOOR_BIN)
  const pieces = plan.floor.map((f) => {
    const verts = flattenPolygon(f.polygon)
    let bx0 = Infinity, bz0 = Infinity, bx1 = -Infinity, bz1 = -Infinity
    for (let i = 0; i < verts.length; i += 2) {
      const x = verts[i], z = verts[i + 1]
      if (x < bx0) bx0 = x
      if (z < bz0) bz0 = z
      if (x > bx1) bx1 = x
      if (z > bz1) bz1 = z
    }
    return { verts, x0: bx0, z0: bz0, x1: bx1, z1: bz1 }
  })
  const counts = new Int32Array(grid.nx * grid.nz + 1)
  const inv = 1 / FLOOR_BIN
  for (let p = 0; p < pieces.length; p++) {
    const pc = pieces[p]
    const i0 = Math.floor((pc.x0 - grid.x0) * inv), i1 = Math.floor((pc.x1 - grid.x0) * inv)
    const j0 = Math.floor((pc.z0 - grid.z0) * inv), j1 = Math.floor((pc.z1 - grid.z0) * inv)
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) counts[j * grid.nx + i + 1]++
  }
  for (let b = 0; b < counts.length - 1; b++) counts[b + 1] += counts[b]
  const items = new Int32Array(counts[counts.length - 1])
  const fill = counts.slice()
  for (let p = 0; p < pieces.length; p++) {
    const pc = pieces[p]
    const i0 = Math.floor((pc.x0 - grid.x0) * inv), i1 = Math.floor((pc.x1 - grid.x0) * inv)
    const j0 = Math.floor((pc.z0 - grid.z0) * inv), j1 = Math.floor((pc.z1 - grid.z0) * inv)
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) items[fill[j * grid.nx + i]++] = p
  }
  return (x: number, z: number): boolean => {
    const b = cellOf(grid, x, z)
    if (b < 0) return false
    const end = counts[b + 1]
    for (let k = counts[b]; k < end; k++) {
      const pc = pieces[items[k]]
      if (x >= pc.x0 && x <= pc.x1 && z >= pc.z0 && z <= pc.z1 && insideFlatPolygon(pc.verts, x, z)) return true
    }
    return false
  }
}

export function planPosts(plan: CitadelPlan): void {
  const contact: Contact = { nx: 0, nz: 0, depth: 0 }
  const outer = plan.gates.filter((g) => g.kind === 'outer')
  const onFloor = floorIndex(plan)
  const q = { x: 0, z: 0 }
  const probe = { x: 0, z: 0 }
  const settle = (p: Xz, sector: number): Xz | null => {
    q.x = p[0]; q.z = p[1]
    for (let i = 0; i < 4 && pushOut(q, BODY + 0.05, plan.segments, plan.circles, contact); i++) { /* pushed clear */ }
    probe.x = q.x; probe.z = q.z
    if (pushOut(probe, BODY, plan.segments, plan.circles, contact)) return null
    if (!onFloor(q.x, q.z)) return null
    return districtAt(plan, outer, q.x, q.z) === sector ? [q.x, q.z] : null
  }
  const post = (sector: number, yaw: number, beat: Xz[]): boolean => {
    const clear: Xz[] = []
    for (let i = 0; i < beat.length; i++) {
      const settled = settle(beat[i], sector)
      if (settled !== null) clear.push(settled)
    }
    if (clear.length < 2) return false
    plan.posts.push({ at: clear[0], yaw, beat: clear, sector })
    return true
  }
  for (const s of plan.sectors) {
    let count = 0
    const { at: y, r: yr } = s.yard
    // sentries either side of every gate on this side, pacing across its mouth's flanks, looking out through it
    for (const g of plan.gates) {
      const k = g.sectors.indexOf(s.index)
      if (k < 0) continue
      const side = k === 0 ? -1 : 1
      const way: Xz = side < 0 ? g.inside : g.outside
      const facing = Math.atan2(-side * g.out[0], -side * g.out[1])
      const along: Xz = [-g.out[1], g.out[0]]
      const off = g.width / 2 - 3
      for (const e of [-1, 1]) {
        const p: Xz = [way[0] + along[0] * e * off, way[1] + along[1] * e * off]
        if (post(s.index, facing, [p, [p[0] + along[0] * e * 4, p[1] + along[1] * e * 4]])) count++
      }
    }
    // a guard before each spawn door, pacing across it
    plan.spawns.filter((sp) => sp.sector === s.index).forEach((d, i) => {
      const out: Xz = [d.exit[0] - d.at[0], d.exit[1] - d.at[1]]
      const l = Math.hypot(out[0], out[1])
      const across: Xz = [-out[1] / l, out[0] / l]
      const k = i % 2 ? 1 : -1
      const p: Xz = [d.exit[0] - (out[0] / l) * 2 + across[0] * k * 4.2, d.exit[1] - (out[1] / l) * 2 + across[1] * k * 4.2]
      if (post(s.index, Math.atan2(out[0], out[1]), [p, [p[0] + across[0] * k * 3.5 + (out[0] / l) * 1.5, p[1] + across[1] * k * 3.5 + (out[1] / l) * 1.5]])) count++
    })
    // patrols round the yard: at least 45 % of the garrison, and until it has a post each
    const loops = Math.ceil(s.garrison * 0.45)
    for (let i = 0, made = 0; (made < loops || count < s.garrison) && i < s.garrison * 3; i++) {
      const a0 = (i / 7) * Math.PI * 2 + ((i * 0.618) % 1) * 0.3
      const r = yr * (0.45 + ((i * 0.37) % 1) * 0.45)
      const dir = i % 2 ? 1 : -1
      const beat: Xz[] = []
      for (let k = 0; k < 10; k++) {
        const a = a0 + (dir * k * Math.PI) / 5
        beat.push([y[0] + Math.sin(a) * r, y[1] + Math.cos(a) * r])
      }
      if (post(s.index, Math.atan2(beat[0][0] - y[0], beat[0][1] - y[1]), beat)) { count++; made++ }
    }
  }
}
