import { BufferAttribute, BufferGeometry, DoubleSide, InterleavedBufferAttribute, Mesh, MeshBasicMaterial, type Matrix4 } from 'three/webgpu'

/** Chunk size (m): a camera ray of a few metres meets one to four of them. */
const CHUNK = 40
const INV_CHUNK = 1 / CHUNK
/** Ray queries need both sides of a wall, without changing its visible material. */
const CAMERA_RAY_MATERIAL = new MeshBasicMaterial({ side: DoubleSide })

/** Transform a BufferGeometry's positions by an affine Matrix4 into a tightly packed Float32Array. */
export function transformPositions(geometry: BufferGeometry, matrix: Matrix4): Float32Array {
  const pos = geometry.getAttribute('position')
  const count = pos.count
  const out = new Float32Array(count * 3)
  const e = matrix.elements
  const e0 = e[0], e1 = e[1], e2 = e[2]
  const e4 = e[4], e5 = e[5], e6 = e[6]
  const e8 = e[8], e9 = e[9], e10 = e[10]
  const e12 = e[12], e13 = e[13], e14 = e[14]
  if (pos instanceof InterleavedBufferAttribute) {
    for (let i = 0; i < count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
      const o = i * 3
      out[o] = e0 * x + e4 * y + e8 * z + e12
      out[o + 1] = e1 * x + e5 * y + e9 * z + e13
      out[o + 2] = e2 * x + e6 * y + e10 * z + e14
    }
  } else {
    const src = pos.array
    for (let o = 0, len = count * 3; o < len; o += 3) {
      const x = src[o], y = src[o + 1], z = src[o + 2]
      out[o] = e0 * x + e4 * y + e8 * z + e12
      out[o + 1] = e1 * x + e5 * y + e9 * z + e13
      out[o + 2] = e2 * x + e6 * y + e10 * z + e14
    }
  }
  return out
}

interface ChunkBuilder {
  positions: Float32Array
  posLen: number
  index: Uint32Array
  idxLen: number
}

function appendVertex(c: ChunkBuilder, x: number, y: number, z: number): number {
  const idx = c.posLen / 3
  if (c.posLen + 3 > c.positions.length) {
    const next = new Float32Array(c.positions.length * 2)
    next.set(c.positions)
    c.positions = next
  }
  const p = c.positions
  p[c.posLen++] = x
  p[c.posLen++] = y
  p[c.posLen++] = z
  return idx
}

function appendTriangle(c: ChunkBuilder, a: number, b: number, d: number): void {
  if (c.idxLen + 3 > c.index.length) {
    const next = new Uint32Array(c.index.length * 2)
    next.set(c.index)
    c.index = next
  }
  const idx = c.index
  idx[c.idxLen++] = a
  idx[c.idxLen++] = b
  idx[c.idxLen++] = d
}

/**
 * What the follow camera keeps clear of: the citadel's solid massing, split
 * into position-only meshes by square chunks of the ground (a triangle goes
 * to the chunk holding its centroid). The raycaster tests a mesh's bounding
 * sphere before its triangles, so a short camera ray touches only the few
 * chunks it passes near: a district bucket's meshes span hundreds of metres,
 * and testing their every triangle each frame cost milliseconds. Never drawn.
 */
export function cameraChunks(geometries: readonly BufferGeometry[], matrix: Matrix4, worldCache?: ReadonlyMap<BufferGeometry, Float32Array>): Mesh[] {
  const out: Mesh[] = []
  const chunks: ChunkBuilder[] = []
  const byKey = new Map<number, number>()
  const inv3Chunk = INV_CHUNK / 3

  // Reusable per-geometry scratch: maps each triangle to its chunk and renumbers vertices per touched chunk.
  let maxVerts = 0
  let maxTris = 0
  for (let gi = 0; gi < geometries.length; gi++) {
    const g = geometries[gi]
    const vc = g.getAttribute('position').count
    const tc = g.getIndex()!.count / 3
    if (vc > maxVerts) maxVerts = vc
    if (tc > maxTris) maxTris = tc
  }
  const remap = new Int32Array(maxVerts)
  const remapStamp = new Int32Array(maxVerts)
  let stamp = 0
  const triChunk = new Int32Array(maxTris)
  const triOrder = new Int32Array(maxTris)
  const localIndex = new Map<number, number>()
  const localGlobal: number[] = []
  const localCount: number[] = []
  const localOffset: number[] = []

  for (let gi = 0; gi < geometries.length; gi++) {
    const geometry = geometries[gi]
    const world = worldCache?.get(geometry) ?? transformPositions(geometry, matrix)
    const idxAttr = geometry.getIndex()!
    const idxArr = idxAttr.array
    const triCount = idxAttr.count / 3
    localIndex.clear()
    localGlobal.length = 0
    localCount.length = 0

    // Pass 1: assign each triangle to its chunk and count triangles per touched chunk.
    for (let t = 0; t < triCount; t++) {
      const t3 = t * 3
      const ia = idxArr[t3] * 3, ib = idxArr[t3 + 1] * 3, ic = idxArr[t3 + 2] * 3
      const ci = Math.floor((world[ia] + world[ib] + world[ic]) * inv3Chunk)
      const cj = Math.floor((world[ia + 2] + world[ib + 2] + world[ic + 2]) * inv3Chunk)
      const key = (ci + 32768) * 65536 + (cj + 32768)
      let globalId = byKey.get(key)
      if (globalId === undefined) {
        globalId = chunks.length
        byKey.set(key, globalId)
        chunks.push({ positions: new Float32Array(1024 * 3), posLen: 0, index: new Uint32Array(1024 * 3), idxLen: 0 })
      }
      let lid = localIndex.get(globalId)
      if (lid === undefined) {
        lid = localGlobal.length
        localIndex.set(globalId, lid)
        localGlobal.push(globalId)
        localCount.push(0)
      }
      triChunk[t] = lid
      localCount[lid]++
    }

    // Group this geometry's triangles by touched chunk (CSR) so each chunk uses one stamp pass over `remap`.
    const touched = localGlobal.length
    localOffset.length = touched + 1
    localOffset[0] = 0
    for (let l = 0; l < touched; l++) localOffset[l + 1] = localOffset[l] + localCount[l]
    for (let l = 0; l < touched; l++) localCount[l] = localOffset[l]
    for (let t = 0; t < triCount; t++) {
      const lid = triChunk[t]
      triOrder[localCount[lid]++] = t
    }

    for (let l = 0; l < touched; l++) {
      const chunk = chunks[localGlobal[l]]
      const s = ++stamp
      const start = localOffset[l], end = localOffset[l + 1]
      for (let k = start; k < end; k++) {
        const t3 = triOrder[k] * 3
        const v0 = idxArr[t3], v1 = idxArr[t3 + 1], v2 = idxArr[t3 + 2]
        let n0: number
        if (remapStamp[v0] === s) n0 = remap[v0]
        else { remapStamp[v0] = s; n0 = remap[v0] = appendVertex(chunk, world[v0 * 3], world[v0 * 3 + 1], world[v0 * 3 + 2]) }
        let n1: number
        if (remapStamp[v1] === s) n1 = remap[v1]
        else { remapStamp[v1] = s; n1 = remap[v1] = appendVertex(chunk, world[v1 * 3], world[v1 * 3 + 1], world[v1 * 3 + 2]) }
        let n2: number
        if (remapStamp[v2] === s) n2 = remap[v2]
        else { remapStamp[v2] = s; n2 = remap[v2] = appendVertex(chunk, world[v2 * 3], world[v2 * 3 + 1], world[v2 * 3 + 2]) }
        appendTriangle(chunk, n0, n1, n2)
      }
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(chunk.positions.slice(0, chunk.posLen), 3))
    const count = chunk.posLen / 3
    if (count > 0xffff) {
      g.setIndex(new BufferAttribute(chunk.index.slice(0, chunk.idxLen), 1))
    } else {
      const u16 = new Uint16Array(chunk.idxLen)
      u16.set(chunk.index.subarray(0, chunk.idxLen))
      g.setIndex(new BufferAttribute(u16, 1))
    }
    g.computeBoundingSphere()
    g.computeBoundingBox()
    const mesh = new Mesh(g, CAMERA_RAY_MATERIAL)
    mesh.matrixAutoUpdate = false
    mesh.updateMatrixWorld(true)
    out.push(mesh)
  }
  return out
}
