import { fetchModel } from '../../assets'
import { BufferAttribute, BufferGeometry } from 'three/webgpu'

/**
 * The enemy soldier asset (blender/soldier_build/sol/export.py): every material
 * slot is one merged geometry of all rigid parts, each vertex tagged with the
 * bone it rides and positioned in that bone's frame (authoring frame: x = the
 * soldier's left, -y forward, z up, metres).
 */
export interface SoldierMeshRecord {
  material: string
  count: number
  triangles: number
  min: [number, number, number]
  max: [number, number, number]
  position: number
  /** absent on the shadow proxy */
  normal?: number
  index: number
  index32: boolean
  bone: number
}

export interface SoldierBone {
  name: string
  parent: number
  /** rest translation and rotation (x, y, z, w) relative to the parent bone */
  t: [number, number, number]
  q: [number, number, number, number]
}

/** A rigid part for the break-apart debris: its box in the bone frame and its mass (kg). */
export interface SoldierPiece {
  bone: number
  center: [number, number, number]
  half: [number, number, number]
  mass: number
}

export interface SoldierDims {
  height: number
  wheelRadius: number
  /** tyre centre either side of a foot's centre (m) */
  wheelX: number
  /** ankle pivot above the axle (m) */
  ankleUp: number
  thigh: number
  shin: number
  upper: number
  fore: number
  hipZ: number
  stanceX: number
  bladeLength: number
  bladeRadius: number
}

export interface SoldierManifest {
  version: number
  name: string
  bones: SoldierBone[]
  lods: Array<{ meshes: SoldierMeshRecord[]; triangles: number }>
  shadow: SoldierMeshRecord
  pieces: SoldierPiece[]
  dims: SoldierDims
}

export interface SoldierSlotGeometry {
  material: string
  geometry: BufferGeometry
}

export interface SoldierAsset {
  manifest: SoldierManifest
  /** per LOD tier, one geometry per material slot */
  lods: SoldierSlotGeometry[][]
  /** positions and bones only: what the sun's shadow pass draws */
  shadow: BufferGeometry
}

/** A unit in the soldier's asset format (`<name>.{json,bin}` on the asset CDN): the soldier, or the commander. */
export async function loadSoldierAsset(name = 'soldier'): Promise<SoldierAsset> {
  const { manifest, buffer } = await fetchModel<SoldierManifest>(name, name)
  return decodeSoldierAsset(manifest, buffer)
}

export function decodeSoldierAsset(manifest: SoldierManifest, buffer: ArrayBuffer): SoldierAsset {
  if (manifest.version !== 1) throw new Error(`Unsupported soldier asset version ${manifest.version}`)
  if (manifest.bones.length > 32) throw new Error('Soldier asset has too many bones')
  return {
    manifest,
    lods: manifest.lods.map((lod) => lod.meshes.map((record) => ({ material: record.material, geometry: decodeSoldierGeometry(buffer, record) }))),
    shadow: decodeSoldierGeometry(buffer, manifest.shadow),
  }
}

/** Positions (dequantized), octahedral normals, bone indices (float, one per vertex) and the index. */
export function decodeSoldierGeometry(buffer: ArrayBuffer, record: SoldierMeshRecord): BufferGeometry {
  const n = record.count
  const len = n * 3
  const quantized = new Int16Array(buffer, record.position, len)
  const position = new Float32Array(len)
  const lo0 = record.min[0], lo1 = record.min[1], lo2 = record.min[2]
  const s0 = (record.max[0] - lo0) / 65535
  const s1 = (record.max[1] - lo1) / 65535
  const s2 = (record.max[2] - lo2) / 65535
  const b0 = lo0 + 32768 * s0
  const b1 = lo1 + 32768 * s1
  const b2 = lo2 + 32768 * s2
  for (let i = 0; i < len; i += 3) {
    position[i] = b0 + quantized[i] * s0
    position[i + 1] = b1 + quantized[i + 1] * s1
    position[i + 2] = b2 + quantized[i + 2] * s2
  }
  const bones = new Uint8Array(buffer, record.bone, n)
  const bone = new Float32Array(n)
  for (let i = 0; i < n; i++) bone[i] = bones[i]
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(position, 3))
  geometry.setAttribute('boneIndex', new BufferAttribute(bone, 1))
  if (record.normal !== undefined) {
    const octahedral = new Int16Array(buffer, record.normal, n * 2)
    const normal = new Float32Array(len)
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
    geometry.setAttribute('normal', new BufferAttribute(normal, 3))
  }
  const index = record.index32
    ? new Uint32Array(buffer, record.index, record.triangles * 3)
    : new Uint16Array(buffer, record.index, record.triangles * 3)
  geometry.setIndex(new BufferAttribute(index.slice(), 1))
  return geometry
}
