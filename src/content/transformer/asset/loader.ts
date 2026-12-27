import { Box3, BufferAttribute, BufferGeometry, Sphere, Vector3 } from 'three/webgpu'
import type { TransformerManifest, MeshRecord } from './format'
import type { WeaponAsset } from './weapon'
import { fetchModel } from '../../../assets'

export interface DecodedMesh {
  material: string
  geometry: BufferGeometry
}

export interface TransformerAsset {
  manifest: TransformerManifest
  /** per node, the decoded meshes (node frame) */
  meshes: DecodedMesh[][]
  /** frames x nodes x (tx, ty, tz, qx, qy, qz, qw), local to the parent node */
  tracks: Float32Array
  scales?: Float32Array
  /** ground lift per frame */
  lift: Float32Array
  /** weight of the meshes' second shape per frame (their `morph*` attributes), if any */
  morph?: Float32Array
  /** the robot's combat weapon, a separate export (blender/weapons_build); null for a robot whose weapons are built in */
  weapon?: WeaponAsset | null
}

/**
 * A roster-ready character asset: its vehicle geometry and its combat weapon
 * have both finished loading. `weapon` is null only for a robot that has none
 * to load (the Roadster fights with what is built into its hands), so a loader
 * cannot report ready while forgetting one.
 */
export interface PlayableTransformerAsset extends TransformerAsset {
  weapon: WeaponAsset | null
}

/**
 * Fetches and decodes an exported model (`<name>.{json,bin}` on the asset CDN);
 * any failure rejects with a message naming `label`.
 */
export async function loadTransformerAsset(name: string, label: string): Promise<TransformerAsset> {
  const { manifest, buffer } = await fetchModel<TransformerManifest>(name, label)
  return decodeTransformerAsset(manifest, buffer, label)
}

export function decodeTransformerAsset(manifest: TransformerManifest, buffer: ArrayBuffer, label = 'Transformer'): TransformerAsset {
  if (manifest.version !== 1) throw new Error(`Unsupported ${label} asset version ${manifest.version}`)
  const meshes = manifest.nodes.map((node) => node.meshes.map((record) => ({
    material: record.material,
    geometry: decodeGeometry(buffer, record),
  })))
  const nodeCount = manifest.nodes.length
  // Copy the compact animation tracks out of the large binary so the raw asset buffer can be garbage-collected.
  const tracks = new Float32Array(buffer, manifest.tracks, manifest.frames * nodeCount * 7).slice()
  const lift = new Float32Array(buffer, manifest.lift, manifest.frames).slice()
  const scales = manifest.scales === undefined ? undefined
    : new Float32Array(buffer, manifest.scales, manifest.frames * nodeCount * 3).slice()
  const morph = manifest.morph === undefined ? undefined : new Float32Array(buffer, manifest.morph, manifest.frames).slice()
  return { manifest, meshes, tracks, scales, lift, morph }
}

/**
 * A mesh record's geometry. A record with a second shape (`morph*`) carries it
 * as `morphPosition` / `morphNormal` attributes, and its bounds enclose both
 * shapes (the model blends between them).
 */
export function decodeGeometry(buffer: ArrayBuffer, record: MeshRecord): BufferGeometry {
  const n = record.count
  const position = positions(buffer, record.position, n, record.min, record.max)
  const normal = normals(buffer, record.normal, n)
  const index = record.index32
    ? new Uint32Array(buffer, record.index, record.triangles * 3)
    : new Uint16Array(buffer, record.index, record.triangles * 3)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(position, 3))
  geometry.setAttribute('normal', new BufferAttribute(normal, 3))
  geometry.setIndex(new BufferAttribute(index.slice(), 1))
  if (record.morphPosition !== undefined && record.morphNormal !== undefined && record.morphMin && record.morphMax) {
    const morph = positions(buffer, record.morphPosition, n, record.morphMin, record.morphMax)
    geometry.setAttribute('morphPosition', new BufferAttribute(morph, 3))
    geometry.setAttribute('morphNormal', new BufferAttribute(normals(buffer, record.morphNormal, n), 3))
    geometry.boundingBox = new Box3().setFromArray(position).union(new Box3().setFromArray(morph))
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new Sphere())
    return geometry
  }
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}

/** Quantized positions over their box, decoded. */
function positions(buffer: ArrayBuffer, offset: number, n: number, min: [number, number, number], max: [number, number, number]): Float32Array {
  const len = n * 3
  const quantized = new Int16Array(buffer, offset, len)
  const position = new Float32Array(len)
  const lo0 = min[0], lo1 = min[1], lo2 = min[2]
  const s0 = (max[0] - lo0) / 65535
  const s1 = (max[1] - lo1) / 65535
  const s2 = (max[2] - lo2) / 65535
  const b0 = lo0 + 32768 * s0
  const b1 = lo1 + 32768 * s1
  const b2 = lo2 + 32768 * s2
  for (let i = 0; i < len; i += 3) {
    position[i] = b0 + quantized[i] * s0
    position[i + 1] = b1 + quantized[i + 1] * s1
    position[i + 2] = b2 + quantized[i + 2] * s2
  }
  return position
}

/** Octahedral int16 normals, decoded and normalised. */
function normals(buffer: ArrayBuffer, offset: number, n: number): Float32Array {
  const octahedral = new Int16Array(buffer, offset, n * 2)
  const normal = new Float32Array(n * 3)
  const inv = 1 / 32767
  for (let i = 0, o2 = 0, o3 = 0; i < n; i++, o2 += 2, o3 += 3) {
    let x = octahedral[o2] * inv
    let y = octahedral[o2 + 1] * inv
    const ax = x < 0 ? -x : x, ay = y < 0 ? -y : y
    const z = 1 - ax - ay
    if (z < 0) {
      const nx = (1 - ay) * (x < 0 ? -1 : 1)
      const ny = (1 - ax) * (y < 0 ? -1 : 1)
      x = nx
      y = ny
    }
    const lenSq = x * x + y * y + z * z
    const invLen = lenSq > 0 ? 1 / Math.sqrt(lenSq) : 1
    normal[o3] = x * invLen
    normal[o3 + 1] = y * invLen
    normal[o3 + 2] = z * invLen
  }
  return normal
}

const BOX_DIRS = (() => {
  const out = new Float64Array(26 * 3)
  let o = 0
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
    if (!x && !y && !z) continue
    const inv = 1 / Math.sqrt(x * x + y * y + z * z)
    out[o++] = x * inv
    out[o++] = y * inv
    out[o++] = z * inv
  }
  return out
})()

/**
 * 26-direction extreme vertices of a node's geometry (cheap ground contact),
 * plus the extremes along any `extra` unit directions (node-local). A vertex
 * extreme in several directions is kept once.
 */
export function supportPoints(geometries: BufferGeometry[], extra: Vector3[] = []): Vector3[] {
  const dirCount = 26 + extra.length
  let dirs: Float64Array
  if (extra.length === 0) {
    dirs = BOX_DIRS
  } else {
    dirs = new Float64Array(dirCount * 3)
    dirs.set(BOX_DIRS)
    for (let k = 0; k < extra.length; k++) {
      const o = (26 + k) * 3
      dirs[o] = extra[k].x; dirs[o + 1] = extra[k].y; dirs[o + 2] = extra[k].z
    }
  }
  const bestD = new Float64Array(dirCount).fill(-Infinity)
  const bestP = new Float64Array(dirCount * 3)
  for (const geometry of geometries) {
    const position = geometry.getAttribute('position')
    const count = position.count
    const raw = (position as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute ? null : position.array
    for (let i = 0; i < count; i++) {
      let vx: number, vy: number, vz: number
      if (raw) {
        const o = i * 3
        vx = raw[o]; vy = raw[o + 1]; vz = raw[o + 2]
      } else {
        vx = position.getX(i); vy = position.getY(i); vz = position.getZ(i)
      }
      for (let k = 0, d3 = 0; k < dirCount; k++, d3 += 3) {
        const d = vx * dirs[d3] + vy * dirs[d3 + 1] + vz * dirs[d3 + 2]
        if (d > bestD[k]) {
          bestD[k] = d
          bestP[d3] = vx; bestP[d3 + 1] = vy; bestP[d3 + 2] = vz
        }
      }
    }
  }
  const out: Vector3[] = []
  for (let k = 0, d3 = 0; k < dirCount; k++, d3 += 3) {
    if (!Number.isFinite(bestD[k])) continue
    const px = bestP[d3], py = bestP[d3 + 1], pz = bestP[d3 + 2]
    let dup = false
    for (let j = 0; j < out.length; j++) {
      const p = out[j]
      if (p.x === px && p.y === py && p.z === pz) { dup = true; break }
    }
    if (!dup) out.push(new Vector3(px, py, pz))
  }
  return out
}
