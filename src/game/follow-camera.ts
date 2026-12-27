import { Box3, PerspectiveCamera, Raycaster, Vector3, type InstancedMesh, type Intersection, type Mesh, type Object3D } from 'three/webgpu'
import type { MotionState } from './types'
import { clamp, damp, easedRange, lerp, wrap } from './math'
import type { CameraProfile } from '../content/transformer/character'
import { FLAT_GROUND, type Ground } from './ground'

const DEFAULT_FRAMING: CameraProfile = { carDistance: 7.875, robotDistance: 12.75, carFocus: 1.1, robotFocus: 3.9 }
/**
 * Browsers can report the cursor's whole unlocked travel as the first movement
 * after the pointer locks (e.g. coming back from the vehicle menu), whenever that
 * first movement comes: the first event after every lock is dropped, so is
 * anything in a short settle window after locking, and no single event may swing
 * the orbit further than a real flick.
 */
const LOCK_SETTLE_MS = 80
const MAX_EVENT_MOVE = 400
/** A new character's framing (focus heights, distances) eases in over this long (s). */
const FRAMING_GLIDE = 1.2
/** Orbit pitch (rad) of the opening broadside shot: low, close to eye height beside the car. */
const SIDE_PITCH = 0.07
/** Half the span (m) the opening broadside keeps in frame: half a car length plus a margin (a profile may set its own). */
const SIDE_HALF_SPAN = 3.4
/**
 * Share of the car's slip angle the drive follow swings toward its travel: a
 * drifting car is seen at its angle, sliding across the frame, rather than
 * the view swinging round with its nose.
 */
const TRAVEL_FOLLOW = 0.65
/** Space between the camera and the first surface, including room for camera reactions. */
const CAMERA_CLEARANCE = 0.7
/** The lowest the camera goes over the ground under it (m). */
const GROUND_CLEARANCE = 0.55
/**
 * A body flown up off the ground (the Roadster's transformation) is followed
 * by the look, but the camera rises only this share of its altitude and backs
 * off by `ALTITUDE_PULL` metres per metre of it: the view looks up at the body
 * over the ground it left, so the climb reads as height, not as the world
 * sinking away under a camera that rides along with it.
 */
const ALTITUDE_RISE = 0.45
const ALTITUDE_PULL = 0.55
/** Spatial bin size (m) for static camera-obstacle meshes (citadel chunks are 32 m). */
const OBSTACLE_CELL = 40
const OBSTACLE_KEY_BIAS = 32768
const OBSTACLE_KEY_STRIDE = 65536
const _box = new Box3()

export class FollowCamera {
  private readonly camera: PerspectiveCamera
  private readonly canvas: HTMLCanvasElement
  private robotOffset: number
  /** the framing in use: glides from `framingFrom` to `framingTo` after a character switch */
  private readonly framing: CameraProfile
  private readonly framingFrom: CameraProfile
  private framingTo: CameraProfile
  private framingGlide = 1
  private yaw: number
  private pitch = 0.16
  private lastLook = -10
  private initialized = false
  private radius: number
  /** the followed altitude (m), eased as the target is */
  private altitude = 0
  private clearRadius: number
  private recovering = false
  private obstacleCount = 0
  private staticObstacles: Object3D[] = []
  private alwaysObstacles: Object3D[] = []
  private obstacleBins = new Map<number, number[]>()
  private seenStamp = new Int32Array(0)
  private rayStamp = 0
  private readonly candidates: Object3D[] = []
  private readonly hits: Intersection[] = []
  private readonly raycaster = new Raycaster()
  private readonly viewDirection = new Vector3()
  private readonly target = new Vector3()
  private readonly position = new Vector3()
  private readonly placedPosition = new Vector3()
  private readonly localFocus = new Vector3()
  private readonly focus = new Vector3()
  private readonly onPointerDown = (): void => { void this.activate() }
  private lockedAt = -Infinity
  private freshLock = false
  /** mouse look held by an overlay (the vehicle menu) while the pointer stays locked */
  private held = false
  /** a cutscene owns the view: look input is ignored */
  cinematic = false
  /** the opening broadside holds until the first look or the car first moves */
  private broadside = false
  /** the ground's relief the camera keeps above */
  ground: Ground = FLAT_GROUND
  private readonly onPointerLockChange = (): void => {
    if (document.pointerLockElement !== this.canvas) return
    // the orbit is kept exactly as it was: re-locking must never move the camera
    this.lockedAt = performance.now()
    this.freshLock = true
    this.lastLook = this.lockedAt / 1000
  }
  private readonly onMouseMove = (event: MouseEvent): void => {
    if (document.pointerLockElement !== this.canvas || this.held) return
    if (event.movementX === 0 && event.movementY === 0) return
    const now = performance.now()
    if (this.freshLock) {
      this.freshLock = false
      return
    }
    if (now - this.lockedAt < LOCK_SETTLE_MS) return
    if (Math.abs(event.movementX) > MAX_EVENT_MOVE || Math.abs(event.movementY) > MAX_EVENT_MOVE) return
    this.look(event.movementX, event.movementY)
  }
  constructor(camera: PerspectiveCamera, canvas: HTMLCanvasElement, initialYaw: number, robotOffset: number, framing: CameraProfile = DEFAULT_FRAMING) {
    this.camera = camera
    this.canvas = canvas
    this.robotOffset = robotOffset
    this.framing = { ...framing }
    this.framingFrom = { ...framing }
    this.framingTo = framing
    this.radius = framing.carDistance
    this.clearRadius = this.radius
    this.yaw = initialYaw + Math.PI
    canvas.addEventListener('pointerdown', this.onPointerDown)
    document.addEventListener('pointerlockchange', this.onPointerLockChange)
    document.addEventListener('mousemove', this.onMouseMove)
  }

  /**
   * Frame the car broadside, from its sunlit right (the sun stands to the car's
   * right-rear at the start heading). This is only a starting orbit, so the
   * normal rules take over from it: a look drag orbits away, and once the car
   * drives the camera swings in behind it.
   */
  showSide(carYaw: number): void {
    this.yaw = wrap(carYaw - Math.PI / 2)
    this.pitch = SIDE_PITCH
    this.broadside = true
  }

  /**
   * Frame another character. The orbit (yaw, pitch) is untouched; focus heights
   * and distances ease to the new framing. The robot station switches at once:
   * the session moves the car origin so the robot, and so the focus, stay put.
   */
  setCharacter(robotOffset: number, framing: CameraProfile): void {
    this.robotOffset = robotOffset
    Object.assign(this.framingFrom, this.framing)
    this.framingTo = framing
    this.framingGlide = 0
  }

  /** Static world geometry that can block the normal follow view. */
  setObstacles(obstacles: readonly Object3D[]): void {
    this.obstacleCount = obstacles.length
    this.staticObstacles = []
    this.alwaysObstacles = []
    this.obstacleBins = new Map()
    const invCell = 1 / OBSTACLE_CELL
    for (let k = 0; k < obstacles.length; k++) {
      const obj = obstacles[k]
      const mesh = obj as Mesh
      if (!mesh.isMesh || (obj as InstancedMesh).isInstancedMesh || !mesh.geometry) {
        this.alwaysObstacles.push(obj)
        continue
      }
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
      const bb = mesh.geometry.boundingBox
      if (!bb || bb.isEmpty()) {
        this.alwaysObstacles.push(obj)
        continue
      }
      mesh.updateWorldMatrix(true, false)
      _box.copy(bb).applyMatrix4(mesh.matrixWorld)
      if (!Number.isFinite(_box.min.x) || !Number.isFinite(_box.max.x) || !Number.isFinite(_box.min.z) || !Number.isFinite(_box.max.z)) {
        this.alwaysObstacles.push(obj)
        continue
      }
      const id = this.staticObstacles.length
      this.staticObstacles.push(obj)
      const i0 = Math.floor(_box.min.x * invCell), i1 = Math.floor(_box.max.x * invCell)
      const j0 = Math.floor(_box.min.z * invCell), j1 = Math.floor(_box.max.z * invCell)
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const key = (i + OBSTACLE_KEY_BIAS) * OBSTACLE_KEY_STRIDE + (j + OBSTACLE_KEY_BIAS)
          let bin = this.obstacleBins.get(key)
          if (!bin) { bin = []; this.obstacleBins.set(key, bin) }
          bin.push(id)
        }
      }
    }
    this.seenStamp = new Int32Array(this.staticObstacles.length)
    this.rayStamp = 0
  }

  /**
   * Swing the orbit to `yaw` (the direction from the focus to the camera) and
   * `pitch`: where a cutscene hands the view back. The orbit's distance and
   * focus smoothing carry on as they were.
   */
  orbitTo(yaw: number, pitch: number): void {
    this.broadside = false
    this.yaw = yaw
    this.pitch = clamp(pitch, -0.05, 1.1)
  }

  /** Ignore mouse look while an overlay is open over the locked pointer. */
  holdLook(held: boolean): void {
    this.held = held
  }

  get locked(): boolean { return document.pointerLockElement === this.canvas }

  /** Orbit by a mouse movement in CSS pixels under pointer lock. */
  look(dx: number, dy: number): void {
    if (this.held || this.cinematic) return
    this.broadside = false
    this.yaw -= dx * 0.005
    this.pitch = clamp(this.pitch + dy * 0.004, -0.05, 1.1)
    this.lastLook = performance.now() / 1000
  }

  /**
   * Take the pointer (from a user gesture). Resolves true once the browser
   * locks it, false when it refuses (no gesture, or too soon after the player
   * released it); the entry, a canvas click or the pause menu can retry. The
   * lock events decide, as not every browser returns a promise.
   */
  activate(): Promise<boolean> {
    if (!this.canvas.isConnected) return Promise.resolve(false)
    if (this.locked) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const settle = (locked: boolean): void => {
        document.removeEventListener('pointerlockchange', onChange)
        document.removeEventListener('pointerlockerror', onError)
        resolve(locked)
      }
      const onChange = (): void => { if (this.locked) settle(true) }
      const onError = (): void => { settle(false) }
      document.addEventListener('pointerlockchange', onChange)
      document.addEventListener('pointerlockerror', onError)
      try {
        void Promise.resolve(this.canvas.requestPointerLock()).catch(onError)
      } catch {
        onError()
      }
    })
  }

  focusPoint(state: MotionState, root: Object3D): Vector3 {
    const k = easedRange(state.progress, 0.1, 0.75)
    this.localFocus.set(0, lerp(this.framing.carFocus, this.framing.robotFocus, k), lerp(this.framing.carAhead ?? 0, this.robotOffset, k))
    return this.focus.copy(this.localFocus).applyMatrix4(root.matrixWorld)
  }

  /** `altitude`: how far the body is flown above the ground it stands on (m; Character.altitude) */
  update(dt: number, state: MotionState, root: Object3D, driving = false, altitude = 0): void {
    const now = performance.now() / 1000
    if (this.framingGlide < 1) this.glideFraming(dt)
    if (state.progress < 0.5 && driving && now - this.lastLook > 0.3) {
      const slip = state.speed > 1 ? Math.atan2(state.lateral, state.speed) : 0
      this.yaw += wrap(state.yaw + slip * TRAVEL_FOLLOW + Math.PI - this.yaw) * (1 - Math.exp(-dt * 2.4))
      this.pitch = damp(this.pitch, 0.16, 1.6, dt)
    }
    const k = easedRange(state.progress, 0.1, 0.6)
    if (this.broadside && (Math.abs(state.speed) > 0.3 || state.progress > 0)) this.broadside = false
    let distance = lerp(this.framing.carDistance, this.framing.robotDistance, k) + altitude * ALTITUDE_PULL
    // on a narrow (portrait) screen the broadside backs off until the whole car fits across
    if (this.broadside) distance = Math.max(distance, (this.framing.carHalfLength ?? SIDE_HALF_SPAN) / (Math.tan(this.camera.fov * Math.PI / 360) * this.camera.aspect))
    const focus = this.focusPoint(state, root)
    focus.y += altitude
    if (!this.initialized) {
      this.target.copy(focus)
      this.radius = distance
      this.clearRadius = distance
      this.initialized = true
    } else {
      this.target.lerp(focus, 1 - Math.exp(-dt * 8))
      this.radius = damp(this.radius, distance, 8, dt)
    }
    this.altitude = damp(this.altitude, altitude, 8, dt)
    // the eye rides the body's altitude only in part: it looks up at a flying body
    const sink = this.altitude * (1 - ALTITUDE_RISE)
    const minimumPitch = Math.asin(clamp((0.5 + this.ground.height(this.target.x, this.target.z) - this.target.y + sink) / this.radius, -1, 1))
    const pitch = Math.max(this.pitch + lerp(0, 0.02, k), minimumPitch)
    this.position.set(
      this.target.x + Math.sin(this.yaw) * Math.cos(pitch) * this.radius,
      this.target.y + Math.sin(pitch) * this.radius - sink,
      this.target.z + Math.cos(this.yaw) * Math.cos(pitch) * this.radius,
    )
    if (this.cinematic || !this.obstacleCount) {
      this.clearRadius = this.radius
      this.recovering = false
    } else {
      const safe = this.unobstructedDistance(this.position)
      // Pull in on the blocking frame; only the return to the normal orbit is eased.
      if (safe < this.radius - 0.001) {
        this.clearRadius = Math.min(damp(this.clearRadius, this.radius, 5, dt), safe)
        this.recovering = true
      } else if (this.recovering) {
        this.clearRadius = Math.min(this.radius, damp(this.clearRadius, this.radius, 5, dt))
        if (this.radius - this.clearRadius < 0.001) this.recovering = false
      } else this.clearRadius = this.radius
      this.position.lerp(this.target, 1 - this.clearRadius / this.radius)
    }
    this.camera.position.copy(this.position)
    this.placedPosition.copy(this.position)
    this.camera.lookAt(this.target)
    const fov = lerp(42, 48, clamp(Math.hypot(state.speed, state.lateral) / 40, 0, 1) * (1 - k))
    if (this.camera.fov !== fov) {
      this.camera.fov = fov
      this.camera.updateProjectionMatrix()
    }
  }

  /**
   * Keep the final view (the follow orbit, a reaction, a cutscene's shot) out
   * of the ground: a rise between the orbit and the car, or a dune behind it.
   */
  keepAboveGround(): void {
    const p = this.camera.position
    const floor = this.ground.height(p.x, p.z) + GROUND_CLEARANCE
    if (p.y < floor) p.y = floor
  }

  /** Keep a camera reaction from pushing the final view into a nearby wall. */
  clearObstruction(): void {
    if (this.cinematic || !this.obstacleCount || this.camera.position.distanceToSquared(this.placedPosition) < 1e-8) return
    const distance = this.camera.position.distanceTo(this.target)
    if (distance <= 0) return
    const safe = this.unobstructedDistance(this.camera.position)
    if (safe < distance) this.camera.position.lerp(this.target, 1 - safe / distance)
  }

  private unobstructedDistance(position: Vector3): number {
    const distance = this.viewDirection.subVectors(position, this.target).length()
    if (!this.obstacleCount || distance <= 0) return distance
    const candidates = this.candidates
    candidates.length = 0
    for (let i = 0; i < this.alwaysObstacles.length; i++) candidates.push(this.alwaysObstacles[i])
    if (this.staticObstacles.length > 0) {
      const invCell = 1 / OBSTACLE_CELL
      const minX = this.target.x < position.x ? this.target.x : position.x
      const maxX = this.target.x > position.x ? this.target.x : position.x
      const minZ = this.target.z < position.z ? this.target.z : position.z
      const maxZ = this.target.z > position.z ? this.target.z : position.z
      const i0 = Math.floor(minX * invCell), i1 = Math.floor(maxX * invCell)
      const j0 = Math.floor(minZ * invCell), j1 = Math.floor(maxZ * invCell)
      const stamp = ++this.rayStamp
      const seen = this.seenStamp
      const bins = this.obstacleBins
      const statics = this.staticObstacles
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const bin = bins.get((i + OBSTACLE_KEY_BIAS) * OBSTACLE_KEY_STRIDE + (j + OBSTACLE_KEY_BIAS))
          if (!bin) continue
          for (let b = 0; b < bin.length; b++) {
            const id = bin[b]
            if (seen[id] !== stamp) {
              seen[id] = stamp
              candidates.push(statics[id])
            }
          }
        }
      }
    }
    if (!candidates.length) return distance
    this.raycaster.set(this.target, this.viewDirection.multiplyScalar(1 / distance))
    this.raycaster.near = 0.01
    this.raycaster.far = distance
    this.hits.length = 0
    const hit = this.raycaster.intersectObjects(candidates, false, this.hits)[0]
    return hit ? Math.max(0, hit.distance - CAMERA_CLEARANCE) : distance
  }

  private glideFraming(dt: number): void {
    this.framingGlide = Math.min(1, this.framingGlide + dt / FRAMING_GLIDE)
    const u = easedRange(this.framingGlide, 0, 1)
    const a = this.framingFrom
    const b = this.framingTo
    const f = this.framing
    f.carDistance = lerp(a.carDistance, b.carDistance, u)
    f.robotDistance = lerp(a.robotDistance, b.robotDistance, u)
    f.carFocus = lerp(a.carFocus, b.carFocus, u)
    f.robotFocus = lerp(a.robotFocus, b.robotFocus, u)
    f.carAhead = lerp(a.carAhead ?? 0, b.carAhead ?? 0, u)
    f.carHalfLength = lerp(a.carHalfLength ?? SIDE_HALF_SPAN, b.carHalfLength ?? SIDE_HALF_SPAN, u)
  }

  dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown)
    document.removeEventListener('pointerlockchange', this.onPointerLockChange)
    document.removeEventListener('mousemove', this.onMouseMove)
    if (document.pointerLockElement === this.canvas) document.exitPointerLock()
  }
}
